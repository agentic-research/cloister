/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, expect, it } from "vitest";
import { resolveCABundle } from "../../src/storage/ca-bundle-source.ts";
import { CaUnavailableError, type BundleLedger } from "../../src/storage/ca-bundle-cache.ts";
import type { Env } from "../../src/types.ts";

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
      envWith({ CLOISTER_MODE: "dev", DEV_CA_MASTER: "ZGV2LW1hc3Rlci1wdWJrZXktYjY0", DEV_CA_EPOCH: "7" }),
      Date.now(),
      UNREAD,
    );
    expect(bundle.epoch).toBe(7);
    expect(bundle.keys[bundle.keyId]).toBe("ZGV2LW1hc3Rlci1wdWJrZXktYjY0");
  });
});

describe("resolveCABundle — the dev bundle's epoch", () => {
  const DEV = { CLOISTER_MODE: "dev", DEV_CA_MASTER: "ZGV2LW1hc3Rlci1wdWJrZXktYjY0" };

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
