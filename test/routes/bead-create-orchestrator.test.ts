// SPDX-License-Identifier: AGPL-3.0-or-later
//
// bead_create through the cross-DO orchestrator, with real Durable Objects:
// its arguments are its schema's, read before anything is written (ADR-0006,
// amended 2026-12-22), and the row it writes is the bead it hashed, so the
// digest recomputed from the row is the one the attestation names (ADR-0003,
// amended 2026-12-22).

import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

import { INVALID_PARAMS, JsonRpcInvocationError } from "../../src/backends.ts";
import { beadStoreStub } from "../../src/beads.ts";
import { blobStoreStub } from "../../src/blob-store.ts";
import { runBeadCreateOrchestrator } from "../../src/routes/bead-create-orchestrator.ts";
import { beadCanonicalBytesV1, beadCanonicalDigestV1 } from "../../src/storage/bead-canonical.ts";
import { asDigest } from "../../src/storage/types.ts";
import { MAX_LABELS } from "../../src/tool-schemas/beads.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import type { Bead, Env } from "../../src/types.ts";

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

function create(toolArgs: unknown, peerFp: string, nowMs = Date.now()) {
  return runBeadCreateOrchestrator({
    toolArgs,
    env:     gatewayEnv,
    context: { peerFp, scope: "bead_create:*", certDer: CERT, sig: SIG },
    nowMs,
  });
}

async function refusal(toolArgs: unknown, peerFp: string): Promise<JsonRpcInvocationError> {
  try {
    await create(toolArgs, peerFp);
  } catch (error) {
    if (error instanceof JsonRpcInvocationError) return error;
    throw error;
  }
  throw new Error("bead_create took the arguments");
}

/** A call of one of the store's own methods, as the bead tools reach it. */
async function storeCall<T>(repoPath: string, method: string, params: Record<string, unknown>): Promise<T> {
  const res = await beadStoreStub(gatewayEnv, repoPath).fetch(new Request("https://internal/", {
    method:  "POST",
    headers: { "content-type": "application/json" },
    body:    JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
  }));
  const body = await res.json<{ result?: T; error?: { message: string } }>();
  if (body.result === undefined) throw new Error(`${method} answered ${JSON.stringify(body.error)}`);
  return body.result;
}

const storedBead = async (repoPath: string, id: string) =>
  (await storeCall<{ bead: Bead }>(repoPath, "bead_get", { id })).bead;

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
    expect((await storeCall<{ beads: Bead[] }>(repoPath, "bead_list", {})).beads).toEqual([]);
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
    // no attestation: its id is the store's, and it holds no digest.
    const repoPath = repo();
    const created = await storeCall<{ id: string; content_hash: string | null }>(repoPath, "bead_create", {
      repo: repoPath, title: "unattested", id: "chosen", content_hash: "f".repeat(64),
    });
    expect(created.id).not.toBe("chosen");
    expect(created.content_hash).toBeNull();
    expect((await storedBead(repoPath, created.id)).content_hash).toBeUndefined();
  });
});
