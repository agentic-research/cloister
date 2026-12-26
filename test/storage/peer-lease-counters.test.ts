/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  ChainIntegrityError,
  ZERO_HASH,
  assertChainStep,
  nextChainHash,
  readLeaseCounter,
  writeLeaseCounterRow,
} from "../../src/storage/peer-lease-counters.ts";

// The peer-lease-counters helpers are pure functions over an injected SQL
// executor. The tests run them on the TrustStore DO's own SQLite, which
// holds the table's schema from construction (runInDurableObject gives
// direct SQL access), and drive the counter's one writer,
// `TrustStore.verifyLeaseAndAdvanceChain`, through the binding the
// gateway calls it by.

let counter = 0;
function freshStub() {
  // Distinct DO name per test → fresh storage per test, no cross-test
  // bleed: the chain depends on the row before it.
  const id = env.TRUST_STORE.idFromName(`peer-lease-counters-test-${counter++}-${Math.random()}`);
  return env.TRUST_STORE.get(id);
}

/**
 * One call the writer admits, signed at `signedTs` and read by the gateway
 * at `nowMs`; a replay refusal fails the test.
 */
async function advance(
  stub: ReturnType<typeof freshStub>,
  peerFp: string,
  certFp: string,
  nonce: string,
  signedTs: number,
  nowMs: number = signedTs,
): Promise<{ seq: number; last_chain_hash: string }> {
  const result = await stub.verifyLeaseAndAdvanceChain({ peerFp, certFp, ephemeralPubkey: `key-of-${certFp}`, nonce, signedTs, nowMs });
  if (result.replayed) throw new Error(`${nonce} was refused as a replay`);
  return result;
}

const PEER = "sha256:abc123";
const CERT_A = "cert_fp_alpha";
const CERT_B = "cert_fp_beta";

// ── Hash chain ───────────────────────────────────────────────────────────

describe("nextChainHash", () => {
  it("produces a 64-char hex digest", async () => {
    const h = await nextChainHash(ZERO_HASH, CERT_A, "nonce1", 1000);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is deterministic for the same inputs", async () => {
    const a = await nextChainHash(ZERO_HASH, CERT_A, "nonce1", 1000);
    const b = await nextChainHash(ZERO_HASH, CERT_A, "nonce1", 1000);
    expect(a).toBe(b);
  });

  it("changes when any input changes", async () => {
    const base = await nextChainHash(ZERO_HASH, CERT_A, "nonce1", 1000);
    const diffPrev  = await nextChainHash("a".repeat(64), CERT_A, "nonce1", 1000);
    const diffCert  = await nextChainHash(ZERO_HASH,      CERT_B, "nonce1", 1000);
    const diffNonce = await nextChainHash(ZERO_HASH,      CERT_A, "nonce2", 1000);
    const diffTs    = await nextChainHash(ZERO_HASH,      CERT_A, "nonce1", 1001);

    expect(diffPrev).not.toBe(base);
    expect(diffCert).not.toBe(base);
    expect(diffNonce).not.toBe(base);
    expect(diffTs).not.toBe(base);
  });
});

// ── Read path ────────────────────────────────────────────────────────────

describe("readLeaseCounter", () => {
  it("returns null for a peer with no counter row", async () => {
    await runInDurableObject(freshStub(), async (_, state) => {
      expect(readLeaseCounter(state.storage.sql, PEER)).toBeNull();
    });
  });

  it("returns the row when it exists", async () => {
    await runInDurableObject(freshStub(), async (_, state) => {
      writeLeaseCounterRow(state.storage.sql, PEER, CERT_A, 1000, 1, ZERO_HASH);
      const row = readLeaseCounter(state.storage.sql, PEER);
      expect(row).not.toBeNull();
      expect(row?.peer_fingerprint).toBe(PEER);
      expect(row?.seq).toBe(1);
    });
  });
});

// ── The writer + chain progression ───────────────────────────────────────

describe("TrustStore.verifyLeaseAndAdvanceChain — the counter's one writer", () => {
  it("creates a counter on first call (genesis from ZERO_HASH)", async () => {
    // Signed at 1000, read by the gateway at 1500: the chain folds the
    // first, the row's updated_at is the second (ADR-0007, amendment
    // 2026-12-22).
    const stub = freshStub();
    const result = await advance(stub, PEER, CERT_A, "n1", 1000, 1500);
    expect(result.seq).toBe(1);
    expect(result.last_chain_hash).toBe(await nextChainHash(ZERO_HASH, CERT_A, "n1", 1000));

    expect(await stub.getLeaseCounter(PEER)).toEqual({
      peer_fingerprint: PEER,
      seq: 1,
      last_chain_hash: result.last_chain_hash,
      last_cert_fp: CERT_A,
      updated_at: 1500,
    });
  });

  it("increments seq on each call", async () => {
    const stub = freshStub();
    const r1 = await advance(stub, PEER, CERT_A, "n1", 1000);
    const r2 = await advance(stub, PEER, CERT_A, "n2", 1100);
    const r3 = await advance(stub, PEER, CERT_A, "n3", 1200);
    expect(r1.seq).toBe(1);
    expect(r2.seq).toBe(2);
    expect(r3.seq).toBe(3);
  });

  it("chains: each hash folds in the previous one", async () => {
    const stub = freshStub();
    const r1 = await advance(stub, PEER, CERT_A, "n1", 1000);
    const r2 = await advance(stub, PEER, CERT_A, "n2", 1100);
    expect(r1.last_chain_hash).not.toBe(r2.last_chain_hash);

    // Re-derive r2's hash from r1 + the same inputs r2 used.
    const expectedR2 = await nextChainHash(r1.last_chain_hash, CERT_A, "n2", 1100);
    expect(r2.last_chain_hash).toBe(expectedR2);
  });

  it("stores last_cert_fp from the most-recent observation", async () => {
    const stub = freshStub();
    await advance(stub, PEER, CERT_A, "n1", 1000);
    await advance(stub, PEER, CERT_B, "n2", 1100);
    expect((await stub.getLeaseCounter(PEER))?.last_cert_fp).toBe(CERT_B);
  });

  it("stores updated_at from the most-recent observation", async () => {
    const stub = freshStub();
    await advance(stub, PEER, CERT_A, "n1", 1000, 1500);
    await advance(stub, PEER, CERT_A, "n2", 9999, 10_500);
    expect((await stub.getLeaseCounter(PEER))?.updated_at).toBe(10_500);
  });

  it("isolates counter per peer", async () => {
    const stub = freshStub();
    const PEER2 = "sha256:def456";
    await advance(stub, PEER,  CERT_A, "n1", 1000);
    await advance(stub, PEER,  CERT_A, "n2", 1100);
    // The same nonce under another peer's request is the same (cert, nonce)
    // pair, which the ledger refuses as a replay, so PEER2's is its own.
    await advance(stub, PEER2, CERT_A, "n3", 1000);

    expect((await stub.getLeaseCounter(PEER))?.seq).toBe(2);
    expect((await stub.getLeaseCounter(PEER2))?.seq).toBe(1);
  });
});

// ── Chain-integrity defense (cloister-c75da6 / threat-model §7.4-7.5) ────

describe("assertChainStep — defensive chain-integrity check", () => {
  const PREV_HASH = "abc123" + "0".repeat(58);  // 64 hex
  const CERT = "fp1";
  const NONCE = "n1";
  const TS = 1000;

  it("accepts a valid forward step (seq+1, hash matches)", async () => {
    const expectedNext = await nextChainHash(PREV_HASH, CERT, NONCE, TS);
    await expect(
      assertChainStep(5, PREV_HASH, 6, expectedNext, CERT, NONCE, TS),
    ).resolves.toBeUndefined();
  });

  it("rejects non-monotonic seq (skip)", async () => {
    const expectedNext = await nextChainHash(PREV_HASH, CERT, NONCE, TS);
    await expect(
      assertChainStep(5, PREV_HASH, 7, expectedNext, CERT, NONCE, TS),
    ).rejects.toThrow(ChainIntegrityError);
  });

  it("rejects non-monotonic seq (rewind)", async () => {
    const expectedNext = await nextChainHash(PREV_HASH, CERT, NONCE, TS);
    await expect(
      assertChainStep(5, PREV_HASH, 4, expectedNext, CERT, NONCE, TS),
    ).rejects.toThrow(/non-monotonic/);
  });

  it("rejects equal seq (no advance)", async () => {
    const expectedNext = await nextChainHash(PREV_HASH, CERT, NONCE, TS);
    await expect(
      assertChainStep(5, PREV_HASH, 5, expectedNext, CERT, NONCE, TS),
    ).rejects.toThrow(ChainIntegrityError);
  });

  it("rejects hash-chain skip (correct seq, wrong hash)", async () => {
    const wrongHash = "ff".repeat(32);
    await expect(
      assertChainStep(5, PREV_HASH, 6, wrongHash, CERT, NONCE, TS),
    ).rejects.toThrow(/chain-hash skip/);
  });

  it("rejects when any input changes the expected hash (cert_fp tampering)", async () => {
    const expectedNext = await nextChainHash(PREV_HASH, "different-cert", NONCE, TS);
    // assertChainStep was called with CERT=fp1 but the claimed next hash
    // was computed with cert_fp = "different-cert" — mismatch.
    await expect(
      assertChainStep(5, PREV_HASH, 6, expectedNext, CERT, NONCE, TS),
    ).rejects.toThrow(ChainIntegrityError);
  });

  it("genesis step (seq=0 -> seq=1, prev=ZERO_HASH) is valid", async () => {
    const expectedNext = await nextChainHash(ZERO_HASH, CERT, NONCE, TS);
    await expect(
      assertChainStep(0, ZERO_HASH, 1, expectedNext, CERT, NONCE, TS),
    ).resolves.toBeUndefined();
  });
});
