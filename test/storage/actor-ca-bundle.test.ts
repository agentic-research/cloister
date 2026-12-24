/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The epochs the gateway publishes its receipt keys at (RECEIPTS.md §2.3):
// each recorded once, with one key, before it signs (`recordEpochKey`;
// ADR-0007, amended 2026-12-24).
import { describe, expect, it } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import {
  type ActorCaBundleEntry,
  attachCompromiseNotice,
  getActorCaBundle,
  listActorCaBundleEpochs,
  recordEpochKey,
} from "../../src/storage/actor-ca-bundle.ts";
import { base64UrlEncode } from "../../src/wire/base64.ts";

/** A public key of the test's, 32 bytes of `fill`. */
const key = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);

/** The row `recordEpochKey` writes for `pubkey` at `epoch`, recorded at `at`. */
function recordedRow(epoch: number, pubkey: Uint8Array, at: number, retiredAt: number | null = null): ActorCaBundleEntry {
  return {
    epoch,
    signing_key_pubkey_b64u: base64UrlEncode(pubkey),
    cert_der_b64u: null,
    issued_at_ms: at,
    retired_at_ms: retiredAt,
    status: retiredAt === null ? "active" : "retired",
    compromise_notice_b64u: null,
    external_anchor_uri: null,
  };
}

/** Run `body` against the trust store's own SQL, in a store of the test's. */
async function withSql(name: string, body: (sql: SqlStorage) => void): Promise<void> {
  const stub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName(name));
  await runInDurableObject(stub, async (_, state) => body(state.storage.sql));
}

describe("recordEpochKey", () => {
  it("records the first key at its epoch, active from when it is recorded", async () => {
    await withSql("epoch-key-first", (sql) => {
      expect(recordEpochKey(sql, { epoch: 1, pubkey: key(1) }, 1000)).toEqual({ recorded: true });
      expect(listActorCaBundleEpochs(sql)).toEqual([recordedRow(1, key(1), 1000)]);
    });
  });

  it("records the same key at its epoch again, and writes nothing", async () => {
    await withSql("epoch-key-again", (sql) => {
      recordEpochKey(sql, { epoch: 1, pubkey: key(1) }, 1000);
      expect(recordEpochKey(sql, { epoch: 1, pubkey: key(1) }, 5000)).toEqual({ recorded: true });
      expect(listActorCaBundleEpochs(sql)).toEqual([recordedRow(1, key(1), 1000)]);
    });
  });

  it("refuses another key at a recorded epoch, and the epoch keeps its key", async () => {
    await withSql("epoch-key-another", (sql) => {
      recordEpochKey(sql, { epoch: 1, pubkey: key(1) }, 1000);
      expect(recordEpochKey(sql, { epoch: 1, pubkey: key(2) }, 2000))
        .toEqual({ recorded: false, refusal: "epoch 1 is recorded with another key" });
      expect(listActorCaBundleEpochs(sql)).toEqual([recordedRow(1, key(1), 1000)]);
    });
  });

  it("makes a newer epoch the active one when it is recorded, and retires the one before it then", async () => {
    await withSql("epoch-key-newer", (sql) => {
      recordEpochKey(sql, { epoch: 1, pubkey: key(1) }, 1000);
      expect(recordEpochKey(sql, { epoch: 3, pubkey: key(3) }, 2000)).toEqual({ recorded: true });
      expect(listActorCaBundleEpochs(sql)).toEqual([
        recordedRow(3, key(3), 2000),
        recordedRow(1, key(1), 1000, 2000),
      ]);
    });
  });

  it("records a retired epoch's key at it again, and writes nothing: a verifier accepts the epoch before the current one", async () => {
    await withSql("epoch-key-retired", (sql) => {
      recordEpochKey(sql, { epoch: 1, pubkey: key(1) }, 1000);
      recordEpochKey(sql, { epoch: 2, pubkey: key(2) }, 2000);
      expect(recordEpochKey(sql, { epoch: 1, pubkey: key(1) }, 3000)).toEqual({ recorded: true });
      expect(listActorCaBundleEpochs(sql)).toEqual([
        recordedRow(2, key(2), 2000),
        recordedRow(1, key(1), 1000, 2000),
      ]);
    });
  });

  it("refuses an epoch older than the newest recorded", async () => {
    await withSql("epoch-key-older", (sql) => {
      recordEpochKey(sql, { epoch: 5, pubkey: key(5) }, 1000);
      expect(recordEpochKey(sql, { epoch: 3, pubkey: key(3) }, 2000))
        .toEqual({ recorded: false, refusal: "epoch 3 is older than epoch 5, the newest recorded" });
      expect(listActorCaBundleEpochs(sql)).toEqual([recordedRow(5, key(5), 1000)]);
    });
  });

  it("refuses the key of an epoch a compromise notice is recorded for (RECEIPTS.md §2.7)", async () => {
    await withSql("epoch-key-compromised", (sql) => {
      recordEpochKey(sql, { epoch: 4, pubkey: key(4) }, 1000);
      expect(attachCompromiseNotice(sql, 4, "the-notice-b64u")).toBe(true);
      expect(recordEpochKey(sql, { epoch: 4, pubkey: key(4) }, 2000)).toEqual({
        recorded: false,
        refusal: "epoch 4's key is compromised: a compromise notice is recorded for it",
      });
      expect(listActorCaBundleEpochs(sql)).toEqual([
        { ...recordedRow(4, key(4), 1000), compromise_notice_b64u: "the-notice-b64u" },
      ]);
    });
  });
});

describe("actor_ca_bundle reads", () => {
  it("listActorCaBundleEpochs returns the newest epoch first", async () => {
    await withSql("ca-bundle-list", (sql) => {
      for (const epoch of [3, 5, 7]) recordEpochKey(sql, { epoch, pubkey: key(epoch) }, 1000 * epoch);
      expect(listActorCaBundleEpochs(sql).map((entry) => entry.epoch)).toEqual([7, 5, 3]);
    });
  });

  it("getActorCaBundle returns an epoch's row, and null for an epoch not recorded", async () => {
    await withSql("ca-bundle-get", (sql) => {
      recordEpochKey(sql, { epoch: 4, pubkey: key(4) }, 1000);
      expect(getActorCaBundle(sql, 4)).toEqual(recordedRow(4, key(4), 1000));
      expect(getActorCaBundle(sql, 42)).toBeNull();
    });
  });

  it("attachCompromiseNotice returns false for an epoch not recorded", async () => {
    await withSql("ca-bundle-notice-unknown", (sql) => {
      expect(attachCompromiseNotice(sql, 99, "notice-bytes")).toBe(false);
      expect(listActorCaBundleEpochs(sql)).toEqual([]);
    });
  });
});

describe("TrustStore.recordReceiptKey", () => {
  it("records a key at its epoch in the trust store's table", async () => {
    const stub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("receipt-key-record"));
    await runInDurableObject(stub, async (store, state) => {
      expect(store.recordReceiptKey(2, key(2))).toEqual({ recorded: true });
      expect(store.recordReceiptKey(2, key(3))).toEqual({ recorded: false, refusal: "epoch 2 is recorded with another key" });
      expect(getActorCaBundle(state.storage.sql, 2)?.signing_key_pubkey_b64u).toBe(base64UrlEncode(key(2)));
    });
  });

  it.each([
    ["a negative epoch", -1, key(1), "a receipt key's epoch is an unsigned integer"],
    ["a fractional epoch", 1.5, key(1), "a receipt key's epoch is an unsigned integer"],
    ["an epoch past the safe integers", 2 ** 53, key(1), "a receipt key's epoch is an unsigned integer"],
    ["a key of 31 bytes", 1, new Uint8Array(31), "a receipt key is a raw Ed25519 public key, 32 bytes"],
    ["a key of 33 bytes", 1, new Uint8Array(33), "a receipt key is a raw Ed25519 public key, 32 bytes"],
  ])("refuses %s as the caller's error, and records nothing", async (_, epoch, pubkey, message) => {
    const stub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("receipt-key-malformed"));
    await runInDurableObject(stub, async (store, state) => {
      expect(() => store.recordReceiptKey(epoch, pubkey)).toThrow(new TypeError(message));
      expect(listActorCaBundleEpochs(state.storage.sql)).toEqual([]);
    });
  });
});
