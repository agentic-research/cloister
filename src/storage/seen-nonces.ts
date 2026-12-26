// SPDX-License-Identifier: AGPL-3.0-or-later
//
// seen_nonces — the anti-replay ledger: each request the gateway admitted,
// by the key that signed it and its nonce.
//
// Closes cloister-c5c846 / threat-model §6.2.3: the lease middleware
// advertises "replay defense via nonce window" but no uniqueness check
// existed. An attacker who captured an authenticated envelope could
// replay it for the remaining cert TTL (~5 min worst case) until this
// table rejected the duplicate.
//
// Design:
//
//   - A request is known by what its signature binds: the key it verifies
//     under, which the certificate names, and the nonce it covers. The
//     certificate is neither, and a key may have more than one, so the
//     same request under another certificate is the same request
//     (ADR-0007, amended 2026-12-26; interlace-spec 0.2.0-draft
//     REPLAY.md). Not the nonce alone: two peers may each draw the same
//     random nonce, and that is not a replay.
//   - The table was first keyed on (cert_fp, nonce), and that key stays. A
//     row written before the table held the signing key has none, and that
//     key refuses its request again until the row is swept. For a row that
//     has one it adds nothing: a certificate names one key.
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

/**
 * SQL DDL for the seen_nonces table. Idempotent — `CREATE IF NOT EXISTS`.
 * A table made before `ephemeral_pubkey` gains it as the store starts
 * (`initSchema`, src/trust-store.ts), and SQLite holds no two NULLs equal,
 * so the rows it holds then do not meet in the index.
 */
export const SCHEMA_SEEN_NONCES = `
CREATE TABLE IF NOT EXISTS seen_nonces (
  cert_fp          TEXT NOT NULL,
  nonce            TEXT NOT NULL,
  ts_ms            INTEGER NOT NULL,
  ephemeral_pubkey TEXT,
  PRIMARY KEY (cert_fp, nonce)
);
CREATE UNIQUE INDEX IF NOT EXISTS seen_nonces_request
  ON seen_nonces (ephemeral_pubkey, nonce);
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

/** One request the gateway admits, as the ledger holds it. */
export interface SeenRequest {
  /** The key the request's signature verified under, which its certificate names: 32 bytes, in base64url. */
  ephemeralPubkey: string;
  /** The request's `X-Signet-Nonce`, in base64url. */
  nonce: string;
  /** The digest of the certificate it came with. */
  certFp: string;
  /** The gateway's clock as it admitted the request, in Unix ms. */
  tsMs: number;
}

/**
 * Atomically record a request. Returns:
 *
 *   - `{ fresh: true }`  — first time we've seen this key's nonce; caller
 *     may proceed with the request.
 *   - `{ fresh: false }` — duplicate; caller MUST reject as replay.
 *
 * The check is a single SQL statement (INSERT ... ON CONFLICT DO
 * NOTHING RETURNING) — no read-then-write window. It names no conflict, so
 * a row that meets either key is a duplicate.
 */
export function recordSeenNonce(sql: SqlExecutor, seen: SeenRequest): { fresh: boolean } {
  const rows = sql
    .exec(
      `INSERT INTO seen_nonces (cert_fp, nonce, ts_ms, ephemeral_pubkey) VALUES (?, ?, ?, ?)
       ON CONFLICT DO NOTHING
       RETURNING nonce`,
      seen.certFp,
      seen.nonce,
      seen.tsMs,
      seen.ephemeralPubkey,
    )
    .toArray();
  return { fresh: rows.length === 1 };
}

/**
 * Garbage-collect nonces older than `beforeTsMs`. Returns the number of
 * rows deleted. Safe to call ad-hoc; it scans the table, which the hourly
 * sweep bounds.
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
