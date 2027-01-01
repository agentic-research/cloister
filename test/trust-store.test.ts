import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import leaseCounterVectors from "../interlace-spec/0.1.0/test-vectors/lease-counter.json";
import type { AttestationWrite, PeerAttestation } from "../src/storage/peer-attestations.ts";
import { RETRY_BACKOFF_MS } from "../src/storage/pending-attestations.ts";
import { ZERO_HASH, nextChainHash } from "../src/storage/peer-lease-counters.ts";
import { asDigest } from "../src/storage/types.ts";
import { attest, trustStoreStub, type TrustStore } from "../src/trust-store.ts";
import type { Env } from "../src/types.ts";
import { REFUSED, refuseRemoval, refuseRows, takeRows } from "./helpers/refuse-rows.ts";
import { holdPending, leavePending, runAlarmAfter } from "./helpers/trust-store.ts";

// TrustStore RPC integration — exercises the methods exposed on the DO
// (vs. the pure helpers tested per-module). Uses unique idFromName per
// test for isolation since these tests mutate state.

let counter = 0;
function freshStub() {
  return env.TRUST_STORE.get(
    env.TRUST_STORE.idFromName(`trust-store-rpc-test-${counter++}-${Math.random()}`),
  );
}

const PEER  = "sha256:abc123";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const SCOPE  = "tool:bead_create:/r/foo";
const CERT   = new Uint8Array([0xCA, 0xFE]);
const SIG    = new Uint8Array([0xBA, 0xBE]);

/** A write of PEER's that attests HASH_A, and `over`. */
const baseWrite = (over: Partial<AttestationWrite> = {}): AttestationWrite => ({
  peerFingerprint: PEER,
  contentHash:     HASH_A,
  contentType:     "bead/v1",
  scope:           SCOPE,
  cert:            CERT,
  sig:             SIG,
  requestHash:     null,
  prevPeerRef:     null,
  nowMs:           1_000,
  ...over,
});

/** Hand a store a write its chain takes, and give the row it is. */
async function landed(stub: DurableObjectStub<TrustStore>, write: AttestationWrite): Promise<PeerAttestation> {
  const row = await stub.applyAttestation(write);
  assert(row !== null, "the chain did not take the write");
  return row;
}

// ── applyAttestation RPC ─────────────────────────────────────────────────

describe("TrustStore.applyAttestation (RPC)", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("appends a peer's first row, and returns it", async () => {
    const stub = freshStub();
    const row = await landed(stub, baseWrite());
    expect([row.peer_fingerprint, row.seq, row.prev_self_ref, row.content_hash, row.created_at])
      .toEqual([PEER, 1, null, HASH_A, 1_000]);
  });

  it("subsequent rows chain correctly across RPC calls", async () => {
    const stub = freshStub();
    await stub.applyAttestation(baseWrite({ contentHash: HASH_A }));
    const second = await landed(stub, baseWrite({ contentHash: HASH_B }));
    expect([second.seq, second.prev_self_ref]).toEqual([2, HASH_A]);
  });

  it("writes of one peer in flight together each land, one after another, each linked to the row before it", async () => {
    // Each caller reaches the store through a stub of its own, as the
    // gateway's requests do, and none knows of the others. The other peer's
    // writes land among them, in a chain of their own.
    const id = env.TRUST_STORE.idFromName(`trust-store-rpc-test-in-flight-${Math.random()}`);
    const other = "sha256:def456";
    const hashOf = (i: number) => i.toString(16).padStart(64, "0");
    const written = await Promise.all(Array.from({ length: 16 }, (_, i) =>
      landed(env.TRUST_STORE.get(id), baseWrite({
        contentHash: hashOf(i), peerFingerprint: i % 4 === 3 ? other : PEER,
      }))));

    for (const [peer, count] of [[PEER, 12], [other, 4]] as const) {
      const chain = await env.TRUST_STORE.get(id).listAttestationsForPeer(peer);
      expect(chain.map((row) => row.seq)).toEqual(Array.from({ length: count }, (_, i) => i + 1));
      expect(chain.map((row) => row.prev_self_ref)).toEqual([null, ...chain.slice(0, -1).map((row) => row.content_hash)]);
      // Every write is in the chain once, as the row its caller was given.
      const mine = written.filter((row) => row.peer_fingerprint === peer).sort((a, b) => a.seq - b.seq);
      expect(chain.map((row) => [row.seq, row.content_hash])).toEqual(mine.map((row) => [row.seq, row.content_hash]));
    }
  });

  it("a write handed over again is the row it made, one after another and in flight together", async () => {
    const stub = freshStub();
    const first = await landed(stub, baseWrite());
    await stub.applyAttestation(baseWrite({ contentHash: HASH_B }));
    const again = await Promise.all([2_000, 3_000, 4_000].map((nowMs) => landed(stub, baseWrite({ nowMs }))));
    for (const row of again) expect([row.seq, row.content_hash, row.created_at]).toEqual([first.seq, HASH_A, 1_000]);
    expect((await stub.listAttestationsForPeer(PEER)).map((row) => row.content_hash)).toEqual([HASH_A, HASH_B]);
    expect(await stub.listPendingForPeer(PEER)).toEqual([]);
  });

  it("a write the chain refuses waits, and the store goes on serving the same stub", async () => {
    const stub = freshStub();
    await stub.applyAttestation(baseWrite({ contentHash: HASH_A }));
    await refuseRows(stub, "peer_attestations");

    const failed = baseWrite({ contentHash: HASH_B, nowMs: Date.now() });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await stub.applyAttestation(failed)).toBeNull();
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([{
      target: "trust_store", op: "apply_attestation", outcome: "not_landed",
      peer_fp: PEER, content_hash: HASH_B, err: { type: "Error", message: REFUSED },
    }]);
    expect((await stub.listAttestationsForPeer(PEER)).map((row) => row.content_hash)).toEqual([HASH_A]);
    expect((await stub.listPendingForPeer(PEER)).map((row) => row.content_hash)).toEqual([HASH_B]);

    // The table takes rows again, and the next write follows the last row.
    await takeRows(stub, "peer_attestations");
    const next = await landed(stub, baseWrite({ contentHash: "c".repeat(64) }));
    expect([next.seq, next.prev_self_ref]).toEqual([2, HASH_A]);

    // The write that waits, handed over again, is a row, and waits no more.
    const late = await landed(stub, failed);
    expect([late.seq, late.content_hash, late.prev_self_ref]).toEqual([3, HASH_B, "c".repeat(64)]);
    expect(await stub.listPendingForPeer(PEER)).toEqual([]);
  });

  it("a write that waits is a row and waits no more, in one step: where its wait cannot end, it is no row", async () => {
    const stub = freshStub();
    const write = baseWrite({ nowMs: Date.now() });
    await leavePending(stub, write);
    const waiting = await stub.listPendingForPeer(PEER);
    await refuseRemoval(stub, "pending_attestations");
    expect(await stub.applyAttestation(write)).toBeNull();
    expect(await stub.listAttestationsForPeer(PEER)).toEqual([]);
    expect(await stub.listPendingForPeer(PEER)).toEqual(waiting);
  });

  it("a write neither the chain nor the queue takes is refused with the queue's reason, and leaves nothing", async () => {
    const stub = freshStub();
    await refuseRows(stub, "peer_attestations");
    await refuseRows(stub, "pending_attestations");
    const refused = baseWrite({ nowMs: Date.now() });
    // The call is given as a function: a promise an RPC returns can be called
    // too, and `rejects` calls what can be, which would leave this one's
    // rejection with no handler.
    await expect(() => stub.applyAttestation(refused)).rejects.toThrow(REFUSED);
    expect(await stub.listAttestationsForPeer(PEER)).toEqual([]);
    expect(await stub.listPendingForPeer(PEER)).toEqual([]);

    // The same stub serves the next call.
    await takeRows(stub, "pending_attestations");
    await takeRows(stub, "peer_attestations");
    expect((await landed(stub, refused)).seq).toBe(1);
  });

  it("another request's write of a content that waits waits beside it, and each lands as a row of its own", async () => {
    const stub = freshStub();
    const nowMs = Date.now();
    const first = baseWrite({ scope: "first", nowMs });
    const second = baseWrite({ scope: "second", sig: new Uint8Array([7]), nowMs: nowMs + 1 });
    await leavePending(stub, first);
    await leavePending(stub, second);
    const waiting = async () => (await stub.listPendingForPeer(PEER)).map((row) => row.scope);
    expect(await waiting()).toEqual(["first", "second"]);

    // Each, handed over again, is a row, and it alone waits no more.
    expect((await landed(stub, second)).scope).toBe("second");
    expect(await waiting()).toEqual(["first"]);
    expect((await landed(stub, first)).scope).toBe("first");
    expect(await waiting()).toEqual([]);
    expect((await stub.listAttestationsForPeer(PEER)).map((row) => [row.seq, row.scope, row.content_hash]))
      .toEqual([[1, "second", HASH_A], [2, "first", HASH_A]]);
  });
});

// ── disclosure-feed RPC ──────────────────────────────────────────────────

describe("TrustStore.listAttestationsForPeer (RPC)", () => {
  it("returns the chain in seq-ASC order", async () => {
    const stub = freshStub();
    await stub.applyAttestation(baseWrite({ contentHash: HASH_A }));
    await stub.applyAttestation(baseWrite({ contentHash: HASH_B }));
    const list = await stub.listAttestationsForPeer(PEER);
    expect(list.map(r => r.seq)).toEqual([1, 2]);
  });

  it("supports the fromSeq cursor", async () => {
    const stub = freshStub();
    await stub.applyAttestation(baseWrite({ contentHash: HASH_A }));
    await stub.applyAttestation(baseWrite({ contentHash: HASH_B }));
    const tail = await stub.listAttestationsForPeer(PEER, { fromSeq: 2 });
    expect(tail.length).toBe(1);
    expect(tail[0]!.seq).toBe(2);
  });
});

// ── attest: the hand-over every caller makes ─────────────────────────────

describe("attest", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  /** A peer of a test's own in the cluster's store, which every test shares. */
  const peer = () => `sha256:attest-${crypto.randomUUID()}`;
  const cluster = () => trustStoreStub(env as unknown as Env);

  /**
   * The gateway's env, whose first `failures` stubs of the trust store answer
   * a call as `fail` does. A stub got after those reaches the store. `got`
   * counts the stubs.
   */
  function failing(
    failures: number, fail: (stub: DurableObjectStub<TrustStore>, write: AttestationWrite) => Promise<never>,
  ): { callEnv: Env; got: () => number } {
    const real = (env as unknown as Env).TRUST_STORE;
    let stubs = 0;
    const namespace = {
      idFromName: (name: string) => real.idFromName(name),
      get: (id: DurableObjectId) => {
        const stub = real.get(id);
        stubs += 1;
        return stubs > failures ? stub : { applyAttestation: (write: AttestationWrite) => fail(stub, write) };
      },
    };
    return { callEnv: Object.assign({}, env, { TRUST_STORE: namespace }) as unknown as Env, got: () => stubs };
  }

  /** The store's object is reset as the call reaches it, so this stub answers no more. */
  async function reset(stub: DurableObjectStub<TrustStore>, write: AttestationWrite): Promise<never> {
    await expect(runInDurableObject(stub, (_, state) => { state.abort("reset by the test"); }))
      .rejects.toThrow("reset by the test");
    // This call is refused as it is made, and `await` would hear of it a
    // microtask later: by then workerd has said that nothing handled it, for a
    // Worker whose date does not turn on
    // `unhandled_rejection_after_microtask_checkpoint`.
    return stub.applyAttestation(write).then(() => { throw new Error("a stub of an object that was reset answered"); });
  }

  const linesOf = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls
    .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    .filter((line) => line["target"] === "trust_store" && line["op"] === "attest");

  it("makes a call that fails with its store's object again, through a stub of its own", async () => {
    const peerFingerprint = peer();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { callEnv, got } = failing(1, reset);
    await attest(callEnv, baseWrite({ peerFingerprint }));

    expect(got()).toBe(2);
    expect(linesOf(warn)).toEqual([{
      target: "trust_store", op: "attest", outcome: "asked_again",
      peer_fp: peerFingerprint, content_hash: HASH_A, err: { type: "Error", message: "reset by the test" },
    }]);
    expect((await cluster().listAttestationsForPeer(peerFingerprint)).map((row) => row.content_hash)).toEqual([HASH_A]);
    expect(await cluster().listPendingForPeer(peerFingerprint)).toEqual([]);
  });

  it("writes one row where the first call's landed and its answer was lost", async () => {
    const peerFingerprint = peer();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { callEnv, got } = failing(1, async (stub, write) => {
      await stub.applyAttestation(write);
      throw new Error("the answer was lost");
    });
    await attest(callEnv, baseWrite({ peerFingerprint }));

    expect(got()).toBe(2);
    expect((await cluster().listAttestationsForPeer(peerFingerprint)).map((row) => [row.seq, row.content_hash]))
      .toEqual([[1, HASH_A]]);
    expect(await cluster().listPendingForPeer(peerFingerprint)).toEqual([]);
  });

  it("throws the second call's reason, and asks no third time", async () => {
    const peerFingerprint = peer();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const { callEnv, got } = failing(3, () => { calls += 1; return Promise.reject(new Error(`no answer to call ${calls}`)); });
    await expect(attest(callEnv, baseWrite({ peerFingerprint }))).rejects.toThrow(new Error("no answer to call 2"));
    expect([got(), calls]).toEqual([2, 2]);
  });
});

// ── pending_attestations: a write that waits, and the alarm that lands it ──

describe("TrustStore's alarm lands what applyAttestation left waiting", () => {
  it("a write the chain refused lands when the alarm runs, as the row it would have made", async () => {
    const stub = freshStub();
    const request = asDigest("1".repeat(64));
    const failedAt = Date.now();

    // 1. The state writes happened, and the chain took neither's attestation.
    await leavePending(stub, baseWrite({ requestHash: request, beadId: "bead-1", nowMs: failedAt }));
    await leavePending(stub, baseWrite({ contentHash: HASH_B, nowMs: failedAt + 1 }));
    // A write handed over again while it waits is no second row.
    await leavePending(stub, baseWrite({ nowMs: failedAt + 2 }));

    // 2. PENDING: the peer's listing shows the rows, and its chain has none.
    expect((await stub.listPendingForPeer(PEER)).map((row) => [row.content_hash, row.attempts, row.next_retry_at])).toEqual([
      [HASH_A, 0, failedAt + RETRY_BACKOFF_MS[0]!],
      [HASH_B, 0, failedAt + 1 + RETRY_BACKOFF_MS[0]!],
    ]);
    expect(await stub.listAttestationsForPeer(PEER)).toEqual([]);

    // 3. The alarm runs once the retries are due.
    expect(await runAlarmAfter(stub, RETRY_BACKOFF_MS[0]! + 1_000)).toBe(true);

    // 4. COMPLETE: no pending row, and each write's row in the chain, with
    //    its request, its bead, its certificate and its signature.
    expect(await stub.listPendingForPeer(PEER)).toEqual([]);
    const rows = await stub.listAttestationsForPeer(PEER);
    expect(rows.map((row) => [row.seq, row.content_hash, row.prev_self_ref, row.request_hash, row.bead_id, row.scope])).toEqual([
      [1, HASH_A, null, request, "bead-1", SCOPE],
      [2, HASH_B, HASH_A, null, null, SCOPE],
    ]);
    expect(rows.map((row) => Array.from(new Uint8Array(row.sig)))).toEqual([Array.from(SIG), Array.from(SIG)]);
    expect(rows.map((row) => Array.from(new Uint8Array(row.cert)))).toEqual([Array.from(CERT), Array.from(CERT)]);
  });
});

// ── verifyLeaseAndAdvanceChain RPC (cloister-ee51b8) ─────────────────────
//
// The lease counter's one writer, and the replay ledger's: the lease
// middleware calls it on every authenticated request. Three load-bearing
// properties:
//
//   1. PARITY — the chain is the Interlace spec's, held to the test
//      vectors at `interlace-spec/0.1.0/test-vectors/lease-counter.json`.
//      The chain is a cryptographic contract; ANY drift breaks the spec.
//   2. ATOMICITY — replay rejection rolls back the counter UPSERT inside
//      one transactionSync; nonce never gets consumed without the chain
//      advancing in lockstep.
//   3. CONCURRENCY — same-peer concurrent calls don't fork the chain
//      (blockConcurrencyWhile holds the input gate across the digest
//      await; threat-model §7.3).

describe("TrustStore.verifyLeaseAndAdvanceChain (RPC, cloister-ee51b8)", () => {
  const PEER_FP = "sha256:test-peer-ee51b8";
  const CERT_FP = "sha256:test-cert-ee51b8";
  /** An ephemeral public key as the lease step is given it: 32 bytes, in base64url. */
  const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

  it("genesis call: returns seq=1 + computed chain hash, NOT replayed", async () => {
    const stub = freshStub();
    const r = await stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER_FP, certFp: CERT_FP, ephemeralPubkey: KEY, nonce: "nonce-1", signedTs: 1_000, nowMs: 1_000,
    });
    expect(r.replayed).toBe(false);
    if (!r.replayed) {
      expect(r.seq).toBe(1);
      expect(r.last_chain_hash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("second call: monotonic seq advance + chain extension", async () => {
    const stub = freshStub();
    await stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER_FP, certFp: CERT_FP, ephemeralPubkey: KEY, nonce: "nonce-1", signedTs: 1_000, nowMs: 1_000,
    });
    const r2 = await stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER_FP, certFp: CERT_FP, ephemeralPubkey: KEY, nonce: "nonce-2", signedTs: 2_000, nowMs: 2_000,
    });
    expect(r2.replayed).toBe(false);
    if (!r2.replayed) {
      expect(r2.seq).toBe(2);
    }
  });

  it("a nonce its key has signed with before returns replayed:true; chain does NOT advance", async () => {
    const stub = freshStub();
    const r1 = await stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER_FP, certFp: CERT_FP, ephemeralPubkey: KEY, nonce: "nonce-dup", signedTs: 1_000, nowMs: 1_000,
    });
    expect(r1.replayed).toBe(false);
    if (r1.replayed) throw new Error("first call should not be replayed");

    // Snapshot chain head BEFORE the duplicate attempt.
    const beforeReplay = await stub.getLeaseCounter(PEER_FP);
    expect(beforeReplay?.seq).toBe(1);
    const headHashBefore = beforeReplay?.last_chain_hash;

    // Replay the same request. MUST be rejected and MUST NOT advance the
    // counter.
    const r2 = await stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER_FP, certFp: CERT_FP, ephemeralPubkey: KEY, nonce: "nonce-dup", signedTs: 2_000, nowMs: 2_000,
    });
    expect(r2.replayed).toBe(true);

    // Chain head unchanged — the atomicity contract: replay rejection
    // rolls back the counter UPSERT inside one transactionSync.
    const afterReplay = await stub.getLeaseCounter(PEER_FP);
    expect(afterReplay?.seq).toBe(1);
    expect(afterReplay?.last_chain_hash).toBe(headHashBefore);
  });

  it("a request is known by its key and its nonce: another certificate for the key is a replay, and another key is not", async () => {
    // ADR-0007, amended 2026-12-26.
    const stub = freshStub();
    const step = (certFp: string, ephemeralPubkey: string) => stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER_FP, certFp, ephemeralPubkey, nonce: "nonce-1", signedTs: 1_000, nowMs: 1_000,
    });
    expect(await step(CERT_FP, KEY)).toMatchObject({ replayed: false, seq: 1 });
    expect(await step("sha256:a-renewed-certificate", KEY)).toEqual({ replayed: true });
    expect((await stub.getLeaseCounter(PEER_FP))?.seq).toBe(1);

    // The nonce is another key's too, which drew it for itself.
    expect(await step("sha256:another-certificate", "B".repeat(43))).toMatchObject({ replayed: false, seq: 2 });
  });

  it("folds the timestamp the caller signed; updated_at and the replay ledger take the gateway's clock", async () => {
    // ADR-0007, amendment 2026-12-22: a peer reconstructs the chain from
    // the X-Signet-Ts it signed, and the gateway reads the request later.
    const stub = freshStub();
    const signedTs = 1_000;
    const nowMs = 100_000;
    const r = await stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER_FP, certFp: CERT_FP, ephemeralPubkey: KEY, nonce: "nonce-clock", signedTs, nowMs,
    });
    if (r.replayed) throw new Error("first call should not be replayed");
    expect(r.last_chain_hash).toBe(await nextChainHash(ZERO_HASH, CERT_FP, "nonce-clock", signedTs));
    expect((await stub.getLeaseCounter(PEER_FP))?.updated_at).toBe(nowMs);

    // The ledger records the nonce at the gateway's clock: pruning every
    // nonce recorded before a time between the two keeps it, so the same
    // envelope is still refused.
    expect(await stub.pruneSeenNonces((signedTs + nowMs) / 2)).toBe(0);
    const replay = await stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER_FP, certFp: CERT_FP, ephemeralPubkey: KEY, nonce: "nonce-clock", signedTs, nowMs: nowMs + 1,
    });
    expect(replay.replayed).toBe(true);
  });

  it("concurrent calls for one peer advance one chain: seq 1..N, each step folding the one before", async () => {
    // A fork is two calls that read the same row: both write seq prev+1,
    // one over the other, and the chain loses a step. The writer reads,
    // digests and writes inside blockConcurrencyWhile, so no other call is
    // delivered between its read and its write (cloister-c66fea,
    // threat-model §7.3). The calls go at once, and the test reads the
    // chain they leave.
    const stub = freshStub();
    const N = 16;
    const calls = Array.from({ length: N }, (_, i) => ({ nonce: `concurrent-${i}`, signedTs: 1_000 + i }));
    const results = await Promise.all(calls.map(async (call) => ({
      call,
      result: await stub.verifyLeaseAndAdvanceChain({
        peerFp: PEER_FP, certFp: CERT_FP, ephemeralPubkey: KEY, ...call, nowMs: 5_000,
      }),
    })));

    const steps = results
      .map(({ call, result }) => {
        if (result.replayed) throw new Error(`${call.nonce} was refused as a replay`);
        return { ...call, seq: result.seq, hash: result.last_chain_hash };
      })
      .sort((a, b) => a.seq - b.seq);
    expect(steps.map((step) => step.seq)).toEqual(Array.from({ length: N }, (_, i) => i + 1));

    let head = ZERO_HASH;
    for (const step of steps) {
      expect(step.hash).toBe(await nextChainHash(head, CERT_FP, step.nonce, step.signedTs));
      head = step.hash;
    }
    const row = await stub.getLeaseCounter(PEER_FP);
    expect(row?.seq).toBe(N);
    expect(row?.last_chain_hash).toBe(head);
  });

  it("PARITY: spec vector chain hashes — Interlace 0.1.0 lease-counter.json", async () => {
    // This is the load-bearing spec contract. The Interlace 0.1.0 spec's
    // vectors, read from `interlace-spec/0.1.0/test-vectors/lease-counter.json`,
    // pin the chain-hash transcript. If the chain drifts from them, we've
    // broken the spec — stop, investigate, do NOT rationalize.
    //
    // Spec formula: sha256_hex(UTF8(prev_hash || cert_fp || nonce_b64 || ts_ms_decimal)).
    const { vectors } = leaseCounterVectors;
    expect(vectors.length).toBeGreaterThan(0);

    // Drive the writer through the spec inputs, from genesis. The chain
    // head after each step must match the spec's `expected_last_chain_hash`.
    // Each vector's ts_ms is the time its request was signed; the gateway
    // reads each request 5 s later, which the chain does not fold.
    const stub = freshStub();
    const SPEC_PEER_FP = "sha256:spec-vector-peer";
    let head = ZERO_HASH;
    for (const v of vectors) {
      // Each vector continues the chain the one before it left.
      expect(v.inputs.prev_chain_hash).toBe(head);
      const r = await stub.verifyLeaseAndAdvanceChain({
        peerFp: SPEC_PEER_FP, certFp: v.inputs.cert_fp, ephemeralPubkey: KEY, nonce: v.inputs.nonce_b64,
        signedTs: v.inputs.ts_ms, nowMs: v.inputs.ts_ms + 5_000,
      });
      expect(r.replayed).toBe(false);
      if (!r.replayed) {
        expect(r.seq).toBe(v.seq);
        // The byte-level spec contract. If this fails, the chain
        // formula or its inputs have drifted from interlace-spec/0.1.0
        // — do NOT change the expected; figure out what drifted.
        expect(r.last_chain_hash).toBe(v.expected_last_chain_hash);
        head = r.last_chain_hash;
      }
    }
  });
});

// ── peerHasChain RPC (cloister-1c42ae §9.4 timing-oracle fix) ────────────

describe("TrustStore.peerHasChain (RPC)", () => {
  it("returns false for a peer with no attestations and no pending rows", async () => {
    const stub = freshStub();
    expect(await stub.peerHasChain("sha256:never-seen-peer")).toBe(false);
  });

  it("returns true once a peer has even one attestation row", async () => {
    const stub = freshStub();
    expect(await stub.peerHasChain(PEER)).toBe(false);
    await stub.applyAttestation(baseWrite());
    expect(await stub.peerHasChain(PEER)).toBe(true);
  });

  it("returns true once a peer has only a pending row (no attestations)", async () => {
    const stub = freshStub();
    expect(await stub.peerHasChain(PEER)).toBe(false);
    await holdPending(stub, baseWrite({ nowMs: 1_700_000_000_000 }));
    expect(await stub.peerHasChain(PEER)).toBe(true);
  });

  it("returns the same boolean shape regardless of chain length (constant-cost contract)", async () => {
    // The §9.4 timing claim depends on the SQL `SELECT 1 ... LIMIT 1`
    // returning the same shape (1 row of 1 column, or 0 rows) for
    // every peer regardless of how many rows they have. This test
    // pins the result-shape contract; the actual timing parity is
    // tested in the bench (test/perf/disclosure-endpoint.test.ts).
    const stub = freshStub();
    // Build a peer with multiple rows
    for (let i = 0; i < 5; i++) {
      await stub.applyAttestation(baseWrite({ contentHash: `${"c".repeat(63)}${i}` }));
    }
    expect((await stub.listAttestationsForPeer(PEER)).length).toBe(5);
    const r1 = await stub.peerHasChain(PEER);
    const r2 = await stub.peerHasChain("sha256:nonexistent");
    expect(typeof r1).toBe("boolean");
    expect(typeof r2).toBe("boolean");
    expect(r1).toBe(true);
    expect(r2).toBe(false);
  });

  it("scopes by peer fingerprint exactly (no prefix bleed)", async () => {
    const stub = freshStub();
    await stub.applyAttestation(baseWrite());
    expect(await stub.peerHasChain(PEER)).toBe(true);
    expect(await stub.peerHasChain(PEER + "-suffix")).toBe(false);
    expect(await stub.peerHasChain("prefix-" + PEER)).toBe(false);
  });

  // The disclosure page carries a peer's lease counter (ADR-0007, amended
  // 2026-12-24), so a peer whose only row is its counter has a page.
  it("returns true once a peer has only a lease counter row (no attestation, no pending row)", async () => {
    const stub = freshStub();
    expect(await stub.peerHasChain(PEER)).toBe(false);
    await stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER, certFp: "f".repeat(64), ephemeralPubkey: "A".repeat(43), nonce: "AAAAAAAAAAAAAAAAAAAAAA",
      signedTs: 1_700_000_000_000, nowMs: 1_700_000_000_000,
    });
    expect(await stub.peerHasChain(PEER)).toBe(true);
    expect(await stub.peerHasChain(PEER + "-suffix")).toBe(false);
  });

  it("is true for a peer with a row of any of the three kinds, and false with none: every combination", async () => {
    for (const [attested, pending, counted] of [
      [false, false, false], [true, false, false], [false, true, false], [false, false, true],
      [true, true, false], [true, false, true], [false, true, true], [true, true, true],
    ] as const) {
      const stub = freshStub();
      if (attested) await stub.applyAttestation(baseWrite());
      if (pending) await holdPending(stub, baseWrite({ contentHash: HASH_B }));
      if (counted) {
        await stub.verifyLeaseAndAdvanceChain({
          peerFp: PEER, certFp: "f".repeat(64), ephemeralPubkey: "A".repeat(43), nonce: "AAAAAAAAAAAAAAAAAAAAAA",
          signedTs: 1_700_000_000_000, nowMs: 1_700_000_000_000,
        });
      }
      expect(await stub.peerHasChain(PEER), JSON.stringify({ attested, pending, counted }))
        .toBe(attested || pending || counted);
    }
  });
});

// The Durable Object has no HTTP surface (threat model §7.1, §11 row T.2):
// its state is reached through the methods of the binding the gateway holds,
// so a request that reaches it over HTTP, whatever its method, changes
// nothing.
describe("TrustStore.fetch", () => {
  it("answers 405 to every method: its state is reached through the binding's methods alone", async () => {
    const stub = freshStub();
    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const bodiless = method === "GET" || method === "HEAD";
      const res = await stub.fetch("https://trust-store/peer_lease_counters", {
        method,
        body: bodiless ? undefined : "{}",
      });
      expect(res.status, method).toBe(405);
      await res.arrayBuffer();
    }
  });
});
