// SPDX-License-Identifier: AGPL-3.0-or-later
//
// pending_attestations — the queue of attestation writes still to be made,
// each kept until it is (ADR-0012, amended 2026-12-24, twice 2026-12-26 and
// 2026-12-27; threat model §8). Two stores have one:
//
//   TrustStore  beside `peer_attestations`, the chain it feeds: the writes
//               the chain did not take when they were handed over. A retry is
//               one store's transaction, and the disclosure page tells three
//               states of a peer's chain apart: COMPLETE, every state-boundary
//               write has a peer_attestations row; PENDING, a row here awaits
//               its retry; GAP, neither row exists.
//   BeadStore   beside the beads it has staged: the writes still to be handed
//               to TrustStore, each its bead's.
//
// A row holds the whole write it stands for (`AttestationWrite`), and nothing
// of where the write goes in its peer's chain. That depends on the order rows
// land in, so a retry reads the chain's last row in the step that writes its
// own (`landAttestation`), as a first attempt does: a link kept from the
// first attempt would name a row another write has since followed. The lease
// counter computes its step the same way (`computeNextLeaseStep`,
// peer-lease-counters.ts). Don't add a `prev_self_ref` column here.
//
// The store's alarm is its queue's pump. A retry that fails is made again on
// the schedule below, whose last wait repeats, so a row leaves the queue as
// its write is made and in no other way.

import {
  appendAttestation,
  attestationOfWrite,
  type AttestationWrite,
  type PeerAttestation,
} from "./peer-attestations.ts";
import type { Digest } from "./types.ts";

/**
 * How long after a try that failed the next is made, in milliseconds, by how
 * many retries failed before it. The last is every later retry's too.
 */
export const RETRY_BACKOFF_MS: readonly number[] = [
  30_000,    // 30s after the write failed
  60_000,    // 1m
  120_000,   // 2m
  300_000,   // 5m
  600_000,   // 10m, and so on
];

/** The statement that makes the table, under `name`. */
const tableNamed = (name: string): string => `
CREATE TABLE IF NOT EXISTS ${name} (
  peer_fp        TEXT NOT NULL,
  content_hash   TEXT NOT NULL,
  scope          TEXT NOT NULL,
  cert           BLOB NOT NULL,
  sig            BLOB NOT NULL,
  attempts       INTEGER NOT NULL DEFAULT 0,
  next_retry_at  INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  last_attempt_at INTEGER,
  -- The rest of the write the row stands for, each as peer_attestations
  -- names it (ADR-0007 and ADR-0012, amended 2026-12-24). A table made
  -- before one of them gains it when the store starts (TrustStore's
  -- initSchema), where a row enqueued before holds what that says of it.
  request_hash   TEXT,
  content_type   TEXT NOT NULL,
  bead_id        TEXT,
  origins        TEXT,
  prev_peer_ref  TEXT,
  -- A write is one request's, of one content: a request may make several, and
  -- two requests may be answered with the same bytes (tellApartByRequest).
  PRIMARY KEY (peer_fp, content_hash, sig)
);`;

/**
 * SQL DDL for the pending_attestations table. Idempotent. The index it drops
 * is one the table had while a row's retries could be spent, and left such a
 * row out.
 */
export const SCHEMA_PENDING_ATTESTATIONS = `${tableNamed("pending_attestations")}
DROP INDEX IF EXISTS pending_attestations_next_retry;
CREATE INDEX IF NOT EXISTS pending_attestations_due
  ON pending_attestations(next_retry_at);
`;

/**
 * The rows one run of a store's alarm takes up. A run that leaves more of
 * them due sets the alarm for at once, so a backlog is worked off a batch a
 * run, each a bounded piece of work.
 */
export const PENDING_BATCH = 32;

/** The columns of a row, in the order every read and the insert name them. */
const ROW_COLUMNS =
  "peer_fp, content_hash, scope, cert, sig, attempts, next_retry_at, " +
  "created_at, last_attempt_at, request_hash, content_type, bead_id, origins, prev_peer_ref";

/** Minimal SQL executor surface — same shape as the other storage helpers. */
export interface SqlExecutor {
  exec(query: string, ...bindings: unknown[]): {
    toArray(): Record<string, unknown>[];
  };
}

export interface PendingAttestation {
  peer_fp:         string;
  content_hash:    string;
  scope:           string;
  cert:            Uint8Array;
  sig:             Uint8Array;
  /** The retries that have failed. The write that failed first is no retry. */
  attempts:        number;
  next_retry_at:   number;
  created_at:      number;
  last_attempt_at: number | null;
  /**
   * SHA-256 (lowercase hex) of the canonical request bytes `sig` signs, or
   * null for a row enqueued before the request was kept.
   */
  request_hash:    Digest | null;
  content_type:    string;
  /** The bead the write attests, or null (`AttestationWrite.beadId`). */
  bead_id:         string | null;
  /** The serialized origin set, or null for a write that claims none. */
  origins:         string | null;
  prev_peer_ref:   string | null;
}

/** When a write is next tried, after a try that failed at `nowMs` and the `attempts` retries that have. */
export function backoffNextRetry(attempts: number, nowMs: number): number {
  return nowMs + (RETRY_BACKOFF_MS[attempts] ?? RETRY_BACKOFF_MS.at(-1)!);
}

/**
 * Give a table its key, where it was made while a peer's writes were told
 * apart by their content alone (ADR-0012, amended 2026-12-27). SQLite changes
 * no table's key, so the rows move to a table that has it, in their order. The
 * store calls this as it starts, in one transaction, once the table has every
 * column, and then runs the schema, which makes the index again.
 */
export function tellApartByRequest(sql: SqlExecutor): void {
  const key = sql.exec("PRAGMA table_info(pending_attestations)").toArray().filter((column) => column["pk"] !== 0);
  if (key.length === 0 || key.some((column) => column["name"] === "sig")) return;
  sql.exec(`${tableNamed("pending_attestations_keyed")}
    INSERT INTO pending_attestations_keyed (${ROW_COLUMNS}) SELECT ${ROW_COLUMNS} FROM pending_attestations ORDER BY rowid;
    DROP TABLE pending_attestations;
    ALTER TABLE pending_attestations_keyed RENAME TO pending_attestations;
  `);
}

/**
 * Make each row whose retries were spent due at `nowMs`. The queue once gave a
 * row five, and wrote the largest number JavaScript holds exactly as the next
 * retry of one whose fifth had failed, a time that never comes. The store
 * calls this as it starts.
 */
export function resumeSpentRows(sql: SqlExecutor, nowMs: number): void {
  sql.exec("UPDATE pending_attestations SET next_retry_at = ? WHERE next_retry_at = ?", nowMs, Number.MAX_SAFE_INTEGER);
}

/**
 * Keep a write in the queue: the object its caller has. One already there
 * keeps its row as it is, the attempts it has counted among it, so a write
 * kept again puts off no retry.
 *
 * `args.nowMs` is the time the first retry counts from.
 */
export function enqueuePending(sql: SqlExecutor, args: AttestationWrite): void {
  sql.exec(
    `INSERT INTO pending_attestations (${ROW_COLUMNS})
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?, ?, ?, ?)
     ON CONFLICT (peer_fp, content_hash, sig) DO NOTHING`,
    args.peerFingerprint,
    args.contentHash,
    args.scope,
    args.cert,
    args.sig,
    backoffNextRetry(0, args.nowMs),
    args.nowMs,
    args.requestHash,
    args.contentType,
    args.beadId ?? null,
    args.origins ?? null,
    args.prevPeerRef,
  );
}

/**
 * The rows whose retry is due at `nowMs`, the one due longest first, up to
 * `limit`. Rows due at one time come in the order they were handed over, so
 * what a call asked is tried before what it was answered.
 */
export function dueRetries(
  sql: SqlExecutor,
  nowMs: number,
  limit: number,
): PendingAttestation[] {
  const rows = sql
    .exec(
      `SELECT ${ROW_COLUMNS}
         FROM pending_attestations
        WHERE next_retry_at <= ?
     ORDER BY next_retry_at ASC, rowid ASC
        LIMIT ?`,
      nowMs,
      limit,
    )
    .toArray();
  return rows.map(rowToPending);
}

/** When the soonest retry is due, or null when the queue is empty. */
export function earliestRetryAt(sql: SqlExecutor): number | null {
  const rows = sql
    .exec("SELECT min(next_retry_at) AS at FROM pending_attestations")
    .toArray();
  return (rows[0]?.["at"] as number | null | undefined) ?? null;
}

/** The write a row stands for, made at `nowMs`: the row it lands as is dated so. */
export function writeOf(row: PendingAttestation, nowMs: number): AttestationWrite {
  return {
    peerFingerprint: row.peer_fp,
    contentHash:     row.content_hash,
    contentType:     row.content_type,
    scope:           row.scope,
    cert:            row.cert,
    sig:             row.sig,
    requestHash:     row.request_hash,
    beadId:          row.bead_id,
    origins:         row.origins,
    prevPeerRef:     row.prev_peer_ref,
    nowMs,
  };
}

/**
 * Give a write its row in its peer's chain, and delete the row that waited
 * for it here, if one did: one step, a first try's as a retry's, which its
 * caller runs in a transaction (`TrustStore.applyAttestation` and its alarm),
 * so the head it reads is the head its row follows and a failure writes
 * nothing.
 *
 * It asks first whether the write has landed (`attestationOfWrite`): a try
 * whose answer never reached its caller left its row in the chain. Then it
 * writes no other, so a request's write makes one row however often it is
 * made. Answers that row.
 */
export function landAttestation(sql: SqlExecutor, write: AttestationWrite): PeerAttestation {
  const row = attestationOfWrite(sql, write.peerFingerprint, write.contentHash, write.sig)
    ?? appendAttestation(sql, write);
  commitPending(sql, write);
  return row;
}

/**
 * Delete the row of a write that has been made. Another request's row of the
 * same content stays.
 */
export function commitPending(
  sql: SqlExecutor,
  made: Pick<AttestationWrite, "peerFingerprint" | "contentHash" | "sig">,
): void {
  sql.exec(
    "DELETE FROM pending_attestations WHERE peer_fp = ? AND content_hash = ? AND sig = ?",
    made.peerFingerprint,
    made.contentHash,
    made.sig,
  );
}

/**
 * Count a retry of `row`'s that failed at `nowMs`, and set the next one by the
 * backoff schedule. A row that has left the queue since it was read stays out
 * of it.
 */
export function recordFailedAttempt(sql: SqlExecutor, row: PendingAttestation, nowMs: number): void {
  const attempts = row.attempts + 1;
  sql.exec(
    `UPDATE pending_attestations
        SET attempts = ?,
            next_retry_at = ?,
            last_attempt_at = ?
      WHERE peer_fp = ? AND content_hash = ? AND sig = ?`,
    attempts,
    backoffNextRetry(attempts, nowMs),
    nowMs,
    row.peer_fp,
    row.content_hash,
    row.sig,
  );
}

/**
 * List all pending rows for a single peer (used by the disclosure
 * endpoint to surface PENDING vs GAP vs COMPLETE state), in the order they
 * were handed over: by time, and by row where one time is two writes'.
 */
export function listPendingForPeer(
  sql: SqlExecutor,
  peerFp: string,
): PendingAttestation[] {
  const rows = sql
    .exec(
      `SELECT ${ROW_COLUMNS}
         FROM pending_attestations
        WHERE peer_fp = ?
     ORDER BY created_at ASC, rowid ASC`,
      peerFp,
    )
    .toArray();
  return rows.map(rowToPending);
}

// ── helpers ──────────────────────────────────────────────────────────────

function rowToPending(r: Record<string, unknown>): PendingAttestation {
  return {
    peer_fp:         r["peer_fp"]         as string,
    content_hash:    r["content_hash"]    as string,
    scope:           r["scope"]           as string,
    cert:            r["cert"]            as Uint8Array,
    sig:             r["sig"]             as Uint8Array,
    attempts:        r["attempts"]        as number,
    next_retry_at:   r["next_retry_at"]   as number,
    created_at:      r["created_at"]      as number,
    last_attempt_at: (r["last_attempt_at"] as number | null) ?? null,
    // Every read names each column (ROW_COLUMNS), so a value is the
    // column's or NULL, never absent.
    request_hash:    r["request_hash"]    as Digest | null,
    content_type:    r["content_type"]    as string,
    bead_id:         r["bead_id"]         as string | null,
    origins:         r["origins"]         as string | null,
    prev_peer_ref:   r["prev_peer_ref"]   as string | null,
  };
}
