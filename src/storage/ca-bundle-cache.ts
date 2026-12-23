// SPDX-License-Identifier: AGPL-3.0-or-later
//
// CA-bundle cache — fetches notme's signed `CABundle` on a periodic refresh
// and caches it per-instance so the lease verifier can check `cert.epoch`
// against `bundle.epoch` on every authenticated request without paying the
// service-binding hop on the hot path.
//
// Per ADR-0007 audit amendment 2026-05-08 (cloister-e195ea): the verifier
// can't rely on a pinned `INTERLACE_MASTER_PUBKEY` alone — that pin is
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
//   - **Per-instance cache.** No DO storage; the cache is process-local.
//     Worker isolate cycling re-fetches; that's fine — fresh observation
//     is desirable.
//   - **Injected fetcher.** This module doesn't bake in the transport
//     (service binding to notme vs shared KV vs HTTP). bd7770's middleware
//     picks the actual path; the module stays testable in isolation.
//   - **Fail closed.** If notme is unreachable, or what it serves is not a
//     current bundle the root signed, and the cache holds none it may serve,
//     callers get `CaUnavailableError` and reject the request. Per ADR-0007:
//     notme tolerated down for ≤ bundle TTL; beyond that, verifier fails
//     closed.
//
// The CABundle shape mirrors `notme/worker/src/revocation.ts`. Keep these
// in sync — schema drift between them would break the verifier silently.

export interface CABundle {
  /** Monotonically-increasing epoch number; cert's `interlace-epoch` MUST equal this (or older epochs in the rotation window). */
  epoch: number;
  /** Monotonically-increasing seqno within an epoch. */
  seqno: number;
  /** kid → base64-standard raw Ed25519 public key (32 bytes). */
  keys: Record<string, string>;
  /** Currently-active key ID. */
  keyId: string;
  /** Previous key ID, set during the half-open rotation window. Optional. */
  prevKeyId?: string;
  /**
   * Unix seconds at which the authority issued the bundle. The gateway reads
   * the bundle's age by it, as the authority does (`bundleAgeProblem`).
   */
  issuedAt: number;
  /** Ed25519 signature over `bundleCanonical(bundle)`, base64-standard. */
  signature: string;
}

import { verifyBundleSignature } from "./bundle-canonical.ts";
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

/** What `getCABundle` verifies a bundle with, and how long it keeps one. */
export interface GetBundleOptions {
  /**
   * Cluster root Ed25519 pubkey (base64-standard, 32 bytes). Every fetched
   * bundle is verified against this key BEFORE caching, and one that fails
   * is rejected as if `fetcher()` returned null — the cache is not
   * poisoned. An empty key is refused before anything is read: no bundle
   * is returned unverified.
   */
  rootPubkey: string;
  /** Refresh interval override; defaults to BUNDLE_REFRESH_MS. */
  refreshMs?: number;
}

/**
 * Get the current bundle. Returns the cached bundle while the cache has held
 * it less than the refresh window and it is current (`bundleAgeProblem`);
 * calls the fetcher otherwise. A fetched bundle is signature-verified against
 * `options.rootPubkey`, and then read for its age, before it is cached.
 *
 * Throws `CaUnavailableError` when the root key is empty, and when notme is
 * unreachable, or the fetched bundle fails signature verification or is not
 * current, while the cache holds no bundle it may serve.
 */
export async function getCABundle(
  fetcher: BundleFetcher,
  nowMs: number,
  options: GetBundleOptions,
): Promise<CABundle> {
  // No key, no bundle: one that cannot be verified is never returned, cached
  // or fetched (threat model §5, cloister-c614ae).
  if (!options.rootPubkey) {
    throw new CaUnavailableError("no root public key to verify the CA bundle with");
  }
  const refreshMs = options.refreshMs ?? BUNDLE_REFRESH_MS;

  if (_cache && nowMs - _cache.fetchedAtMs < refreshMs && bundleAgeProblem(_cache.bundle, nowMs) === null) {
    return _cache.bundle;
  }

  // Empty, held for the refresh window, or no longer current — fetch. Track WHY it fails so the opaque
  // CaUnavailableError carries a diagnostic reason. A silent double-swallow
  // here (this catch + the fetcher's own) turned a trivial key-pin mismatch
  // into a P2 debugging mystery — see cloister-3ad090; this is the
  // cloister-3b8cd6-class "fail legibly" fix. The reason is server-side only
  // (routes still return an opaque error to the client) and logs only public
  // data — pubkey prefixes, status — never secrets.
  let next: CABundle | null;
  let reason: string;
  // What the fetch threw, when it threw: the log's `err`, and the cause of the
  // CaUnavailableError.
  let threw: { readonly cause: unknown } | undefined;
  try {
    next = await fetcher();
    reason = "fetch returned null (notme unreachable / non-200 / bad JSON / shape mismatch)";
  } catch (err) {
    next = null;
    reason = "fetch threw";
    threw = { cause: err };
  }

  // Verify the signature against the pinned root pubkey. Per
  // cloister-c614ae / threat-model §5: fetched bundles MUST be verified
  // before caching; an unverified bundle is treated as "fetch failed."
  if (next) {
    const valid = await verifyBundleSignature(next, options.rootPubkey);
    if (!valid) {
      reason =
        `signature verify FAILED — the fetched bundle is not signed by the pinned ` +
        `root pubkey (rootPubkey=${options.rootPubkey.slice(0, 12)}… vs bundle signer ` +
        `${next.keys[next.keyId]?.slice(0, 12)}…). Check INTERLACE_ROOT_PUBKEY matches ` +
        `the authority that signed the bundle (notme's master key).`;
      next = null;
    }
  }

  // Then its age, read as the authority reads it: a signed bundle is the
  // authority's, but one it issued too long ago, or with an issue time ahead
  // of the clock, is not current (ADR-0007, amended 2026-12-23).
  if (next) {
    const aged = bundleAgeProblem(next, nowMs);
    if (aged !== null) {
      reason = `the fetched bundle is not current: ${aged}`;
      next = null;
    }
  }

  if (next) {
    _cache = { bundle: next, fetchedAtMs: nowMs };
    return next;
  }

  // notme unreachable, signature verify failed, or the bundle is not
  // current. A cached bundle is not served in its place: the cache asked
  // because it held none it may serve, and the audit amendment is explicit:
  // ≤ bundle TTL tolerance only.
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
 * accept `cert.epoch === bundle.epoch - 1` as well. Without `prevKeyId`,
 * only `cert.epoch === bundle.epoch` is accepted.
 */
export function isCertEpochCurrent(
  certEpoch: number,
  bundle: CABundle,
): boolean {
  if (certEpoch === bundle.epoch) return true;
  if (bundle.prevKeyId !== undefined && certEpoch === bundle.epoch - 1) {
    return true;
  }
  return false;
}
