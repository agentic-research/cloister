/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import leaseCounterVectors from "../interlace-spec/0.1.0/test-vectors/lease-counter.json";
import type { ApplyAttestationArgs } from "../src/storage/peer-attestations.ts";
import { ZERO_HASH, nextChainHash } from "../src/storage/peer-lease-counters.ts";
import { asDigest } from "../src/storage/types.ts";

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

const baseApply = (over: Partial<ApplyAttestationArgs> = {}): ApplyAttestationArgs => ({
  peerFingerprint: PEER,
  contentHash:     HASH_A,
  contentType:     "bead/v1",
  scope:           SCOPE,
  cert:            CERT,
  sig:             SIG,
  requestHash:     null,
  prevSelfRef:     null,
  prevPeerRef:     null,
  nowMs:           1_000,
  ...over,
});

// ── applyAttestation RPC ─────────────────────────────────────────────────

describe("TrustStore.applyAttestation (RPC)", () => {
  it("appends a genesis row over RPC", async () => {
    const stub = freshStub();
    const r = await stub.applyAttestation(baseApply());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.seq).toBe(1);
      expect(r.row.content_hash).toBe(HASH_A);
    }
  });

  it("subsequent rows chain correctly across RPC calls", async () => {
    const stub = freshStub();
    await stub.applyAttestation(baseApply({ contentHash: HASH_A, prevSelfRef: null }));
    const r2 = await stub.applyAttestation(baseApply({ contentHash: HASH_B, prevSelfRef: HASH_A }));
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.seq).toBe(2);
      expect(r2.row.prev_self_ref).toBe(HASH_A);
    }
  });

  it("RPC surfaces integrity failure as a Result (not an exception)", async () => {
    const stub = freshStub();
    const ok = await stub.applyAttestation(baseApply({ contentHash: HASH_A, prevSelfRef: null }));
    expect(ok.ok).toBe(true);

    const bad = await stub.applyAttestation(baseApply({
      contentHash: HASH_B, prevSelfRef: "f".repeat(64),
    }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error).toBe("prev_self_ref_mismatch");
      expect(bad.expected).toBe(HASH_A);
      expect(bad.got).toBe("f".repeat(64));
      expect(bad.message).toMatch(/prev_self_ref mismatch/i);
    }
  });

  it("stale-prev-ref fork returns ok:false; DO stays alive (no fork landed)", async () => {
    const stub = freshStub();
    await stub.applyAttestation(baseApply({ contentHash: HASH_A, prevSelfRef: null }));
    await stub.applyAttestation(baseApply({ contentHash: HASH_B, prevSelfRef: HASH_A }));

    // Stale-prev fork attempt — Result-shape failure, no exception.
    const bad = await stub.applyAttestation(baseApply({
      contentHash: "f".repeat(64), prevSelfRef: HASH_A,
    }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe("prev_self_ref_mismatch");

    // The DO is still healthy: subsequent reads succeed, chain has
    // exactly 2 entries — no fork landed. This regression-tests the
    // Result-shape contract (cloister-175a3a): a failed write must NOT
    // poison the chain OR break the input gate.
    const list = await stub.listAttestationsForPeer(PEER);
    expect(list.length).toBe(2);
    expect(list.map(r => r.content_hash)).toEqual([HASH_A, HASH_B]);
  });
});

// ── disclosure-feed RPC ──────────────────────────────────────────────────

describe("TrustStore.listAttestationsForPeer (RPC)", () => {
  it("returns the chain in seq-ASC order", async () => {
    const stub = freshStub();
    await stub.applyAttestation(baseApply({ contentHash: HASH_A, prevSelfRef: null }));
    await stub.applyAttestation(baseApply({ contentHash: HASH_B, prevSelfRef: HASH_A }));
    const list = await stub.listAttestationsForPeer(PEER);
    expect(list.map(r => r.seq)).toEqual([1, 2]);
  });

  it("supports the fromSeq cursor", async () => {
    const stub = freshStub();
    await stub.applyAttestation(baseApply({ contentHash: HASH_A, prevSelfRef: null }));
    await stub.applyAttestation(baseApply({ contentHash: HASH_B, prevSelfRef: HASH_A }));
    const tail = await stub.listAttestationsForPeer(PEER, { fromSeq: 2 });
    expect(tail.length).toBe(1);
    expect(tail[0]!.seq).toBe(2);
  });
});

// ── pending_attestations RPC + retry round-trip ──────────────────────────

describe("TrustStore.enqueuePending + commit (RPC)", () => {
  it("enqueue → list returns the pending row", async () => {
    const stub = freshStub();
    const r = await stub.enqueuePendingAttestation({
      peerFp: PEER, contentHash: HASH_A, scope: SCOPE,
      cert: CERT, sig: SIG, requestHash: null, nowMs: 1_000,
    });
    expect(r.enqueued).toBe(true);
    const list = await stub.listPendingForPeer(PEER);
    expect(list.length).toBe(1);
    expect(list[0]!.content_hash).toBe(HASH_A);
  });

  it("commit removes the pending row", async () => {
    const stub = freshStub();
    await stub.enqueuePendingAttestation({
      peerFp: PEER, contentHash: HASH_A, scope: SCOPE,
      cert: CERT, sig: SIG, requestHash: null, nowMs: 1_000,
    });
    const c = await stub.commitPendingAttestation(PEER, HASH_A);
    expect(c.deleted).toBe(true);
    const list = await stub.listPendingForPeer(PEER);
    expect(list).toEqual([]);
  });

  it("recordFailedAttempt increments attempts + pushes next_retry_at", async () => {
    const stub = freshStub();
    await stub.enqueuePendingAttestation({
      peerFp: PEER, contentHash: HASH_A, scope: SCOPE,
      cert: CERT, sig: SIG, requestHash: null, nowMs: 1_000,
    });
    const r = await stub.recordPendingFailedAttempt(PEER, HASH_A, 60_000);
    expect(r.newAttempts).toBe(1);
    expect(r.nextRetryAt).not.toBeNull();
  });

  it("complete bdcbe7 lifecycle: failed write → enqueue → retry success → commit", async () => {
    const stub = freshStub();

    // 1. State write happens; attestation write fails (simulated by skipping
    //    the applyAttestation call). Caller enqueues to pending.
    await stub.enqueuePendingAttestation({
      peerFp: PEER, contentHash: HASH_A, scope: SCOPE,
      cert: CERT, sig: SIG, requestHash: null, nowMs: 1_000,
    });

    // 2. Disclosure endpoint shows PENDING state for this hash.
    const pending = await stub.listPendingForPeer(PEER);
    expect(pending.length).toBe(1);
    const found = await stub.findAttestationByContent(PEER, HASH_A);
    expect(found).toBeNull();

    // 3. Retry pump succeeds: append the attestation row, then commit
    //    pending.
    await stub.applyAttestation(baseApply({ contentHash: HASH_A, prevSelfRef: null }));
    await stub.commitPendingAttestation(PEER, HASH_A);

    // 4. State transitioned PENDING → COMPLETE: pending list empty,
    //    attestation row present.
    expect(await stub.listPendingForPeer(PEER)).toEqual([]);
    expect((await stub.findAttestationByContent(PEER, HASH_A))?.seq).toBe(1);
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

  it("genesis call: returns seq=1 + computed chain hash, NOT replayed", async () => {
    const stub = freshStub();
    const r = await stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER_FP, certFp: CERT_FP, nonce: "nonce-1", signedTs: 1_000, nowMs: 1_000,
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
      peerFp: PEER_FP, certFp: CERT_FP, nonce: "nonce-1", signedTs: 1_000, nowMs: 1_000,
    });
    const r2 = await stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER_FP, certFp: CERT_FP, nonce: "nonce-2", signedTs: 2_000, nowMs: 2_000,
    });
    expect(r2.replayed).toBe(false);
    if (!r2.replayed) {
      expect(r2.seq).toBe(2);
    }
  });

  it("duplicate (cert_fp, nonce) returns replayed:true; chain does NOT advance", async () => {
    const stub = freshStub();
    const r1 = await stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER_FP, certFp: CERT_FP, nonce: "nonce-dup", signedTs: 1_000, nowMs: 1_000,
    });
    expect(r1.replayed).toBe(false);
    if (r1.replayed) throw new Error("first call should not be replayed");

    // Snapshot chain head BEFORE the duplicate attempt.
    const beforeReplay = await stub.getLeaseCounter(PEER_FP);
    expect(beforeReplay?.seq).toBe(1);
    const headHashBefore = beforeReplay?.last_chain_hash;

    // Replay the same (cert_fp, nonce). MUST be rejected and MUST NOT
    // advance the counter.
    const r2 = await stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER_FP, certFp: CERT_FP, nonce: "nonce-dup", signedTs: 2_000, nowMs: 2_000,
    });
    expect(r2.replayed).toBe(true);

    // Chain head unchanged — the atomicity contract: replay rejection
    // rolls back the counter UPSERT inside one transactionSync.
    const afterReplay = await stub.getLeaseCounter(PEER_FP);
    expect(afterReplay?.seq).toBe(1);
    expect(afterReplay?.last_chain_hash).toBe(headHashBefore);
  });

  it("folds the timestamp the caller signed; updated_at and the replay ledger take the gateway's clock", async () => {
    // ADR-0007, amendment 2026-12-22: a peer reconstructs the chain from
    // the X-Signet-Ts it signed, and the gateway reads the request later.
    const stub = freshStub();
    const signedTs = 1_000;
    const nowMs = 100_000;
    const r = await stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER_FP, certFp: CERT_FP, nonce: "nonce-clock", signedTs, nowMs,
    });
    if (r.replayed) throw new Error("first call should not be replayed");
    expect(r.last_chain_hash).toBe(await nextChainHash(ZERO_HASH, CERT_FP, "nonce-clock", signedTs));
    expect((await stub.getLeaseCounter(PEER_FP))?.updated_at).toBe(nowMs);

    // The ledger records the nonce at the gateway's clock: pruning every
    // nonce recorded before a time between the two keeps it, so the same
    // envelope is still refused.
    expect(await stub.pruneSeenNonces((signedTs + nowMs) / 2)).toBe(0);
    const replay = await stub.verifyLeaseAndAdvanceChain({
      peerFp: PEER_FP, certFp: CERT_FP, nonce: "nonce-clock", signedTs, nowMs: nowMs + 1,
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
        peerFp: PEER_FP, certFp: CERT_FP, ...call, nowMs: 5_000,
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
        peerFp: SPEC_PEER_FP, certFp: v.inputs.cert_fp, nonce: v.inputs.nonce_b64,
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
    await stub.applyAttestation(baseApply());
    expect(await stub.peerHasChain(PEER)).toBe(true);
  });

  it("returns true once a peer has only a pending row (no attestations)", async () => {
    const stub = freshStub();
    expect(await stub.peerHasChain(PEER)).toBe(false);
    await stub.enqueuePendingAttestation({
      peerFp:      PEER,
      contentHash: HASH_A,
      scope:       "test",
      cert:        new Uint8Array([1]),
      sig:         new Uint8Array([2]),
      requestHash: null,
      nowMs:       1_700_000_000_000,
    });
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
      await stub.applyAttestation({
        ...baseApply(),
        contentHash:  `${"c".repeat(63)}${i}`,
      });
    }
    const r1 = await stub.peerHasChain(PEER);
    const r2 = await stub.peerHasChain("sha256:nonexistent");
    expect(typeof r1).toBe("boolean");
    expect(typeof r2).toBe("boolean");
    expect(r1).toBe(true);
    expect(r2).toBe(false);
  });

  it("scopes by peer fingerprint exactly (no prefix bleed)", async () => {
    const stub = freshStub();
    await stub.applyAttestation(baseApply());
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
      peerFp: PEER, certFp: "f".repeat(64), nonce: "AAAAAAAAAAAAAAAAAAAAAA",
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
      if (attested) await stub.applyAttestation(baseApply());
      if (pending) {
        await stub.enqueuePendingAttestation({
          peerFp: PEER, contentHash: HASH_B, scope: SCOPE,
          cert: CERT, sig: SIG, requestHash: null, nowMs: 1_000,
        });
      }
      if (counted) {
        await stub.verifyLeaseAndAdvanceChain({
          peerFp: PEER, certFp: "f".repeat(64), nonce: "AAAAAAAAAAAAAAAAAAAAAA",
          signedTs: 1_700_000_000_000, nowMs: 1_700_000_000_000,
        });
      }
      expect(await stub.peerHasChain(PEER), JSON.stringify({ attested, pending, counted }))
        .toBe(attested || pending || counted);
    }
  });
});

// ── drainPendingRetries: the row a retry writes ───────────────────────────

describe("TrustStore.drainPendingRetries (RPC)", () => {
  it("writes the row a pending attestation's write would have written: its request, its certificate and its signature", async () => {
    const stub = freshStub();
    const request = asDigest("1".repeat(64));
    await stub.enqueuePendingAttestation({
      peerFp: PEER, contentHash: HASH_A, scope: SCOPE,
      cert: CERT, sig: SIG, requestHash: request, nowMs: 1_000,
    });
    await stub.enqueuePendingAttestation({
      peerFp: PEER, contentHash: HASH_B, scope: SCOPE,
      cert: CERT, sig: SIG, requestHash: null, nowMs: 2_000,
    });

    const drained = await stub.drainPendingRetries({ nowMs: 3_600_000, contentType: "bead/v1" });

    expect([drained.claimed, drained.committed]).toEqual([2, 2]);
    const rows = await stub.listAttestationsForPeer(PEER);
    expect(rows.map((row) => [row.seq, row.content_hash, row.request_hash, row.scope])).toEqual([
      [1, HASH_A, request, SCOPE],
      [2, HASH_B, null, SCOPE],
    ]);
    expect(rows.map((row) => Array.from(new Uint8Array(row.sig)))).toEqual([Array.from(SIG), Array.from(SIG)]);
    expect(rows.map((row) => Array.from(new Uint8Array(row.cert)))).toEqual([Array.from(CERT), Array.from(CERT)]);
    expect(await stub.listPendingForPeer(PEER)).toEqual([]);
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
