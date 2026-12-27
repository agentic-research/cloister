// SPDX-License-Identifier: AGPL-3.0-or-later
//
// bead_create through the cross-DO orchestrator, with real Durable Objects:
// its arguments are its schema's, read before anything is written (ADR-0006,
// amended 2026-12-22), and the row it writes is the bead it hashed, so the
// digest recomputed from the row is the one the attestation names (ADR-0003,
// amended 2026-12-22). The attestation names the request the lease signed
// too, which the store holds before any row is written (ADR-0007, amended
// 2026-12-24). The bead's store shows the bead once the trust store has its
// attestation, a row of the peer's chain or a write that waits on the trust
// store's alarm, and what it could not hand over its own alarm takes up again
// (ADR-0012, amended 2026-12-26). A run that has begun ends, whether its
// caller waits or not.

import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { INTERNAL_ERROR, INVALID_PARAMS, JsonRpcInvocationError } from "../../src/backends.ts";
import { beadStoreStub } from "../../src/beads.ts";
import { blobStoreStub } from "../../src/blob-store.ts";
import type { AfterAnswer } from "../../src/router.ts";
import { __resetBeadStoreDoWarnedForTest, runBeadCreateOrchestrator } from "../../src/routes/bead-create-orchestrator.ts";
import { beadCanonicalBytesV1, beadCanonicalDigestV1 } from "../../src/storage/bead-canonical.ts";
import { digestBytes } from "../../src/storage/canonical.ts";
import { RETRY_BACKOFF_MS } from "../../src/storage/pending-attestations.ts";
import { asDigest } from "../../src/storage/types.ts";
import { MAX_LABELS } from "../../src/tool-schemas/beads.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import type { Bead, Env } from "../../src/types.ts";
import { declaredOrigin, serializeOrigins } from "../../src/wire/origin.ts";
import {
  attestationOf, stagedBeads, storeToolCall, storeToolValue, storedBead as heldBead, storedBeads,
} from "../helpers/bead-store.ts";
import { REFUSED, refuseRows, takeRows } from "../helpers/refuse-rows.ts";
import { runAlarmAfter } from "../helpers/trust-store.ts";
import { watchedStores } from "../helpers/watched-stores.ts";

const gatewayEnv = env as unknown as Env;
const CERT = new Uint8Array([0xCA, 0xFE, 0xDE, 0xAD]);
const SIG  = new Uint8Array([0xBE, 0xEF, 0xFA, 0xCE]);

let counter = 0;
const repo = () => `/repos/bead-create-${counter++}-${crypto.randomUUID()}`;
const peer = () => `sha256:bead-create-${counter++}-${crypto.randomUUID()}`;

// The blob store and the trust store are every test's, so what a test has one
// refuse is undone after it. A bead store is a repository's, and each test
// names a repository of its own.
afterEach(async () => {
  vi.restoreAllMocks();
  await takeRows(blobStoreStub(gatewayEnv), "store_blobs");
  await takeRows(trustStoreStub(gatewayEnv), "peer_attestations");
  await takeRows(trustStoreStub(gatewayEnv), "pending_attestations");
});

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
  afterAnswer: AfterAnswer = createExecutionContext(),
) {
  return runBeadCreateOrchestrator({
    toolArgs,
    env:     callEnv,
    context: { peerFp, scope: "tool:bead_create:*", certDer: CERT, sig: SIG, requestCanon },
    nowMs,
    afterAnswer,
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

/** What the cluster's trust store holds of a peer: its chain, and the writes that wait on a retry. */
async function attested(peerFp: string) {
  const trustStore = trustStoreStub(gatewayEnv);
  return {
    chain:   await trustStore.listAttestationsForPeer(peerFp),
    pending: await trustStore.listPendingForPeer(peerFp),
  };
}

/** The lines `target` logged, of what a spy on one console method caught. */
function linesOf(spy: { mock: { calls: unknown[][] } }, target: string): Record<string, unknown>[] {
  return spy.mock.calls
    .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    .filter((line) => line["target"] === target);
}

/** Have the cluster's trust store take no row of `peerFp`'s, in its chain or among the writes that wait. */
async function takeNothingOf(peerFp: string): Promise<void> {
  await refuseRows(trustStoreStub(gatewayEnv), "peer_attestations", `NEW.peer_fingerprint = '${peerFp}'`);
  await refuseRows(trustStoreStub(gatewayEnv), "pending_attestations", `NEW.peer_fp = '${peerFp}'`);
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
      ["text no UTF-8 encodes", { repo: repoPath, title: "a\ud800" }],
      ["arguments that are not an object", "bead"],
    ];
    const { callEnv, calls } = watchedStores(gatewayEnv);
    for (const [label, args] of cases) {
      const refused = await refusal(args, peerFp, undefined, callEnv);
      expect(refused.code, label).toBe(INVALID_PARAMS);
      expect(refused.message.startsWith("bead_create: invalid arguments: "), label).toBe(true);
    }
    expect(calls).toEqual([]);
    expect(await attested(peerFp)).toEqual({ chain: [], pending: [] });
    expect(await storedBeads(gatewayEnv, repoPath)).toEqual([]);
  });
});

describe("the gateway's own bead store is one that goes (ADR-0033, amended 2026-12-27)", () => {
  it("an isolate says so once, however many beads it creates, and names the tool that makes one in rosary", async () => {
    __resetBeadStoreDoWarnedForTest();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const title of ["one", "two", "three"]) await create({ repo: repo(), title }, peer());
    const said = warn.mock.calls
      .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      .filter((line) => line["event"] === "bead_create.legacy_backend");
    expect(said).toEqual([{
      event:       "bead_create.legacy_backend",
      backend:     "do",
      deprecation: "cloister-f34f7b: the gateway's own bead store goes, and rosary keeps the beads",
      actionable:  "create beads with rosary's rsry_bead_create, and name it in the /mcp route's attests",
      related_adr: "ADR-0033, amended 2026-12-27",
    }]);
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
    const { chain, pending } = await attested(peerFp);
    expect(chain.map((each) => [each.content_hash, each.bead_id])).toEqual([[result.content_hash, result.id]]);
    expect(pending).toEqual([]);
  });

  it("keeps each text as it was sent, whatever UTF-8 encodes, so the digest recomputed from the row is the one attested", async () => {
    const texts = [
      "", "\u0000a\u0000", "\ufeffa byte order mark", "e\u0301 and \u00e9", "\r\n\t\u0085\u2028", "\u{1f600}", "\uffff\u{10ffff}", "\ufffd",
    ];
    const repoPath = repo();
    for (const text of texts) {
      const label = JSON.stringify(text);
      const result = await create({ repo: repoPath, title: text, description: text, labels: [text], created_by: text }, peer());
      const row = await storedBead(repoPath, result.id);
      expect(row, label).toMatchObject({ title: text, description: text, labels: [text], created_by: text });
      expect(await beadCanonicalDigestV1(row), label).toBe(result.content_hash);
    }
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
    const second = { ...first, title: "second" };
    const peerFp = peer();
    const attestation = await attestationOf(second, peerFp);
    await expect(() => beadStoreStub(gatewayEnv, repoPath).writeBead(second, attestation))
      .rejects.toThrow(`the store holds a bead ${result.id}`);
    expect(await storedBead(repoPath, result.id)).toEqual(first);
    // Nothing of the second is held, and nothing attests it.
    expect(await stagedBeads(gatewayEnv, repoPath)).toEqual([]);
    expect(await attested(peerFp)).toEqual({ chain: [], pending: [] });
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

describe("bead_create's handoff, a store at a time", () => {
  it("puts the request and the bead, then gives the bead's store the bead with its attestation, which that store hands on", async () => {
    const peerFp = peer();
    const { callEnv, calls } = watchedStores(gatewayEnv);
    const created = await create({ repo: repo(), title: "in order" }, peerFp, undefined, undefined, callEnv);
    expect(calls).toEqual(["BLOB_STORE.put", "BLOB_STORE.put", "BEAD_STORE.writeBead"]);
    expect((await attested(peerFp)).chain.map((row) => row.bead_id)).toEqual([created.id]);
  });

  it("refuses the call, -32603, when the bead's store does not take the row: the store after it is not reached, and no row is written", async () => {
    const repoPath = repo();
    const peerFp = peer();
    const request = requestBytes();
    const { callEnv, calls } = watchedStores(gatewayEnv);
    await refuseRows(beadStoreStub(gatewayEnv, repoPath), "staged_beads");

    const refused = await refusal({ repo: repoPath, title: "unwritten" }, peerFp, request, callEnv);

    expect(refused.code).toBe(INTERNAL_ERROR);
    expect(refused.message).toBe(`bead_create: BeadStore.writeBead failed: ${REFUSED}`);
    expect(calls).toEqual(["BLOB_STORE.put", "BLOB_STORE.put", "BEAD_STORE.writeBead"]);
    expect(await blobStoreStub(gatewayEnv).get(await digestBytes(request))).toEqual(request);
    expect(await attested(peerFp)).toEqual({ chain: [], pending: [] });
    expect(await storedBeads(gatewayEnv, repoPath)).toEqual([]);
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
    const { callEnv, calls } = watchedStores(gatewayEnv);
    await refuseRows(blobStoreStub(gatewayEnv), "store_blobs");

    const refused = await refusal({ repo: repoPath, title: "unheld" }, peerFp, request, callEnv);

    expect(refused.code).toBe(INTERNAL_ERROR);
    expect(refused.message).toBe(`bead_create: BlobStore.put failed: ${REFUSED}`);
    expect(calls).toEqual(["BLOB_STORE.put"]);
    expect(await blobStoreStub(gatewayEnv).size(await digestBytes(request))).toBeNull();
    expect(await attested(peerFp)).toEqual({ chain: [], pending: [] });
    expect(await storedBeads(gatewayEnv, repoPath)).toEqual([]);
  });

  it("refuses the call when the store takes the request and not the bead: the request is held, and no row names it", async () => {
    const repoPath = repo();
    const peerFp = peer();
    const request = requestBytes();
    const { callEnv, calls } = watchedStores(gatewayEnv);
    // The store takes the request, the first put, and nothing else.
    await refuseRows(blobStoreStub(gatewayEnv), "store_blobs", `NEW.digest IS NOT '${await digestBytes(request)}'`);

    const refused = await refusal({ repo: repoPath, title: "half" }, peerFp, request, callEnv);

    expect(refused.code).toBe(INTERNAL_ERROR);
    expect(refused.message).toBe(`bead_create: BlobStore.put failed: ${REFUSED}`);
    expect(calls).toEqual(["BLOB_STORE.put", "BLOB_STORE.put"]);
    expect(await blobStoreStub(gatewayEnv).get(await digestBytes(request))).toEqual(request);
    expect(await attested(peerFp)).toEqual({ chain: [], pending: [] });
    expect(await storedBeads(gatewayEnv, repoPath)).toEqual([]);
  });
});

describe("bead_create's bead is shown once the trust store has its attestation", () => {
  it("the calls one peer has in flight together are each in its chain, one after another, and none waits", async () => {
    const repoPath = repo();
    const peerFp = peer();
    const created = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      create({ repo: repoPath, title: `bead ${i}` }, peerFp)));

    const { chain, pending } = await attested(peerFp);
    expect(pending).toEqual([]);
    expect(chain.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(chain.map((row) => row.prev_self_ref)).toEqual([null, ...chain.slice(0, -1).map((row) => row.content_hash)]);
    expect(chain.map((row) => [row.bead_id, row.content_hash]).sort())
      .toEqual(created.map((bead) => [bead.id, bead.content_hash]).sort());
  });

  it("a write the chain's table refuses waits, whole, and the row the store's alarm lands is that write's", async () => {
    const repoPath = repo();
    const peerFp = peer();
    const request = requestBytes();
    const source = "https://example.test/a-source";
    // The write fails at the clock's time: the store sets its alarm for the
    // row's retry, half a minute on, and the test runs the alarm then.
    const failedAt = Date.now();
    await refuseRows(trustStoreStub(gatewayEnv), "peer_attestations", `NEW.peer_fingerprint = '${peerFp}'`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await create({ repo: repoPath, title: "late", origins: [source] }, peerFp, failedAt, request);
    expect(linesOf(warn, "trust_store")).toEqual([{
      target: "trust_store", op: "apply_attestation", outcome: "not_landed",
      peer_fp: peerFp, content_hash: result.content_hash, err: { type: "Error", message: REFUSED },
    }]);
    await takeRows(trustStoreStub(gatewayEnv), "peer_attestations");

    // What the write would have written, under the names both tables give it.
    const wrote = {
      content_hash: result.content_hash, content_type: "bead/v1", scope: "tool:bead_create:*",
      request_hash: await digestBytes(request), bead_id: result.id,
      origins: serializeOrigins([declaredOrigin(source, peerFp)]), prev_peer_ref: null,
    };
    const waiting = await attested(peerFp);
    expect(waiting.chain).toEqual([]);
    expect(waiting.pending.length).toBe(1);
    expect(waiting.pending[0]).toMatchObject({
      ...wrote, attempts: 0, created_at: failedAt, next_retry_at: failedAt + RETRY_BACKOFF_MS[0]!,
    });

    expect(await runAlarmAfter(trustStoreStub(gatewayEnv), RETRY_BACKOFF_MS[0]! + 1_000)).toBe(true);

    const landed = await attested(peerFp);
    expect(landed.pending).toEqual([]);
    expect(landed.chain.length).toBe(1);
    const row = landed.chain[0]!;
    expect(row).toMatchObject({ ...wrote, seq: 1, prev_self_ref: null });
    // The store's rows cross its RPC, where a blob may arrive as an ArrayBuffer.
    expect(Array.from(new Uint8Array(row.cert))).toEqual(Array.from(CERT));
    expect(Array.from(new Uint8Array(row.sig))).toEqual(Array.from(SIG));
    // The bead's row is the one the attestation names.
    expect((await storedBead(repoPath, result.id)).content_hash).toBe(result.content_hash);
  });

  it("refuses the call, -32603, when the trust store takes neither row, and names the bead: no tool shows it until the trust store has its attestation", async () => {
    const repoPath = repo();
    const peerFp = peer();
    await takeNothingOf(peerFp);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    const refused = await refusal({ repo: repoPath, title: "held back" }, peerFp);

    const staged = await stagedBeads(gatewayEnv, repoPath);
    expect(staged.map((bead) => bead.title)).toEqual(["held back"]);
    const { id, content_hash } = staged[0]!;
    expect(refused.code).toBe(INTERNAL_ERROR);
    expect(refused.message).toBe(
      `bead_create: BeadStore.writeBead failed: bead ${id} is staged, and not shown yet: ${REFUSED}. ` +
      "The store tries again until it is",
    );
    expect(await storedBeads(gatewayEnv, repoPath)).toEqual([]);
    expect(await attested(peerFp)).toEqual({ chain: [], pending: [] });

    await takeRows(trustStoreStub(gatewayEnv), "peer_attestations");
    await takeRows(trustStoreStub(gatewayEnv), "pending_attestations");
    expect(await runAlarmAfter(beadStoreStub(gatewayEnv, repoPath), RETRY_BACKOFF_MS[0]! + 1_000)).toBe(true);

    expect((await storedBead(repoPath, id)).content_hash).toBe(content_hash);
    expect(await stagedBeads(gatewayEnv, repoPath)).toEqual([]);
    const { chain, pending } = await attested(peerFp);
    expect(chain.map((row) => [row.bead_id, row.content_hash])).toEqual([[id, content_hash]]);
    expect(pending).toEqual([]);
  });
});

describe("bead_create's run ends, whether its caller waits or not", () => {
  /** What a request's `waitUntil` was given: the work the runtime is to see to its end. */
  function heldToTheEnd(): { afterAnswer: AfterAnswer; held: Promise<unknown>[] } {
    const held: Promise<unknown>[] = [];
    return { afterAnswer: { waitUntil: (promise) => { held.push(promise); } }, held };
  }

  it("gives the runtime the run to hold as it begins, and what it is given ends once the bead is shown", async () => {
    const repoPath = repo();
    const { afterAnswer, held } = heldToTheEnd();
    const run = create({ repo: repoPath, title: "held" }, peer(), undefined, undefined, undefined, afterAnswer);
    expect(held.length).toBe(1);

    // The caller has gone: only what the runtime holds is waited for.
    expect(await held[0]).toBeUndefined();
    expect((await storedBeads(gatewayEnv, repoPath)).map((bead) => bead.title)).toEqual(["held"]);
    await run;
  });

  it("what the runtime holds ends without a rejection when the call is refused", async () => {
    const repoPath = repo();
    await refuseRows(beadStoreStub(gatewayEnv, repoPath), "staged_beads");
    const { afterAnswer, held } = heldToTheEnd();
    const run = create({ repo: repoPath, title: "refused" }, peer(), undefined, undefined, undefined, afterAnswer);
    await expect(run).rejects.toThrow(`bead_create: BeadStore.writeBead failed: ${REFUSED}`);
    expect(held.length).toBe(1);
    expect(await held[0]).toBeUndefined();
  });
});
