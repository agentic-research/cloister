/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bundleCanonical, rootAnchor } from "../../src/storage/bundle-canonical.ts";
import {
  BUNDLE_MAX_AGE_MS,
  BUNDLE_REFRESH_MS,
  CaUnavailableError,
  type BundleLedger,
  type CABundle,
  type GetBundleOptions,
  _resetCache,
  getCABundle,
  isCertEpochCurrent,
} from "../../src/storage/ca-bundle-cache.ts";
import { caBundleLedger } from "../../src/trust-store.ts";
import { MAX_CLOCK_SKEW_MS } from "../../src/wire/lease-envelope.ts";

// ── Fixtures ──────────────────────────────────────────────────────────────

const BASE: Omit<CABundle, "signature"> = {
  epoch:     7,
  seqno:     42,
  keys:      { kid_a: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
  keyId:     "kid_a",
  issuedAt:  1_700_000_000,
};

// The clock, in milliseconds, when BASE was issued: a cache test runs the
// cache at times measured from it, since a bundle is current only near the
// time it was issued (`bundleAgeProblem`).
const T0 = BASE.issuedAt * 1000;

/** A bundle as the epoch checks read it; its signature is never verified. */
function makeBundle(overrides: Partial<CABundle> = {}): CABundle {
  return { ...BASE, signature: "sig-base64-placeholder", ...overrides };
}

async function makeRootKeyPair(): Promise<{ privateKey: CryptoKey; publicKeyB64: string }> {
  const kp = (await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const raw = (await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer;
  let bin = "";
  const bytes = new Uint8Array(raw);
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return { privateKey: kp.privateKey, publicKeyB64: btoa(bin) };
}

async function signedBundle(
  base: Omit<CABundle, "signature">,
  key: CryptoKey,
): Promise<CABundle> {
  const sig = new Uint8Array(
    (await crypto.subtle.sign("Ed25519", key, bundleCanonical({ ...base, signature: "" }) as BufferSource)) as ArrayBuffer,
  );
  let bin = "";
  for (let i = 0; i < sig.length; i++) bin += String.fromCharCode(sig[i]!);
  return { ...base, signature: btoa(bin) };
}

// The cache tests verify every bundle as production does: each is signed by
// one root, and each call pins its key.
let root: { privateKey: CryptoKey; publicKeyB64: string };
beforeEach(async () => { root = await makeRootKeyPair(); });

/** A bundle the root signed, with `overrides` written before it signed. */
function rootSigned(overrides: Partial<Omit<CABundle, "signature">> = {}): Promise<CABundle> {
  return signedBundle({ ...BASE, ...overrides }, root.privateKey);
}

/**
 * The options that pin `rootPubkey`, with the ledger the gateway keeps: the
 * cluster's TrustStore. Each test's root is its own, so what one test's root
 * has accepted is nothing to another's.
 */
function verifiedBy(rootPubkey: string, ledger: BundleLedger = caBundleLedger(env)): GetBundleOptions {
  return { rootPubkey, ledger };
}

/** The options a cache test passes: the root's key, and a refresh window when it names one. */
function pinned(refreshMs?: number): GetBundleOptions {
  return refreshMs === undefined ? verifiedBy(root.publicKeyB64) : { ...verifiedBy(root.publicKeyB64), refreshMs };
}

afterEach(() => {
  _resetCache();
  vi.restoreAllMocks();
});

// ── Caching ───────────────────────────────────────────────────────────────

describe("getCABundle", () => {
  it("populates cache on first call", async () => {
    const bundle = await rootSigned();
    const fetcher = async () => bundle;
    const got = await getCABundle(fetcher, T0, pinned());
    expect(got).toBe(bundle);
  });

  it("returns cached bundle inside refresh window without re-fetching", async () => {
    const bundle = await rootSigned({ epoch: 1 });
    let fetchCalls = 0;
    const fetcher = async () => { fetchCalls++; return bundle; };

    await getCABundle(fetcher, T0, pinned());
    await getCABundle(fetcher, T0 + 1_000, pinned());                         // 1s later
    await getCABundle(fetcher, T0 + BUNDLE_REFRESH_MS - 1, pinned());          // just inside window

    expect(fetchCalls).toBe(1);
  });

  it("re-fetches when refresh window expires", async () => {
    const v1 = await rootSigned({ epoch: 1 });
    const v2 = await rootSigned({ epoch: 2 });
    let next = v1;
    let fetchCalls = 0;
    const fetcher = async () => { fetchCalls++; return next; };

    const a = await getCABundle(fetcher, T0, pinned());
    next = v2;
    const b = await getCABundle(fetcher, T0 + BUNDLE_REFRESH_MS + 1, pinned());

    expect(a.epoch).toBe(1);
    expect(b.epoch).toBe(2);
    expect(fetchCalls).toBe(2);
  });

  it("throws CaUnavailableError when fetcher returns null and cache empty", async () => {
    const fetcher = async () => null;
    await expect(getCABundle(fetcher, T0, pinned())).rejects.toBeInstanceOf(CaUnavailableError);
  });

  it("throws CaUnavailableError when fetcher returns null and cache is stale", async () => {
    const bundle = await rootSigned();
    let next: CABundle | null = bundle;
    const fetcher = async () => next;

    await getCABundle(fetcher, T0, pinned());                             // populates cache
    next = null;                                                         // notme goes down
    await expect(
      getCABundle(fetcher, T0 + BUNDLE_REFRESH_MS + 1, pinned()),             // window expired
    ).rejects.toBeInstanceOf(CaUnavailableError);
  });

  it("throws CaUnavailableError when fetcher itself throws", async () => {
    const fetcher = async () => { throw new Error("network"); };
    await expect(getCABundle(fetcher, T0, pinned())).rejects.toBeInstanceOf(CaUnavailableError);
  });

  it("logs what the fetcher threw as err, and keeps it as the cause of the CaUnavailableError", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const thrown = new TypeError("network");
    const refused = await getCABundle(async () => { throw thrown; }, T0, pinned()).then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(CaUnavailableError);
    expect((refused as CaUnavailableError).cause).toBe(thrown);
    expect(warn.mock.calls.map(([line]) => JSON.parse(line as string))).toContainEqual({
      target: "ca_bundle",
      op: "get",
      outcome: "unavailable",
      reason: "fetch threw",
      err: { type: "TypeError", message: "network" },
    });
  });

  it("logs no err, and gives no cause, when nothing was thrown", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const refused = await getCABundle(async () => null, T0, pinned()).then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(CaUnavailableError);
    expect(Object.hasOwn(refused as CaUnavailableError, "cause")).toBe(false);
    const unavailable = warn.mock.calls.map(([line]) => JSON.parse(line as string)).filter((l) => l.outcome === "unavailable");
    expect(unavailable).toHaveLength(1);
    expect(Object.hasOwn(unavailable[0], "err")).toBe(false);
  });

  it("respects custom refresh window", async () => {
    const bundle = await rootSigned();
    let fetchCalls = 0;
    const fetcher = async () => { fetchCalls++; return bundle; };

    await getCABundle(fetcher, T0, pinned(1_000));          // refresh = 1s
    await getCABundle(fetcher, T0 + 500, pinned(1_000));          // still cached
    await getCABundle(fetcher, T0 + 1_500, pinned(1_000));          // window passed

    expect(fetchCalls).toBe(2);
  });
});

// ── A bundle's age (ADR-0007, amended 2026-12-23) ────────────────────────
//
// A bundle is current from when the authority issued it until
// BUNDLE_MAX_AGE_MS after, as notme's verifier reads it (`isBundleStale`),
// and no more than MAX_CLOCK_SKEW_MS ahead of the gateway's clock. The cache
// serves none that is not, fetched or held.

describe("getCABundle — a bundle's age", () => {
  /** What the cache throws, and logs as the reason, when the bundle it fetched is not current. */
  function notCurrent(why: string): { thrown: CaUnavailableError; reason: string } {
    const reason = `the fetched bundle is not current: ${why}`;
    return { thrown: new CaUnavailableError(`notme CA bundle unavailable: ${reason}`), reason };
  }

  it("serves a bundle issued BUNDLE_MAX_AGE_MS before the clock, as notme does", async () => {
    const bundle = await rootSigned();
    expect(await getCABundle(async () => bundle, T0 + BUNDLE_MAX_AGE_MS, pinned())).toBe(bundle);
  });

  it("refuses a bundle issued longer ago, says why, and asks again on the next call", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bundle = await rootSigned();
    let calls = 0;
    const fetcher = async () => { calls++; return bundle; };
    const now = T0 + BUNDLE_MAX_AGE_MS + 1;
    const { thrown, reason } = notCurrent(
      `it was issued at ${BASE.issuedAt} s, more than ${BUNDLE_MAX_AGE_MS} ms before the gateway's clock, ${now} ms`,
    );

    const refused = await getCABundle(fetcher, now, pinned()).then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(CaUnavailableError);
    expect(refused).toEqual(thrown);
    expect(warn.mock.calls.map(([line]) => JSON.parse(line as string))).toEqual([
      { target: "ca_bundle", op: "get", outcome: "unavailable", reason },
    ]);
    await expect(getCABundle(fetcher, now, pinned())).rejects.toEqual(thrown);
    expect(calls).toBe(2);
  });

  it("verifies the signature before it reads the age: an unverified bundle's issuedAt says nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const other = await makeRootKeyPair();
    const forged = await signedBundle({ ...BASE, issuedAt: 1 }, other.privateKey);

    await expect(getCABundle(async () => forged, T0, pinned())).rejects.toBeInstanceOf(CaUnavailableError);
    const reasons = warn.mock.calls.map(([line]) => (JSON.parse(line as string) as { reason: string }).reason);
    expect(reasons).toEqual([
      `signature verify FAILED — the fetched bundle is not signed by the pinned root pubkey ` +
        `(rootPubkey=${root.publicKeyB64.slice(0, 12)}… vs bundle signer ${BASE.keys[BASE.keyId]!.slice(0, 12)}…). ` +
        `Check INTERLACE_ROOT_PUBKEY matches the authority that signed the bundle (notme's master key).`,
    ]);
  });

  it("fetches again when the bundle it holds ages out inside the refresh window", async () => {
    const v1 = await rootSigned();
    const v2 = await rootSigned({ epoch: 8, issuedAt: BASE.issuedAt + 60 });
    let next = v1;
    let calls = 0;
    const fetcher = async () => { calls++; return next; };

    expect(await getCABundle(fetcher, T0 + BUNDLE_MAX_AGE_MS, pinned())).toBe(v1);
    next = v2;
    // One millisecond later the cache has held v1 far less than the refresh
    // window, and v1 is no longer current.
    expect(await getCABundle(fetcher, T0 + BUNDLE_MAX_AGE_MS + 1, pinned())).toBe(v2);
    expect(calls).toBe(2);
  });

  it("refuses, rather than serve the bundle it holds, when that fetch fails", async () => {
    const v1 = await rootSigned();
    let next: CABundle | null = v1;
    const fetcher = async () => next;

    await getCABundle(fetcher, T0 + BUNDLE_MAX_AGE_MS, pinned());
    next = null;
    await expect(getCABundle(fetcher, T0 + BUNDLE_MAX_AGE_MS + 1, pinned())).rejects.toEqual(
      new CaUnavailableError(
        "notme CA bundle unavailable: fetch returned null (notme unreachable / non-200 / bad JSON / shape mismatch)",
      ),
    );
  });

  it("serves a bundle issued MAX_CLOCK_SKEW_MS after the clock", async () => {
    const bundle = await rootSigned();
    expect(await getCABundle(async () => bundle, T0 - MAX_CLOCK_SKEW_MS, pinned())).toBe(bundle);
  });

  it("refuses a bundle issued later than that, which would stay current as long as its time is ahead", async () => {
    const bundle = await rootSigned();
    const now = T0 - MAX_CLOCK_SKEW_MS - 1;
    const { thrown } = notCurrent(
      `it was issued at ${BASE.issuedAt} s, more than ${MAX_CLOCK_SKEW_MS} ms after the gateway's clock, ${now} ms`,
    );
    await expect(getCABundle(async () => bundle, now, pinned())).rejects.toEqual(thrown);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses a bundle whose issuedAt is %s, which is no positive number of seconds",
    async (issuedAt) => {
      const bundle = await rootSigned({ issuedAt });
      const { thrown } = notCurrent(`its issuedAt, ${String(issuedAt)}, is no positive number of seconds`);
      await expect(getCABundle(async () => bundle, T0, pinned())).rejects.toEqual(thrown);
    },
  );
});

// ── A bundle older than one accepted (ADR-0007, amended 2026-12-23) ─────
//
// notme serves its bundle from an eventually consistent store, so a fetch can
// return one older than a bundle the gateway has already accepted from the
// same root. The ledger (the cluster's TrustStore) keeps the newest accepted,
// and the cache serves that one in its place while it is current, as a TUF
// client keeps the metadata it trusts.

describe("getCABundle — a bundle older than one accepted", () => {
  /** The structured lines the cache logged as warnings. */
  function warnings(warn: { mock: { calls: unknown[][] } }): unknown[] {
    return warn.mock.calls.map(([line]) => JSON.parse(line as string));
  }

  it("serves the newer bundle it accepted in place of an older one notme serves, and says so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const newer = await rootSigned({ seqno: BASE.seqno + 1, issuedAt: BASE.issuedAt + 60 });
    const older = await rootSigned();

    expect(await getCABundle(async () => newer, T0 + 60_000, pinned())).toBe(newer);
    _resetCache(); // another isolate, which holds nothing
    expect(await getCABundle(async () => older, T0 + 61_000, pinned())).toEqual(newer);
    expect(warnings(warn)).toEqual([
      { target: "ca_bundle", op: "get", outcome: "older_than_accepted", offered_seqno: BASE.seqno, held_seqno: BASE.seqno + 1 },
    ]);
  });

  it("serves a newer bundle as fetched once it holds an older one", async () => {
    const older = await rootSigned();
    const newer = await rootSigned({ seqno: BASE.seqno + 1, issuedAt: BASE.issuedAt + 60 });

    expect(await getCABundle(async () => older, T0, pinned())).toBe(older);
    _resetCache();
    expect(await getCABundle(async () => newer, T0 + 60_000, pinned())).toBe(newer);
    _resetCache();
    // The ledger kept the newer one: the older is not taken again.
    expect(await getCABundle(async () => older, T0 + 61_000, pinned())).toEqual(newer);
  });

  it("serves a bundle at the seqno it holds as fetched, as signet's checker takes an equal seqno", async () => {
    const first = await rootSigned();
    const again = await rootSigned({ issuedAt: BASE.issuedAt + 60 });

    expect(await getCABundle(async () => first, T0, pinned())).toBe(first);
    _resetCache();
    expect(await getCABundle(async () => again, T0 + 60_000, pinned())).toBe(again);
  });

  it("refuses an older bundle when the newer one it accepted is no longer current, naming both", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const newer = await rootSigned({ seqno: BASE.seqno + 1 });
    // Issued after the newer one, by the clock it states, at a lower seqno.
    const older = await rootSigned({ issuedAt: BASE.issuedAt + 120 });

    expect(await getCABundle(async () => newer, T0, pinned())).toBe(newer);
    const now = T0 + BUNDLE_MAX_AGE_MS + 1;
    const reason =
      `the fetched bundle's seqno, ${BASE.seqno}, is lower than ${BASE.seqno + 1}, the newest accepted from ` +
      `this root, which is refused: it was issued at ${BASE.issuedAt} s, more than ${BUNDLE_MAX_AGE_MS} ms ` +
      `before the gateway's clock, ${now} ms`;
    await expect(getCABundle(async () => older, now, pinned())).rejects.toEqual(
      new CaUnavailableError(`notme CA bundle unavailable: ${reason}`),
    );
    expect(warnings(warn)).toEqual([{ target: "ca_bundle", op: "get", outcome: "unavailable", reason }]);
  });

  it("refuses a newer bundle the ledger answers with whose signature does not verify", async () => {
    const other = await makeRootKeyPair();
    const forged = await signedBundle({ ...BASE, seqno: BASE.seqno + 1 }, other.privateKey);
    const ledger: BundleLedger = { admit: async () => forged };
    const reason =
      `the fetched bundle's seqno, ${BASE.seqno}, is lower than ${BASE.seqno + 1}, the newest accepted from ` +
      `this root, which is refused: its signature does not verify`;

    await expect(getCABundle(async () => rootSigned(), T0, verifiedBy(root.publicKeyB64, ledger))).rejects.toEqual(
      new CaUnavailableError(`notme CA bundle unavailable: ${reason}`),
    );
  });

  it("offers the ledger the bundle it fetched, under the root's anchor", async () => {
    const bundle = await rootSigned();
    const offers: [string, CABundle][] = [];
    const ledger: BundleLedger = { admit: async (anchor, offered) => { offers.push([anchor, offered]); return offered; } };

    expect(await getCABundle(async () => bundle, T0, verifiedBy(root.publicKeyB64, ledger))).toBe(bundle);
    expect(offers).toEqual([[await rootAnchor(root.publicKeyB64), bundle]]);
  });

  it("offers the ledger no bundle it refuses", async () => {
    const offers: CABundle[] = [];
    const ledger: BundleLedger = { admit: async (_anchor, offered) => { offers.push(offered); return offered; } };
    const other = await makeRootKeyPair();

    for (const fetched of [
      await signedBundle(BASE, other.privateKey), // another root's
      await rootSigned({ issuedAt: 1 }), // not current
      await rootSigned({ seqno: -1 }), // no whole seqno
    ]) {
      _resetCache();
      await expect(getCABundle(async () => fetched, T0, verifiedBy(root.publicKeyB64, ledger))).rejects.toBeInstanceOf(
        CaUnavailableError,
      );
    }
    expect(offers).toEqual([]);
  });

  it("fails closed when the ledger is not read, and keeps what it threw as the cause", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const thrown = new TypeError("storage unavailable");
    const ledger: BundleLedger = { admit: () => { throw thrown; } };
    const bundle = await rootSigned();

    const refused = await getCABundle(async () => bundle, T0, verifiedBy(root.publicKeyB64, ledger)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toEqual(
      new CaUnavailableError("notme CA bundle unavailable: the ledger of accepted bundles was not read"),
    );
    expect((refused as CaUnavailableError).cause).toBe(thrown);
    expect(warnings(warn)).toEqual([
      {
        target: "ca_bundle",
        op: "get",
        outcome: "unavailable",
        reason: "the ledger of accepted bundles was not read",
        err: { type: "TypeError", message: "storage unavailable" },
      },
    ]);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "refuses a bundle whose seqno is %s, which is no whole number the ledger compares exactly",
    async (seqno) => {
      const bundle = await rootSigned({ seqno });
      await expect(getCABundle(async () => bundle, T0, pinned())).rejects.toEqual(
        new CaUnavailableError(
          `notme CA bundle unavailable: the fetched bundle is refused: its seqno, ${String(seqno)}, ` +
            `is no whole number from 0 to ${Number.MAX_SAFE_INTEGER}`,
        ),
      );
    },
  );

  it.each([0, Number.MAX_SAFE_INTEGER])("serves a bundle whose seqno is %s", async (seqno) => {
    const bundle = await rootSigned({ seqno });
    expect(await getCABundle(async () => bundle, T0, pinned())).toBe(bundle);
  });
});

// ── Epoch comparison ─────────────────────────────────────────────────────

describe("isCertEpochCurrent", () => {
  it("accepts cert.epoch === bundle.epoch", () => {
    const b = makeBundle({ epoch: 5 });
    expect(isCertEpochCurrent(5, b)).toBe(true);
  });

  it("rejects cert.epoch > bundle.epoch (cert claims newer than reality)", () => {
    const b = makeBundle({ epoch: 5 });
    expect(isCertEpochCurrent(6, b)).toBe(false);
  });

  it("rejects cert.epoch far behind bundle (cert revoked)", () => {
    const b = makeBundle({ epoch: 5 });
    expect(isCertEpochCurrent(1, b)).toBe(false);
    expect(isCertEpochCurrent(3, b)).toBe(false);
  });

  it("accepts cert.epoch === bundle.epoch - 1 ONLY when prevKeyId set (rotation window)", () => {
    const inWindow  = makeBundle({ epoch: 5, prevKeyId: "kid_old" });
    const noWindow  = makeBundle({ epoch: 5 });
    expect(isCertEpochCurrent(4, inWindow)).toBe(true);
    expect(isCertEpochCurrent(4, noWindow)).toBe(false);
  });

  it("rejects cert.epoch === bundle.epoch - 2 even with prevKeyId", () => {
    const inWindow = makeBundle({ epoch: 5, prevKeyId: "kid_old" });
    expect(isCertEpochCurrent(3, inWindow)).toBe(false);
  });
});

// ── Signature verification integration (cloister-c614ae) ─────────────────

describe("getCABundle — signature verification", () => {
  const baseBundle = (): Omit<CABundle, "signature"> => ({
    epoch:    7,
    seqno:    1,
    keys:     { active: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=" },
    keyId:    "active",
    issuedAt: 1_700_000_050,
  });
  // The clock when baseBundle was issued, which each call here runs the cache at.
  const ISSUED_MS = baseBundle().issuedAt * 1000;

  it("accepts a properly-signed bundle when rootPubkey is set", async () => {
    _resetCache();
    const root = await makeRootKeyPair();
    const signed = await signedBundle(baseBundle(), root.privateKey);

    const result = await getCABundle(
      async () => signed,
      ISSUED_MS,
      verifiedBy(root.publicKeyB64),
    );
    expect(result.epoch).toBe(7);
  });

  it("rejects a bundle signed by a DIFFERENT root", async () => {
    _resetCache();
    const root = await makeRootKeyPair();
    const otherRoot = await makeRootKeyPair();
    const signed = await signedBundle(baseBundle(), otherRoot.privateKey);

    await expect(
      getCABundle(async () => signed, ISSUED_MS, verifiedBy(root.publicKeyB64)),
    ).rejects.toThrow(CaUnavailableError);
  });

  it("rejects a tampered bundle (epoch swapped post-sign)", async () => {
    _resetCache();
    const root = await makeRootKeyPair();
    const signed = await signedBundle(baseBundle(), root.privateKey);
    const tampered: CABundle = { ...signed, epoch: 999 };

    await expect(
      getCABundle(async () => tampered, ISSUED_MS, verifiedBy(root.publicKeyB64)),
    ).rejects.toThrow(CaUnavailableError);
  });

  it("does NOT cache an unverified bundle (next fetch sees a fresh failure)", async () => {
    _resetCache();
    const root = await makeRootKeyPair();
    const otherRoot = await makeRootKeyPair();
    const bad = await signedBundle(baseBundle(), otherRoot.privateKey);

    let calls = 0;
    const fetcher = async () => { calls++; return bad; };
    await expect(
      getCABundle(fetcher, ISSUED_MS, verifiedBy(root.publicKeyB64)),
    ).rejects.toThrow(CaUnavailableError);
    await expect(
      getCABundle(fetcher, ISSUED_MS, verifiedBy(root.publicKeyB64)),
    ).rejects.toThrow(CaUnavailableError);
    expect(calls).toBe(2);  // fetched fresh both times — no poison-cache
  });

  it("refuses an empty root key before it fetches: no bundle is returned unverified", async () => {
    _resetCache();
    const root = await makeRootKeyPair();
    const signed = await signedBundle(baseBundle(), root.privateKey);
    let calls = 0;

    await expect(
      getCABundle(async () => { calls++; return signed; }, ISSUED_MS, verifiedBy("")),
    ).rejects.toThrow(CaUnavailableError);
    expect(calls).toBe(0);
  });

  it("refuses an empty root key while a verified bundle is cached", async () => {
    _resetCache();
    const root = await makeRootKeyPair();
    const signed = await signedBundle(baseBundle(), root.privateKey);

    await getCABundle(async () => signed, ISSUED_MS, verifiedBy(root.publicKeyB64));
    await expect(
      getCABundle(async () => signed, ISSUED_MS + 1, verifiedBy("")),
    ).rejects.toThrow(CaUnavailableError);
  });

  it("takes no call without a root key, nor a bare refresh window", async () => {
    _resetCache();
    const root = await makeRootKeyPair();
    const signed = await signedBundle(baseBundle(), root.privateKey);

    // Each is a type error, which the gate's tsc holds; at run time each is
    // refused all the same.
    // @ts-expect-error — the root key is required.
    await expect(getCABundle(async () => signed, ISSUED_MS, {})).rejects.toThrow(CaUnavailableError);
    // @ts-expect-error — the third argument is the options, not a refresh window.
    await expect(getCABundle(async () => signed, ISSUED_MS, 60_000)).rejects.toThrow(CaUnavailableError);
  });
});
