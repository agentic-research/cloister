// SPDX-License-Identifier: AGPL-3.0-or-later
//
// seen_nonces — anti-replay nonce ledger keyed on (cert_fp, nonce).
//
// Closes cloister-c5c846 / threat-model §6.2.3: the lease middleware
// advertises "replay defense via nonce window" but no uniqueness check
// existed. An attacker who captured an authenticated envelope could
// replay it for the remaining cert TTL (~5 min worst case) until this
// table rejected the duplicate.
//
// Design:
//
//   - Key the ledger on (cert_fp, nonce) — NOT just nonce. Two different
//     peers with independently-minted ephemeral certs could mint the
//     same random nonce; that's not a replay. Only a duplicate within
//     the same cert is.
//   - Use INSERT ... ON CONFLICT DO NOTHING + RETURNING — the row count
//     in the cursor distinguishes "fresh" (1 row returned) from
//     "duplicate" (0 rows). Idiomatic SQLite, no read-then-write race.
//   - Caller (lease middleware) does the check BEFORE the counter
//     UPSERT. A duplicate must short-circuit before the chain advances.
//
// Garbage collection:
//
//   The TrustStore's hourly alarm deletes the rows older than
//   SEEN_NONCES_RETENTION_MS (`pruneSeenNoncesBefore`). A row records the
//   clock of the gateway that admitted the envelope, and the skew bound
//   (step 1b, MAX_CLOCK_SKEW_MS) admits an envelope while its `ts` is within
//   the bound of the server clock. So on one clock a replay passes step 1b
//   no later than twice the bound after its nonce was admitted, and a row
//   deleted sooner would let it through: `lint:timing` holds the retention
//   to at least twice the bound. What the retention keeps beyond that covers
//   the disagreement between the clocks involved (the gateway that admitted
//   the envelope, the one a replay reaches, and the TrustStore's, which
//   deletes), which nothing here bounds.

/**
 * How long the ledger keeps a nonce after a gateway admitted it, in ms: an
 * hour, at least twice MAX_CLOCK_SKEW_MS (see above, `lint:timing`).
 */
export const SEEN_NONCES_RETENTION_MS = 60 * 60 * 1000;

/** SQL DDL for the seen_nonces table. Idempotent — `CREATE IF NOT EXISTS`. */
export const SCHEMA_SEEN_NONCES = `
CREATE TABLE IF NOT EXISTS seen_nonces (
  cert_fp TEXT NOT NULL,
  nonce   TEXT NOT NULL,
  ts_ms   INTEGER NOT NULL,
  PRIMARY KEY (cert_fp, nonce)
);
`;

/**
 * Minimal SQL executor shape — same contract as peer-lease-counters.ts.
 * Pure-function helpers accept anything matching this surface so unit
 * tests can inject an in-memory fake.
 */
export interface SqlExecutor {
  exec(query: string, ...bindings: unknown[]): {
    toArray(): Record<string, unknown>[];
  };
}

/**
 * Atomically record a (cert_fp, nonce) tuple. Returns:
 *
 *   - `{ fresh: true }`  — first time we've seen this tuple; caller may
 *     proceed with the request.
 *   - `{ fresh: false }` — duplicate; caller MUST reject as replay.
 *
 * The check is a single SQL statement (INSERT ... ON CONFLICT DO
 * NOTHING RETURNING) — no read-then-write window.
 */
export function recordSeenNonce(
  sql: SqlExecutor,
  certFp: string,
  nonce: string,
  tsMs: number,
): { fresh: boolean } {
  const rows = sql
    .exec(
      `INSERT INTO seen_nonces (cert_fp, nonce, ts_ms) VALUES (?, ?, ?)
       ON CONFLICT(cert_fp, nonce) DO NOTHING
       RETURNING cert_fp`,
      certFp,
      nonce,
      tsMs,
    )
    .toArray();
  return { fresh: rows.length === 1 };
}

/**
 * Garbage-collect nonces older than `beforeTsMs`. Returns the number of
 * rows deleted. Safe to call ad-hoc; SQLite's PK lookup makes the
 * timestamp scan cheap on a covering range.
 */
export function pruneSeenNoncesBefore(
  sql: SqlExecutor,
  beforeTsMs: number,
): number {
  const rows = sql
    .exec(
      `DELETE FROM seen_nonces WHERE ts_ms < ? RETURNING cert_fp`,
      beforeTsMs,
    )
    .toArray();
  return rows.length;
}
