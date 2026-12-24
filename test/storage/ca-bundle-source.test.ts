/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { afterEach, describe, expect, it } from "vitest";
import { certificateAuthorityKey, resolveCABundle } from "../../src/storage/ca-bundle-source.ts";
import { CaUnavailableError, _resetCache, type BundleLedger } from "../../src/storage/ca-bundle-cache.ts";
import type { Env } from "../../src/types.ts";
import { base64Encode, base64UrlEncode } from "../../src/wire/base64.ts";
import { makeRootKey, signedBundle } from "../helpers/ca-bundle.ts";

// resolveCABundle is the fail-closed seam for the lease gate's trust anchor
// (cloister-d2db6d, ADR-0053): with no anchor, or one whose setting writes no
// key, it refuses and says which setting, before notme is asked for a bundle.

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

/** A pinned root's 32 bytes, public, which base64 and base64url write differently. */
const ROOT = new Uint8Array(32).fill(0xFB);
const ROOT_B64 = base64Encode(ROOT);

/** The texts that write no Ed25519 public key, each with what is said of it. */
const NO_ROOT_KEY: ReadonlyArray<readonly [string, string]> = [
  ["not base64!", "INTERLACE_ROOT_PUBKEY is refused: the root public key is not base64 (RFC 4648 §4 or §5)"],
  [base64Encode(ROOT.subarray(0, 31)), "INTERLACE_ROOT_PUBKEY is refused: the root public key is 31 bytes, and an Ed25519 public key is 32"],
  ["a".repeat(64), "INTERLACE_ROOT_PUBKEY is refused: the root public key is 48 bytes, and an Ed25519 public key is 32"],
];

describe("resolveCABundle — fail-closed trust anchor", () => {
  it("throws CaUnavailableError when there is NO anchor at all", async () => {
    // Neither the dev CA seam nor a pinned root: no key to hold a bundle to.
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

describe("resolveCABundle — the pinned root", () => {
  afterEach(() => { _resetCache(); });

  it("takes the bundle of the root INTERLACE_ROOT_PUBKEY writes, in either alphabet", async () => {
    const root = await makeRootKey();
    const bundle = await signedBundle(root);
    const NOTME = { fetch: async () => Response.json(bundle) };
    const ledger: BundleLedger = { admit: async (_anchor, offered) => offered };
    for (const written of [root.publicKeyB64, base64UrlEncode(root.publicKey)]) {
      _resetCache();
      const resolved = await resolveCABundle(envWith({ INTERLACE_ROOT_PUBKEY: written, NOTME }), bundle.issuedAt * 1000, ledger);
      expect(resolved, written).toEqual(bundle);
    }
  });

  it("refuses one that writes no Ed25519 public key before notme is asked, naming the setting and not its value", async () => {
    let asked = 0;
    const NOTME = { fetch: async () => { asked++; return new Response("", { status: 503 }); } };
    for (const [written, message] of NO_ROOT_KEY) {
      const refused: unknown = await resolveCABundle(envWith({ INTERLACE_ROOT_PUBKEY: written, NOTME }), Date.now(), UNREAD).then(
        () => null,
        (error: unknown) => error,
      );
      expect(refused, written).toBeInstanceOf(CaUnavailableError);
      expect((refused as Error).message, written).toBe(message);
    }
    expect(asked).toBe(0);
  });
});

describe("certificateAuthorityKey — the key the gate verifies a certificate chain under", () => {
  it("is the dev master in dev mode with DEV_CA_MASTER set, in base64 as the gate's bundle carries it, whatever the root", () => {
    const written = MASTER_B64.replace(/=+$/, () => "");
    expect(certificateAuthorityKey(envWith({ CLOISTER_MODE: "dev", DEV_CA_MASTER: written, INTERLACE_ROOT_PUBKEY: ROOT_B64 }))).toBe(MASTER_B64);
  });

  it("is the pinned root otherwise, in base64 however the setting writes it (interlace-spec 0.1.0 §5.1)", () => {
    const texts = [ROOT_B64, ROOT_B64.replace(/=+$/, () => ""), base64UrlEncode(ROOT)];
    expect(new Set(texts).size).toBe(3);
    for (const written of texts) {
      expect(certificateAuthorityKey(envWith({ INTERLACE_ROOT_PUBKEY: written })), written).toBe(ROOT_B64);
    }
    expect(certificateAuthorityKey(envWith({ CLOISTER_MODE: "dev", INTERLACE_ROOT_PUBKEY: ROOT_B64 }))).toBe(ROOT_B64);
    expect(certificateAuthorityKey(envWith({ CLOISTER_MODE: "prod", DEV_CA_MASTER: MASTER_B64, INTERLACE_ROOT_PUBKEY: ROOT_B64 }))).toBe(ROOT_B64);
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

  it("refuses a pinned root the gate refuses, as the gate does", () => {
    for (const [written, message] of NO_ROOT_KEY) {
      expect(() => certificateAuthorityKey(envWith({ INTERLACE_ROOT_PUBKEY: written })), written).toThrow(new CaUnavailableError(message));
    }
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
