// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 cloister contributors

// Token buckets for the credential vault DO: its own budget for each subject
// (cloister-211b68 / dos-friend F1), and each service's declared rate for each
// caller (`declaredRate`, ADR-0082, amended 2026-12-23).
//
// Pure functions over a `BucketState` value and the `BucketLimits` it is kept
// to. The DO's persistence layer is responsible for loading the state from
// SQL, calling these functions, and writing the updated state back. Keeping
// the math in pure form makes it exhaustively testable without going through
// the workerd RPC harness, which surfaces DO-side throws as "errors" in the
// vitest pool reporter.

export const RATE_LIMITS = {
  CAPACITY:        100,
  REFILL_PER_SEC:  10,
  COST: {
    read:  1,   // getCredentialMetadata, listServices, deleteCredential
    write: 3,   // putCredential — encrypt + SQL write
    proxy: 5,   // proxyRequest — encrypt + SQL read + upstream fetch
  },
  MAX_INFLIGHT:    16,   // burst cap; workerd serializes handlers but proxy's await yields
} as const;

/** The most a bucket holds, and the rate it refills at. */
export interface BucketLimits {
  /** The most tokens it holds: the burst it admits. */
  readonly capacity:     number;
  /** The tokens it gains each second. */
  readonly refillPerSec: number;
}

/** The vault's own budget for each subject, across every call it serves (F1). */
export const SUBJECT_BUDGET: BucketLimits = Object.freeze({
  capacity:     RATE_LIMITS.CAPACITY,
  refillPerSec: RATE_LIMITS.REFILL_PER_SEC,
});

/**
 * A service's declared rate (`rateLimitPerMinute`, manifest/cloister.capnp), as
 * the bucket the vault keeps for each caller of it: as many calls as the rate,
 * refilled at the rate, so a caller makes that many in a burst and that many a
 * minute after it. Each call costs one. 0 declares no limit, and is no bucket.
 *
 * The declaration's reader refuses any other value where the service is
 * declared (`buildServiceRegistry`), so one here is the caller's defect: it
 * throws, and the vault's call fails closed.
 */
export function declaredRate(perMinute: number): BucketLimits | null {
  if (!Number.isSafeInteger(perMinute) || perMinute < 0) {
    throw new RangeError(`a declared rate is a non-negative integer of calls a minute; got ${String(perMinute)}`);
  }
  if (perMinute === 0) return null;
  return { capacity: perMinute, refillPerSec: perMinute / 60 };
}

export interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

/**
 * Compute the bucket state after refilling from `prev` to `nowMs`.
 * `prev = null` represents a never-seen bucket — returns a full bucket
 * stamped at `nowMs`. Clamps to the capacity (no over-refill), so a bucket
 * kept to a capacity since lowered holds no more than the new one.
 */
export function refillBucket(prev: BucketState | null, nowMs: number, limits: BucketLimits): BucketState {
  if (!prev) return { tokens: limits.capacity, lastRefillMs: nowMs };
  const elapsedSec = Math.max(0, (nowMs - prev.lastRefillMs) / 1000);
  const tokens = Math.min(
    limits.capacity,
    prev.tokens + elapsedSec * limits.refillPerSec,
  );
  return { tokens, lastRefillMs: nowMs };
}

export type ConsumeResult =
  | { ok: true;  next: BucketState }
  | { ok: false; next: BucketState; retryAfterSec: number };

/**
 * Attempt to consume `cost` tokens from a refilled bucket. Returns the
 * post-consume state on success; on failure returns the unchanged
 * state and a conservative retry-after ceiling in seconds.
 *
 * The "next" state is returned on both branches so callers persist the
 * refill timestamp even on reject — otherwise an attacker hitting a
 * depleted bucket would "freeze" time and not get progressive refill.
 */
export function tryConsume(refilled: BucketState, cost: number, limits: BucketLimits): ConsumeResult {
  if (refilled.tokens < cost) {
    const deficit = cost - refilled.tokens;
    const retryAfterSec = Math.max(1, Math.ceil(deficit / limits.refillPerSec));
    return { ok: false, next: refilled, retryAfterSec };
  }
  return {
    ok: true,
    next: { tokens: refilled.tokens - cost, lastRefillMs: refilled.lastRefillMs },
  };
}
