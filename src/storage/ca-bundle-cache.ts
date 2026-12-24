// SPDX-License-Identifier: AGPL-3.0-or-later
//
// CA-bundle cache — fetches notme's signed `CABundle` on a periodic refresh
// and caches it per-instance so the lease verifier can check `cert.epoch`
// against `bundle.epoch` on every authenticated request without paying the
// service-binding hop on the hot path.
//
// Per ADR-0007 audit amendment 2026-05-08 (cloister-e195ea): the verifier
// can't rely on the pinned root key (`INTERLACE_ROOT_PUBKEY`) alone — a pin is
// revocation-blind. notme rotates epochs (notme/worker/src/revocation.ts
// `BUNDLE_MAX_AGE_MS = 5min`); cloister must observe those rotations
// within a bounded window or accept a revoked cert.
//
// Design:
//
//   - **A bundle's age is its own.** A bundle is current from the time the
//     authority issued it (`issuedAt`) until `BUNDLE_MAX_AGE_MS` after, as
//     notme's own verifier reads it (`isBundleStale`, notme
//     `worker/src/revocation.ts`), and the cache serves none that is not
//     (`bundleAgeProblem`, ADR-0007, amended 2026-12-23). How long ago the
//     gateway fetched one says nothing of how long ago it was issued.
//   - **Refresh every BUNDLE_REFRESH_MS.** The cache asks again once it has
//     held a bundle that long, and sooner when the bundle ages out first, so
//     it sees an epoch the authority rotates within the refresh interval of
//     its last fetch.
//   - **Per-instance cache.** The bundle served is held in the isolate.
//     Worker isolate cycling re-fetches; that's fine — fresh observation
//     is desirable.
//   - **Never an older bundle.** The trust store keeps the newest bundle the
//     gateway has accepted from each root (`BundleLedger`), and a fetched
//     bundle older than that one is not taken: the newer one is read in its
//     place while it is current, as a TUF client keeps the metadata it
//     trusts (ADR-0007, amended 2026-12-23).
//   - **Injected fetcher.** This module doesn't bake in the transport
//     (service binding to notme vs shared KV vs HTTP). bd7770's middleware
//     picks the actual path; the module stays testable in isolation.
//   - **The pinned root's.** A bundle is the root's when its active key is
//     the root key the gateway pins and has signed it (`bundleRootProblem`), so
//     certificates verify under the key the gateway was given (ADR-0007,
//     amended 2026-12-24).
//   - **Fail closed.** If notme is unreachable, or what it serves is not a
//     current bundle of the root's, and the cache holds none it may serve,
//     callers get `CaUnavailableError` and reject the request. Per ADR-0007:
//     notme tolerated down for ≤ bundle TTL; beyond that, verifier fails
//     closed.
//
// The CABundle shape mirrors `notme/worker/src/revocation.ts`. Keep these
// in sync — schema drift between them would break the verifier silently.

export interface CABundle {
  /** Monotonically-increasing epoch number; cert's `interlace-epoch` MUST equal this (or older epochs in the rotation window). */
  epoch: number;
  /**
   * The authority's sequence number for its bundles: each it issues has one
   * higher than the last (notme `SigningAuthority.generateBundle`), so a
   * lower one is an older bundle. signet writes a uint64; the gateway reads
   * the whole numbers JSON and the language carry exactly (`seqnoProblem`).
   */
  seqno: number;
  /** kid → base64-standard raw Ed25519 public key (32 bytes). */
  keys: Record<string, string>;
  /** The active key's ID: the cluster's master key, which signs the bundle (`bundleRootProblem`). */
  keyId: string;
  /** Previous key ID, set during the half-open rotation window. Optional, and absent when empty (`previousKeyId`). */
  prevKeyId?: string;
  /**
   * Unix seconds at which the authority issued the bundle. The gateway reads
   * the bundle's age by it, as the authority does (`bundleAgeProblem`).
   */
  issuedAt: number;
  /** Ed25519 signature over `bundleCanonical(bundle)`, base64-standard. */
  signature: string;
}

import { bundleRootProblem, previousKeyId, rootAnchor } from "./bundle-canonical.ts";
import { logEvent } from "../obs/log.ts";
import { MAX_CLOCK_SKEW_MS } from "../wire/lease-envelope.ts";

/**
 * Fetcher contract: returns a fresh `CABundle` from wherever notme exposes
 * it. The transport (service binding, shared KV, plain HTTP) is the
 * caller's choice; this module just accepts the result.
 *
 * Returns `null` if the bundle is unavailable (notme down, KV miss, etc.).
 * The cache treats `null` as "fail open if cache is fresh; fail closed if
 * cache is stale or empty."
 */
export type BundleFetcher = () => Promise<CABundle | null>;

/**
 * Where the gateway keeps the newest CA bundle it has accepted from each
 * root: the trust store (`TrustStore.admitAuthorityBundle`). `admit` is
 * offered a current bundle with a whole seqno that is the root's `anchor`
 * names (`bundleRootProblem`, `rootAnchor`), and answers with the bundle it holds from
 * that root afterward: one with a higher seqno, which it keeps, or else the
 * one offered, which it keeps in place of any it held.
 */
export interface BundleLedger {
  admit(anchor: string, bundle: CABundle): Promise<CABundle>;
}

/**
 * How long the cache serves a bundle before it asks again: after a fetch,
 * the bound on how soon the gateway sees an epoch the authority rotates. A
 * bundle that ages out first (`bundleAgeProblem`) is asked for sooner.
 */
export const BUNDLE_REFRESH_MS = 4 * 60 * 1000;

/**
 * How long after it was issued a bundle is current. notme's verifier refuses
 * one issued longer ago (`isBundleStale`, notme `worker/src/revocation.ts`),
 * and so does the gateway (`bundleAgeProblem`). A bundle states no validity
 * of its own, so this is notme's constant, written again here.
 */
export const BUNDLE_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * Why `bundle` is not current at `nowMs`, or null when it is.
 *
 * A bundle is current from when the authority issued it until
 * `BUNDLE_MAX_AGE_MS` after, as notme reads it (`isBundleStale`): an
 * `issuedAt` that is no positive finite number of seconds, or one more than
 * that long before the clock, is stale. One more than `MAX_CLOCK_SKEW_MS`
 * after the clock is refused too, as RFC 6960 §4.2.2.1 has a client treat an
 * OCSP response whose thisUpdate is later than its own time: the leeway is
 * the bound the gateway already holds another party's clock to (step 1b of
 * the lease pipeline). Unrefused, such a bundle would be current for as long
 * as its issue time is ahead.
 */
export function bundleAgeProblem(bundle: CABundle, nowMs: number): string | null {
  const { issuedAt } = bundle;
  if (!Number.isFinite(issuedAt) || issuedAt <= 0) {
    return `its issuedAt, ${String(issuedAt)}, is no positive number of seconds`;
  }
  const issuedMs = issuedAt * 1000;
  if (nowMs - issuedMs > BUNDLE_MAX_AGE_MS) {
    return `it was issued at ${issuedAt} s, more than ${BUNDLE_MAX_AGE_MS} ms before the gateway's clock, ${nowMs} ms`;
  }
  if (issuedMs - nowMs > MAX_CLOCK_SKEW_MS) {
    return `it was issued at ${issuedAt} s, more than ${MAX_CLOCK_SKEW_MS} ms after the gateway's clock, ${nowMs} ms`;
  }
  return null;
}

/**
 * Why `bundle`'s seqno cannot be compared, or null when it can. The ledger
 * compares whole numbers, and of signet's uint64 JSON and the language carry
 * exactly those up to `Number.MAX_SAFE_INTEGER`.
 */
function seqnoProblem(bundle: CABundle): string | null {
  const { seqno } = bundle;
  if (Number.isSafeInteger(seqno) && seqno >= 0) return null;
  return `its seqno, ${String(seqno)}, is no whole number from 0 to ${Number.MAX_SAFE_INTEGER}`;
}

interface CacheEntry {
  bundle: CABundle;
  fetchedAtMs: number;
}

// Module-level cache. One bundle per cluster (notme is the cluster's CA).
// Keep this private; tests use `_resetCache()` to clear between cases.
let _cache: CacheEntry | null = null;

/**
 * Throw if notme is unreachable AND the cache can't satisfy the request.
 * Caller should map this to a 503 + structured error code. Distinct from
 * the verifier's "epoch_mismatch" — that's a valid bundle saying the
 * cert is revoked; this is "we don't know if the cert is revoked at all."
 */
export class CaUnavailableError extends Error {
  override readonly name = "CaUnavailableError";
}

/** What `getCABundle` holds a bundle to, and how long it keeps one. */
export interface GetBundleOptions {
  /**
   * The cluster's root key: an Ed25519 public key's 32 bytes. Every fetched
   * bundle is held to it BEFORE caching (`bundleRootProblem`), and one that
   * is not the root's is rejected as if `fetcher()` returned null: the cache
   * is not poisoned. With no key nothing is read, and no bundle is returned
   * unverified.
   */
  root: Uint8Array;
  /**
   * The ledger of accepted bundles. A fetched bundle is served only once the
   * ledger has been offered it, so none older than one the gateway has
   * accepted from this root is (ADR-0007, amended 2026-12-23).
   */
  ledger: BundleLedger;
  /** Refresh interval override; defaults to BUNDLE_REFRESH_MS. */
  refreshMs?: number;
}

/** A bundle the cache may serve, or why there is none, with what was thrown where something was. */
type BundleRead = { bundle: CABundle } | { reason: string; threw?: { readonly cause: unknown } };

/**
 * The authority's current bundle: the one `fetcher` gives, held to the root
 * key, its age and its seqno, and offered to the ledger. The ledger answers
 * with the one offered unless it holds a newer one from that root, which is
 * held to the same and read in its place: the gateway takes no bundle older
 * than one it has accepted, as notme's and signet's verifiers take none older
 * than the highest seqno they have seen (ADR-0007, amended 2026-12-23).
 */
async function readBundle(fetcher: BundleFetcher, nowMs: number, options: GetBundleOptions): Promise<BundleRead> {
  const { root, ledger } = options;
  const problemOf = async (bundle: CABundle) =>
    (await bundleRootProblem(bundle, root)) ?? bundleAgeProblem(bundle, nowMs) ?? seqnoProblem(bundle);

  let fetched: CABundle | null;
  try {
    fetched = await fetcher();
  } catch (cause) {
    return { reason: "fetch threw", threw: { cause } };
  }
  if (fetched === null) {
    return { reason: "fetch returned null (notme unreachable / non-200 / bad JSON / shape mismatch)" };
  }
  const problem = await problemOf(fetched);
  if (problem !== null) return { reason: `the fetched bundle is refused: ${problem}` };

  let held: CABundle;
  try {
    held = await ledger.admit(await rootAnchor(root), fetched);
  } catch (cause) {
    return { reason: "the ledger of accepted bundles was not read", threw: { cause } };
  }
  if (held.seqno <= fetched.seqno) return { bundle: fetched };
  const heldProblem = await problemOf(held);
  if (heldProblem !== null) {
    return {
      reason:
        `the fetched bundle's seqno, ${fetched.seqno}, is lower than ${held.seqno}, the newest ` +
        `accepted from this root, which is refused: ${heldProblem}`,
    };
  }
  logEvent("warn", {
    target: "ca_bundle", op: "get", outcome: "older_than_accepted",
    offered_seqno: fetched.seqno, held_seqno: held.seqno,
  });
  return { bundle: held };
}

/**
 * Get the current bundle. Returns the cached bundle while the cache has held
 * it less than the refresh window and it is current (`bundleAgeProblem`), and
 * reads the authority's otherwise (`readBundle`), which it caches.
 *
 * Throws `CaUnavailableError`, saying why, when no root key is given, and when
 * neither the cache nor the authority has a bundle it may serve.
 */
export async function getCABundle(
  fetcher: BundleFetcher,
  nowMs: number,
  options: GetBundleOptions,
): Promise<CABundle> {
  // No key, no bundle: one that cannot be verified is never returned, cached
  // or fetched (threat model §5, cloister-c614ae).
  if (options.root?.length !== 32) {
    throw new CaUnavailableError("no root public key to verify the CA bundle with");
  }
  const refreshMs = options.refreshMs ?? BUNDLE_REFRESH_MS;

  if (_cache && nowMs - _cache.fetchedAtMs < refreshMs && bundleAgeProblem(_cache.bundle, nowMs) === null) {
    return _cache.bundle;
  }

  // Empty, held for the refresh window, or no longer current: read the
  // authority's. A cached bundle is not served in place of one refused, since
  // the cache asked because it held none it may serve, and the audit amendment
  // is explicit: ≤ bundle TTL tolerance only.
  const read = await readBundle(fetcher, nowMs, options);
  if ("bundle" in read) {
    _cache = { bundle: read.bundle, fetchedAtMs: nowMs };
    return read.bundle;
  }
  // The error says why: a refusal that did not once turned a trivial key-pin
  // mismatch into a P2 debugging mystery (cloister-3ad090, of cloister-3b8cd6's
  // class). The reason is server-side only (routes still return an opaque error
  // to the client) and holds only public data: key prefixes, status.
  const { reason, threw } = read;
  logEvent("warn", { target: "ca_bundle", op: "get", outcome: "unavailable", reason, ...(threw && { err: threw.cause }) });
  throw new CaUnavailableError(`notme CA bundle unavailable: ${reason}`, threw);
}

/**
 * Test-only — clear the module-level cache between cases. Not exported
 * for production code paths (production does not need to clear; the
 * isolate is the boundary).
 */
export function _resetCache(): void {
  _cache = null;
}

/**
 * Check that a cert's epoch is current per the bundle. Returns:
 *   - `ok: true` — cert.epoch ≤ bundle.epoch (current or one rotation back)
 *   - `ok: false` — cert.epoch > bundle.epoch (cert claims newer than reality)
 *     OR cert.epoch is far behind bundle.epoch (cert revoked).
 *
 * The "one rotation back" tolerance accepts certs minted just before a
 * rotation completed but verified just after. notme's `prevKeyId` field
 * is the rotation-window signal; its presence means the verifier should
 * accept `cert.epoch === bundle.epoch - 1` as well. Without one, or with an
 * empty one (`previousKeyId`), only `cert.epoch === bundle.epoch` is accepted.
 */
export function isCertEpochCurrent(
  certEpoch: number,
  bundle: CABundle,
): boolean {
  if (certEpoch === bundle.epoch) return true;
  if (previousKeyId(bundle) !== undefined && certEpoch === bundle.epoch - 1) {
    return true;
  }
  return false;
}
