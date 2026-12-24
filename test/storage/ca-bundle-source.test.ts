/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, expect, it } from "vitest";
import { certificateAuthorityKey, resolveCABundle } from "../../src/storage/ca-bundle-source.ts";
import { CaUnavailableError, type BundleLedger } from "../../src/storage/ca-bundle-cache.ts";
import type { Env } from "../../src/types.ts";
import { base64Encode } from "../../src/wire/base64.ts";

// resolveCABundle is the fail-closed seam for the lease gate's trust anchor
// (cloister-d2db6d, ADR-0053). Its no-anchor guard had NO direct test: a
// mutation probe that deleted the `throw` and instead called getCABundle with
// an EMPTY rootPubkey — which makes ca-bundle-cache SKIP signature verification
// entirely — survived the full 1396-test suite. The behaviour was correct and
// asserted only by a comment. These tests pin it.

/** Minimal Env; the throwing paths never reach a binding. */
function envWith(over: Partial<Record<string, unknown>> = {}): Env {
  return over as unknown as Env;
}

/**
 * The ledger these paths pass, which none reads: a dev bundle is the gateway's
 * own, and a refusal for want of an anchor comes before any bundle is fetched.
 */
const UNREAD: BundleLedger = {
  admit: () => {
    throw new Error("a path that fetches no bundle reads no ledger");
  },
};

/** A dev master: an Ed25519 public key's 32 bytes, public, and the base64 a run writes of them. */
const MASTER = Uint8Array.from({ length: 32 }, (_, i) => 0x20 + i);
const MASTER_B64 = base64Encode(MASTER);

describe("resolveCABundle — fail-closed trust anchor", () => {
  it("throws CaUnavailableError when there is NO anchor at all", async () => {
    // Neither the dev CA seam nor a pinned root pubkey. Falling through here
    // would reach getCABundle with an empty rootPubkey, i.e. an UNVERIFIED
    // bundle — the exact regression this guard exists to prevent.
    await expect(resolveCABundle(envWith({}), Date.now(), UNREAD)).rejects.toThrow(CaUnavailableError);
  });

  it("throws when the root pubkey is null, which workerd binds when the gateway's host declares it and its process lacks the variable (ADR-0090 §5)", async () => {
    await expect(
      resolveCABundle(envWith({ INTERLACE_ROOT_PUBKEY: null }), Date.now(), UNREAD),
    ).rejects.toThrow(CaUnavailableError);
  });

  it("throws when CLOISTER_MODE=dev but no DEV_CA_MASTER and no root pubkey", async () => {
    // Dev mode alone must not conjure a trust anchor — ADR-0053 rule 3 only
    // turns the GATE off; it never fabricates a CA bundle.
    await expect(
      resolveCABundle(envWith({ CLOISTER_MODE: "dev" }), Date.now(), UNREAD),
    ).rejects.toThrow(CaUnavailableError);
  });

  it("names the two ways to supply an anchor, so the failure is actionable", async () => {
    await expect(resolveCABundle(envWith({}), Date.now(), UNREAD)).rejects.toThrow(/INTERLACE_ROOT_PUBKEY/);
    await expect(resolveCABundle(envWith({}), Date.now(), UNREAD)).rejects.toThrow(/DEV_CA_MASTER/);
  });

  it("returns the static dev bundle when CLOISTER_MODE=dev + DEV_CA_MASTER are both set", async () => {
    // The positive case: a real anchor exists, so it must NOT throw. This is
    // what stops the guard from being trivially satisfiable by always throwing.
    const bundle = await resolveCABundle(
      envWith({ CLOISTER_MODE: "dev", DEV_CA_MASTER: MASTER_B64, DEV_CA_EPOCH: "7" }),
      Date.now(),
      UNREAD,
    );
    expect(bundle.epoch).toBe(7);
    expect(bundle.keys[bundle.keyId]).toBe(MASTER_B64);
  });
});

describe("resolveCABundle — the dev bundle's master", () => {
  it("is DEV_CA_MASTER read as the lease check reads a bundle's key, as base64, and carried in base64", async () => {
    // atob's forgiving reading takes the text with no padding, and with ASCII
    // whitespace inside it; the bundle carries the bytes it reads.
    for (const written of [MASTER_B64, MASTER_B64.replace(/=+$/, () => ""), ` ${MASTER_B64.slice(0, 20)}\n${MASTER_B64.slice(20)} `]) {
      const bundle = await resolveCABundle(envWith({ CLOISTER_MODE: "dev", DEV_CA_MASTER: written }), Date.now(), UNREAD);
      expect(bundle.keys[bundle.keyId], JSON.stringify(written)).toBe(MASTER_B64);
    }
  });

  it("refuses a DEV_CA_MASTER that is no Ed25519 public key, naming the setting and not its value", async () => {
    const cases: Array<[string, string]> = [
      ["not base64!", "DEV_CA_MASTER is set but is not base64 (RFC 4648 §4)"],
      [base64Encode(MASTER.subarray(0, 31)), "DEV_CA_MASTER is set but is 31 bytes, and an Ed25519 public key is 32"],
      [base64Encode(Uint8Array.from([...MASTER, 0])), "DEV_CA_MASTER is set but is 33 bytes, and an Ed25519 public key is 32"],
      ["a".repeat(64), "DEV_CA_MASTER is set but is 48 bytes, and an Ed25519 public key is 32"],
    ];
    for (const [written, message] of cases) {
      const refused: unknown = await resolveCABundle(envWith({ CLOISTER_MODE: "dev", DEV_CA_MASTER: written }), Date.now(), UNREAD).then(
        () => null,
        (error: unknown) => error,
      );
      expect(refused, written).toBeInstanceOf(CaUnavailableError);
      expect((refused as Error).message, written).toBe(message);
    }
  });

  it("is not read outside dev mode, where the bundle is notme's", async () => {
    await expect(
      resolveCABundle(envWith({ CLOISTER_MODE: "prod", DEV_CA_MASTER: "not base64!" }), Date.now(), UNREAD),
    ).rejects.toThrow("no CA trust anchor: set INTERLACE_ROOT_PUBKEY");
  });
});

describe("certificateAuthorityKey — the key the gate verifies a certificate chain under", () => {
  const ROOT = "cm9vdC1ub3QtYS1rZXk=";

  it("is the dev master in dev mode with DEV_CA_MASTER set, in base64 as the gate's bundle carries it, whatever the root", () => {
    const written = MASTER_B64.replace(/=+$/, () => "");
    expect(certificateAuthorityKey(envWith({ CLOISTER_MODE: "dev", DEV_CA_MASTER: written, INTERLACE_ROOT_PUBKEY: ROOT }))).toBe(MASTER_B64);
  });

  it("is the pinned root, as written, otherwise", () => {
    expect(certificateAuthorityKey(envWith({ INTERLACE_ROOT_PUBKEY: ROOT }))).toBe(ROOT);
    expect(certificateAuthorityKey(envWith({ CLOISTER_MODE: "dev", INTERLACE_ROOT_PUBKEY: ROOT }))).toBe(ROOT);
    expect(certificateAuthorityKey(envWith({ CLOISTER_MODE: "prod", DEV_CA_MASTER: MASTER_B64, INTERLACE_ROOT_PUBKEY: ROOT }))).toBe(ROOT);
  });

  it("is undefined when the gate has neither", () => {
    expect(certificateAuthorityKey(envWith({}))).toBeUndefined();
    expect(certificateAuthorityKey(envWith({ CLOISTER_MODE: "dev", DEV_CA_MASTER: "", INTERLACE_ROOT_PUBKEY: "" }))).toBeUndefined();
  });

  it("refuses a dev master the gate refuses, as the gate does", () => {
    expect(() => certificateAuthorityKey(envWith({ CLOISTER_MODE: "dev", DEV_CA_MASTER: "a".repeat(64) }))).toThrow(
      new CaUnavailableError("DEV_CA_MASTER is set but is 48 bytes, and an Ed25519 public key is 32"),
    );
  });
});

describe("resolveCABundle — the dev bundle's epoch", () => {
  const DEV = { CLOISTER_MODE: "dev", DEV_CA_MASTER: MASTER_B64 };

  it("reads DEV_CA_EPOCH as the decimal text of a whole number, and 1 when it is unset or empty", async () => {
    for (const epoch of [0, 7, Number.MAX_SAFE_INTEGER]) {
      const bundle = await resolveCABundle(envWith({ ...DEV, DEV_CA_EPOCH: String(epoch) }), Date.now(), UNREAD);
      expect(bundle.epoch).toBe(epoch);
    }
    expect((await resolveCABundle(envWith(DEV), Date.now(), UNREAD)).epoch).toBe(1);
    expect((await resolveCABundle(envWith({ ...DEV, DEV_CA_EPOCH: "" }), Date.now(), UNREAD)).epoch).toBe(1);
  });

  it("refuses a DEV_CA_EPOCH written any other way, naming the setting and not its value", async () => {
    // Number.parseInt read "7abc" as 7 and "-1" as -1, and a text with no
    // digits as epoch 1: each a bundle of an epoch the setting does not write.
    for (const text of ["07", "7abc", "-1", "7.0", "1e1", " 7", "+7", "abc", "9007199254740992"]) {
      const refused: unknown = await resolveCABundle(envWith({ ...DEV, DEV_CA_EPOCH: text }), Date.now(), UNREAD).then(
        () => null,
        (error: unknown) => error,
      );
      expect(refused, text).toBeInstanceOf(CaUnavailableError);
      const message = (refused as Error).message;
      expect(message, text).toContain("DEV_CA_EPOCH");
      expect(message.includes(text), text).toBe(false);
    }
  });
});
