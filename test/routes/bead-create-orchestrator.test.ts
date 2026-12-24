// SPDX-License-Identifier: AGPL-3.0-or-later
//
// bead_create through the cross-DO orchestrator, with real Durable Objects:
// its arguments are its schema's, read before anything is written (ADR-0006,
// amended 2026-12-22), and the row it writes is the bead it hashed, so the
// digest recomputed from the row is the one the attestation names (ADR-0003,
// amended 2026-12-22). The attestation names the request the lease signed
// too, which the store holds before any row is written (ADR-0007, amended
// 2026-12-24).

import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

import { INTERNAL_ERROR, INVALID_PARAMS, JsonRpcInvocationError } from "../../src/backends.ts";
import { beadStoreStub } from "../../src/beads.ts";
import { BLOB_PUT_FAULT_DIGEST, blobStoreStub } from "../../src/blob-store.ts";
import { runBeadCreateOrchestrator } from "../../src/routes/bead-create-orchestrator.ts";
import { beadCanonicalBytesV1, beadCanonicalDigestV1 } from "../../src/storage/bead-canonical.ts";
import { digestBytes } from "../../src/storage/canonical.ts";
import { RETRY_BACKOFF_MS } from "../../src/storage/pending-attestations.ts";
import { asDigest } from "../../src/storage/types.ts";
import { MAX_LABELS } from "../../src/tool-schemas/beads.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import type { Bead, Env } from "../../src/types.ts";
import { declaredOrigin, serializeOrigins } from "../../src/wire/origin.ts";
import { storeToolCall, storeToolValue, storedBead as heldBead, storedBeads } from "../helpers/bead-store.ts";
import { runAlarmAfter } from "../helpers/trust-store.ts";

const gatewayEnv = env as unknown as Env;
const CERT = new Uint8Array([0xCA, 0xFE, 0xDE, 0xAD]);
const SIG  = new Uint8Array([0xBE, 0xEF, 0xFA, 0xCE]);

let counter = 0;
const repo = () => `/repos/bead-create-${counter++}-${crypto.randomUUID()}`;
const peer = () => `sha256:bead-create-${counter++}-${crypto.randomUUID()}`;

// Each store consumes its test fault when it is reached (src/blob-store.ts,
// src/beads.ts, src/trust-store.ts), so a fault still installed after a call
// is a store the call never reached.
type FaultKey = "applyAttestation" | "blobStorePut" | "beadStoreWrite";
const FAULT_KEYS: readonly FaultKey[] = ["applyAttestation", "beadStoreWrite", "blobStorePut"];
function faults(): Map<FaultKey, { failOnce: boolean }> {
  const g = globalThis as { __cloisterTestFaults?: Map<FaultKey, { failOnce: boolean }> };
  g.__cloisterTestFaults ??= new Map();
  return g.__cloisterTestFaults;
}
afterEach(() => faults().clear());

/**
 * The canonical request a lease signs for one call (interlace-spec 0.1.0
 * §3.2): method, URL, timestamp and nonce, each ended by LF, then the body.
 * Each call's is its own, as each request a peer sends is.
 */
function requestBytes(): Uint8Array {
  return new TextEncoder().encode(`POST\nhttp://x/mcp\n1600000000000\n${crypto.randomUUID()}\n{"jsonrpc":"2.0"}`);
}

function create(
  toolArgs: unknown, peerFp: string, nowMs = Date.now(),
  requestCanon: Uint8Array = requestBytes(), callEnv: Env = gatewayEnv,
) {
  return runBeadCreateOrchestrator({
    toolArgs,
    env:     callEnv,
    context: { peerFp, scope: "tool:bead_create:*", certDer: CERT, sig: SIG, requestCanon },
    nowMs,
  });
}

async function refusal(
  toolArgs: unknown, peerFp: string, requestCanon?: Uint8Array, callEnv?: Env,
): Promise<JsonRpcInvocationError> {
  try {
    await create(toolArgs, peerFp, undefined, requestCanon, callEnv);
  } catch (error) {
    if (error instanceof JsonRpcInvocationError) return error;
    throw error;
  }
  throw new Error("bead_create took the arguments");
}

/** The bead `id` the store holds; the test fails when it holds none. */
async function storedBead(repoPath: string, id: string): Promise<Bead> {
  const bead = await heldBead(gatewayEnv, repoPath, id);
  if (bead === undefined) throw new Error(`${repoPath} holds no bead ${id}`);
  return bead;
}

describe("bead_create's arguments are its schema's", () => {
  it("refuses arguments its schema refuses, -32602, before any store is reached", async () => {
    const repoPath = repo();
    const peerFp = peer();
    const cases: [string, unknown][] = [
      ["no repo", { title: "t" }],
      ["an empty repo", { repo: "", title: "t" }],
      ["no title", { repo: repoPath }],
      ["an id of the caller's", { repo: repoPath, title: "t", id: "chosen" }],
      ["a digest of the caller's", { repo: repoPath, title: "t", content_hash: "0".repeat(64) }],
      ["a priority out of range", { repo: repoPath, title: "t", priority: 9 }],
      ["a priority that is not an integer", { repo: repoPath, title: "t", priority: 1.5 }],
      ["a label that is not text", { repo: repoPath, title: "t", labels: ["ok", 7] }],
      ["more labels than a bead carries", {
        repo: repoPath, title: "t", labels: Array.from({ length: MAX_LABELS + 1 }, (_, i) => `l${i}`),
      }],
      ["an origin that is empty", { repo: repoPath, title: "t", origins: [""] }],
      ["arguments that are not an object", "bead"],
    ];
    for (const [label, args] of cases) {
      for (const key of FAULT_KEYS) faults().set(key, { failOnce: true });
      const refused = await refusal(args, peerFp);
      expect(refused.code, label).toBe(INVALID_PARAMS);
      expect(refused.message.startsWith("bead_create: invalid arguments: "), label).toBe(true);
      expect([...faults().keys()].sort(), label).toEqual([...FAULT_KEYS].sort());
    }
    faults().clear();
    const trustStore = trustStoreStub(gatewayEnv);
    expect(await trustStore.lastAttestationForPeer(peerFp)).toBeNull();
    expect(await trustStore.listPendingForPeer(peerFp)).toEqual([]);
    expect(await storedBeads(gatewayEnv, repoPath)).toEqual([]);
  });
});

describe("bead_create's row is the bead it hashed", () => {
  it("writes the bead's own timestamps, so the digest recomputed from the row is the one attested", async () => {
    // A time far from the store's clock: a row the store stamped itself would
    // hold today's, and the digest of the row would not be the one attested.
    const nowMs = 1_600_000_000_000;
    const repoPath = repo();
    const peerFp = peer();
    const result = await create({
      repo: repoPath, title: "hashed", description: "as written", priority: 3,
      labels: ["b", "a"], created_by: "a peer",
    }, peerFp, nowMs);

    const row = await storedBead(repoPath, result.id);
    expect(row.created_at).toBe("2020-09-13 12:26:40");
    expect(row.updated_at).toBe("2020-09-13 12:26:40");
    expect(row).toMatchObject({
      id: result.id, title: "hashed", description: "as written", state: "open", priority: 3,
      labels: ["b", "a"], created_by: "a peer", repo: repoPath, content_hash: result.content_hash,
    });
    expect(await beadCanonicalDigestV1(row)).toBe(result.content_hash);
    const blob = await blobStoreStub(gatewayEnv).get(asDigest(result.content_hash));
    expect(blob).toEqual(beadCanonicalBytesV1(row));
    const head = await trustStoreStub(gatewayEnv).lastAttestationForPeer(peerFp);
    expect(head?.content_hash).toBe(result.content_hash);
    expect(head?.bead_id).toBe(result.id);
  });

  it("writes what the call leaves out as the bead has it, in the row and the hash alike", async () => {
    const repoPath = repo();
    const result = await create({ repo: repoPath, title: "bare" }, peer(), 1_600_000_000_000);
    const row = await storedBead(repoPath, result.id);
    expect(row).toMatchObject({ description: "", priority: 0, labels: [], state: "open" });
    expect(row.created_by).toBeUndefined();
    expect(await beadCanonicalDigestV1(row)).toBe(result.content_hash);
  });

  it("writes a bead once: an id the store holds is refused, and the row it holds stays", async () => {
    const repoPath = repo();
    const result = await create({ repo: repoPath, title: "first" }, peer(), 1_600_000_000_000);
    const first = await storedBead(repoPath, result.id);
    const again = await beadStoreStub(gatewayEnv, repoPath).writeBead(
      { ...first, title: "second" },
      asDigest(result.content_hash),
    );
    expect(again.ok).toBe(false);
    expect(await storedBead(repoPath, result.id)).toEqual(first);
  });

  it("the store's own bead_create takes no id and no digest from its caller", async () => {
    // A call reaches it only when the lease gate is off, and such a bead has
    // no attestation: its schema refuses an id and a digest, its id is the
    // store's, and it holds no digest.
    const repoPath = repo();
    const refused = await storeToolCall(gatewayEnv, repoPath, "bead_create", {
      repo: repoPath, title: "unattested", id: "chosen", content_hash: "f".repeat(64),
    });
    expect(refused.error).toEqual({
      code:    INVALID_PARAMS,
      message: 'bead_create: invalid arguments: arguments: unknown argument "id" and 1 more',
    });
    expect(await storedBeads(gatewayEnv, repoPath)).toEqual([]);

    const created = await storeToolValue<{ id: string; content_hash: string | null }>(gatewayEnv, repoPath, "bead_create", {
      repo: repoPath, title: "unattested",
    });
    expect(created.content_hash).toBeNull();
    expect((await storedBead(repoPath, created.id)).content_hash).toBeUndefined();
  });
});

describe("bead_create's attestation names the request the lease signed", () => {
  it("the row names the request by its SHA-256, the store holds its bytes, and the two rows of two calls name two requests", async () => {
    const repoPath = repo();
    const peerFp = peer();
    const first = requestBytes();
    const second = requestBytes();
    await create({ repo: repoPath, title: "one" }, peerFp, 1_600_000_000_000, first);
    await create({ repo: repoPath, title: "two" }, peerFp, 1_600_000_001_000, second);

    const rows = await trustStoreStub(gatewayEnv).listAttestationsForPeer(peerFp);
    expect(rows.map((row) => row.request_hash)).toEqual([await digestBytes(first), await digestBytes(second)]);
    // The store's rows cross its RPC, where a blob may arrive as an ArrayBuffer.
    expect(rows.map((row) => Array.from(new Uint8Array(row.sig)))).toEqual([Array.from(SIG), Array.from(SIG)]);
    const blobs = blobStoreStub(gatewayEnv);
    expect(await blobs.get(await digestBytes(first))).toEqual(first);
    expect(await blobs.get(await digestBytes(second))).toEqual(second);
  });

  it("refuses the call, -32603, when the store does not take the request: no store after it is reached and no row is written", async () => {
    const repoPath = repo();
    const peerFp = peer();
    const request = requestBytes();
    // The request is the first put, so it takes the store's one fault. The
    // faults of the stores after it are still installed afterwards: a store
    // consumes its fault when it is reached.
    for (const key of FAULT_KEYS) faults().set(key, { failOnce: true });
    const refused = await refusal({ repo: repoPath, title: "unheld" }, peerFp, request);
    expect(refused.code).toBe(INTERNAL_ERROR);
    expect(refused.message).toBe("bead_create: BlobStore.put faulted (test-only sentinel)");
    expect([...faults().keys()].sort()).toEqual(["applyAttestation", "beadStoreWrite"]);
    faults().clear();

    expect(await blobStoreStub(gatewayEnv).has(await digestBytes(request))).toBe(false);
    const trustStore = trustStoreStub(gatewayEnv);
    expect(await trustStore.lastAttestationForPeer(peerFp)).toBeNull();
    expect(await trustStore.listPendingForPeer(peerFp)).toEqual([]);
    expect(await storedBeads(gatewayEnv, repoPath)).toEqual([]);
  });

  it("refuses the call when the store takes the request and not the bead: the request is held, and no row names it", async () => {
    const repoPath = repo();
    const peerFp = peer();
    const request = requestBytes();
    // A store that takes its first put and answers the second as the fault
    // seam does. The first put is the request's, the second the bead's.
    const real = blobStoreStub(gatewayEnv);
    const puts: Uint8Array[] = [];
    const secondPutFails = {
      idFromName: (name: string) => gatewayEnv.BLOB_STORE.idFromName(name),
      get: () => ({
        put: async (bytes: Uint8Array) => {
          puts.push(bytes);
          return puts.length === 2 ? BLOB_PUT_FAULT_DIGEST : real.put(bytes);
        },
      }),
    };
    const callEnv = Object.assign({}, gatewayEnv, { BLOB_STORE: secondPutFails }) as unknown as Env;
    for (const key of ["applyAttestation", "beadStoreWrite"] as const) faults().set(key, { failOnce: true });

    const refused = await refusal({ repo: repoPath, title: "half" }, peerFp, request, callEnv);

    expect(refused.code).toBe(INTERNAL_ERROR);
    expect(refused.message).toBe("bead_create: BlobStore.put faulted (test-only sentinel)");
    expect(puts.length).toBe(2);
    expect(puts[0]).toEqual(request);
    expect([...faults().keys()].sort()).toEqual(["applyAttestation", "beadStoreWrite"]);
    faults().clear();
    expect(await real.get(await digestBytes(request))).toEqual(request);
    const trustStore = trustStoreStub(gatewayEnv);
    expect(await trustStore.lastAttestationForPeer(peerFp)).toBeNull();
    expect(await trustStore.listPendingForPeer(peerFp)).toEqual([]);
    expect(await storedBeads(gatewayEnv, repoPath)).toEqual([]);
  });

  it("a put that throws refuses the call with the store's reason", async () => {
    const repoPath = repo();
    const peerFp = peer();
    const throwing = {
      idFromName: (name: string) => gatewayEnv.BLOB_STORE.idFromName(name),
      get: () => ({ put: (): never => { throw new Error("the store is full"); } }),
    };
    const callEnv = Object.assign({}, gatewayEnv, { BLOB_STORE: throwing }) as unknown as Env;

    const refused = await refusal({ repo: repoPath, title: "thrown" }, peerFp, requestBytes(), callEnv);

    expect(refused.code).toBe(INTERNAL_ERROR);
    expect(refused.message).toBe("bead_create: BlobStore.put failed: the store is full");
    expect(await trustStoreStub(gatewayEnv).lastAttestationForPeer(peerFp)).toBeNull();
    expect(await storedBeads(gatewayEnv, repoPath)).toEqual([]);
  });

  it("a pending attestation holds the write that failed, and the row the store's alarm lands is that write's", async () => {
    const repoPath = repo();
    const peerFp = peer();
    const request = requestBytes();
    const source = "https://example.test/a-source";
    // The write fails at the clock's time: the store sets its alarm for the
    // row's retry, half a minute on, and the test runs the alarm then.
    const failedAt = Date.now();
    faults().set("applyAttestation", { failOnce: true });
    const result = await create({ repo: repoPath, title: "late", origins: [source] }, peerFp, failedAt, request);
    faults().clear();

    // What the write would have written, under the names both tables give it.
    const wrote = {
      content_hash: result.content_hash, content_type: "bead/v1", scope: "tool:bead_create:*",
      request_hash: await digestBytes(request), bead_id: result.id,
      origins: serializeOrigins([declaredOrigin(source, peerFp)]), prev_peer_ref: null,
    };
    const trustStore = trustStoreStub(gatewayEnv);
    const pending = await trustStore.listPendingForPeer(peerFp);
    expect(pending.length).toBe(1);
    expect(pending[0]).toMatchObject({
      ...wrote, attempts: 0, created_at: failedAt, next_retry_at: failedAt + RETRY_BACKOFF_MS[0]!,
    });
    expect(await trustStore.lastAttestationForPeer(peerFp)).toBeNull();

    expect(await runAlarmAfter(trustStore, RETRY_BACKOFF_MS[0]! + 1_000)).toBe(true);

    const rows = await trustStore.listAttestationsForPeer(peerFp);
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ ...wrote, seq: 1, prev_self_ref: null });
    // The store's rows cross its RPC, where a blob may arrive as an ArrayBuffer.
    expect(Array.from(new Uint8Array(rows[0]!.cert))).toEqual(Array.from(CERT));
    expect(Array.from(new Uint8Array(rows[0]!.sig))).toEqual(Array.from(SIG));
    expect(await trustStore.listPendingForPeer(peerFp)).toEqual([]);
    // The bead's row is the one the attestation names.
    expect((await storedBead(repoPath, result.id)).content_hash).toBe(result.content_hash);
  });
});
