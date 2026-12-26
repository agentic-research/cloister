/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  pruneSeenNoncesBefore,
  recordSeenNonce,
  type SeenRequest,
} from "../../src/storage/seen-nonces.ts";

// We need a workerd SqlStorage to test against. Borrow the TrustStore
// DO's storage handle — it already has the seen_nonces table schema
// applied at construction time, and runInDurableObject gives us direct
// SQL access without going through any RPC method.

let counter = 0;
function freshStub() {
  // Distinct DO name per test → fresh storage per test, no cross-test
  // bleed. seen_nonces ledger semantics depend on prior state, so
  // isolation is essential.
  const id = env.TRUST_STORE.idFromName(`seen-nonces-test-${counter++}-${Math.random()}`);
  return env.TRUST_STORE.get(id);
}

/** A request signed by `key` with `nonce`, that came with certificate `certFp`. */
const request = (key: string, nonce: string, tsMs: number, certFp = `certificate-of-${key}`): SeenRequest =>
  ({ ephemeralPubkey: key, nonce, certFp, tsMs });

describe("recordSeenNonce", () => {
  it("first observation returns fresh: true", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const r = recordSeenNonce(state.storage.sql, request("key-1", "n1", 1700000000000));
      expect(r.fresh).toBe(true);
    });
  });

  it("a nonce its key has signed with before returns fresh: false", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const a = recordSeenNonce(state.storage.sql, request("key-1", "n1", 1700000000000));
      const b = recordSeenNonce(state.storage.sql, request("key-1", "n1", 1700000000999));
      expect(a.fresh).toBe(true);
      expect(b.fresh).toBe(false);
    });
  });

  it("one key and one nonce are one request, whatever certificate it comes with", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const a = recordSeenNonce(state.storage.sql, request("key-1", "n1", 1, "its-certificate"));
      const b = recordSeenNonce(state.storage.sql, request("key-1", "n1", 2, "a-renewed-certificate"));
      expect([a.fresh, b.fresh]).toEqual([true, false]);
      // The ledger holds the request it admitted, as it admitted it.
      expect(state.storage.sql.exec("SELECT * FROM seen_nonces").toArray()).toEqual([
        { cert_fp: "its-certificate", nonce: "n1", ts_ms: 1, ephemeral_pubkey: "key-1" },
      ]);
    });
  });

  it("same nonce, different keys -> both fresh (the key is part of what a request is known by)", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const a = recordSeenNonce(state.storage.sql, request("key-1", "shared-nonce", 1));
      const b = recordSeenNonce(state.storage.sql, request("key-2", "shared-nonce", 2));
      expect(a.fresh).toBe(true);
      expect(b.fresh).toBe(true);
    });
  });

  it("same key, different nonce -> both fresh", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const a = recordSeenNonce(state.storage.sql, request("key-1", "n1", 1));
      const b = recordSeenNonce(state.storage.sql, request("key-1", "n2", 2));
      expect(a.fresh).toBe(true);
      expect(b.fresh).toBe(true);
    });
  });

  it("triple-replay: only the first is fresh", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      const a = recordSeenNonce(state.storage.sql, request("key-1", "n1", 1));
      const b = recordSeenNonce(state.storage.sql, request("key-1", "n1", 2));
      const c = recordSeenNonce(state.storage.sql, request("key-1", "n1", 3));
      expect([a.fresh, b.fresh, c.fresh]).toEqual([true, false, false]);
    });
  });
});

describe("pruneSeenNoncesBefore", () => {
  it("deletes entries with ts_ms < cutoff and leaves newer ones intact", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      recordSeenNonce(state.storage.sql, request("key-1", "old1",  100));
      recordSeenNonce(state.storage.sql, request("key-1", "old2",  200));
      recordSeenNonce(state.storage.sql, request("key-1", "fresh", 5000));

      const deleted = pruneSeenNoncesBefore(state.storage.sql, 1000);
      expect(deleted).toBe(2);

      // Old entries gone → re-inserting them is fresh again.
      const reInsertOld   = recordSeenNonce(state.storage.sql, request("key-1", "old1",  100));
      const replayFresh   = recordSeenNonce(state.storage.sql, request("key-1", "fresh", 5000));
      expect(reInsertOld.fresh).toBe(true);
      expect(replayFresh.fresh).toBe(false);  // still in the ledger
    });
  });

  it("returns 0 when no rows match the cutoff", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_, state) => {
      recordSeenNonce(state.storage.sql, request("key-1", "n1", 5000));
      const deleted = pruneSeenNoncesBefore(state.storage.sql, 1000);
      expect(deleted).toBe(0);
    });
  });
});
