// SPDX-License-Identifier: AGPL-3.0-or-later
//
// pending_attestations — the attestation writes that did not land on their
// first try, kept until they do (ADR-0012, amended 2026-12-24; threat model
// §8). The table lives in TrustStore beside `peer_attestations`, the chain it
// feeds, so a retry is one store's transaction, and the disclosure page tells
// three states of a peer's chain apart:
//
//   COMPLETE  every state-boundary write has a peer_attestations row
//   PENDING   a row here awaits its retry, or has spent its retries
//   GAP       neither row exists
//
// A row holds the whole write it stands for (`AttestationWrite`), and nothing
// of where the write goes in its peer's chain. That depends on the order rows
// land in, so a retry reads the chain's last row in the step that writes its
// own (`landPending`), as a first attempt does (`appendAttestation`): a link
// kept from the first attempt would name a row another write has since
// followed. The lease counter computes its step the same way
// (`computeNextLeaseStep`, peer-lease-counters.ts). Don't add a
// `prev_self_ref` column here.
//
// TrustStore's alarm is the queue's pump (`TrustStore.alarm`). A retry that
// fails is made again on the schedule below, and a row whose retries are
// spent stays, for the page to show as exhausted.

import { appendAttestation, attestationOfRequest, type AttestationWrite } from "./peer-attestations.ts";
import type { Digest } from "./types.ts";

/** Hard-coded backoff schedule (milliseconds). Index = attempt count. */
export const RETRY_BACKOFF_MS: readonly number[] = [
  30_000,    // 30s after first failure
  60_000,    // 1m
  120_000,   // 2m
  300_000,   // 5m
  600_000,   // 10m
];

/** Max retry attempts. After this the row stays pending, and nothing retries it. */
export const MAX_RETRY_ATTEMPTS = RETRY_BACKOFF_MS.length;

/** SQL DDL for the pending_attestations table. Idempotent. */
export const SCHEMA_PENDING_ATTESTATIONS = `
CREATE TABLE IF NOT EXISTS pending_attestations (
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
  PRIMARY KEY (peer_fp, content_hash)
);
CREATE INDEX IF NOT EXISTS pending_attestations_next_retry
  ON pending_attestations(next_retry_at)
  WHERE attempts < ${MAX_RETRY_ATTEMPTS};
`;

/** The columns of a row, in the order every read and the insert name them. */
const ROW_COLUMNS =
  "peer_fp, content_hash, scope, cert, sig, attempts, next_retry_at, " +
  "created_at, last_attempt_at, request_hash, content_type, bead_id, origins, prev_peer_ref";

/**
 * A row whose retries are not spent: the condition the index above is
 * declared with, written as it is there so that SQLite reads by the index.
 */
const AWAITS_RETRY = `attempts < ${MAX_RETRY_ATTEMPTS}`;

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

/**
 * Compute the next-retry timestamp from the current attempt count.
 * Returns `null` once we've exhausted MAX_RETRY_ATTEMPTS — caller is
 * expected to keep the row but stop scheduling retries.
 */
export function backoffNextRetry(attempts: number, nowMs: number): number | null {
  if (attempts >= MAX_RETRY_ATTEMPTS) return null;
  return nowMs + RETRY_BACKOFF_MS[attempts]!;
}

/**
 * Enqueue a write that failed, for retry: the object its caller wrote from.
 * Idempotent on (peer_fp, content_hash) — re-enqueueing the same logical
 * write doesn't reset the attempts counter (so a retry storm can't paper
 * over a failure).
 *
 * `args.nowMs` is when the write failed, and the first retry counts from it.
 */
export function enqueuePending(
  sql: SqlExecutor,
  args: AttestationWrite,
): { enqueued: boolean } {
  // ON CONFLICT DO NOTHING: a pending row for this (peer_fp, content_hash)
  // keeps its state, the attempts it has counted among it.
  const rows = sql
    .exec(
      `INSERT INTO pending_attestations (${ROW_COLUMNS})
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?, ?, ?, ?)
       ON CONFLICT (peer_fp, content_hash) DO NOTHING
       RETURNING peer_fp`,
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
    )
    .toArray();
  return { enqueued: rows.length === 1 };
}

/**
 * The rows whose retry is due at `nowMs`, the one due longest first, up to
 * `limit`. A row whose retries are spent is never due.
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
        WHERE next_retry_at <= ? AND ${AWAITS_RETRY}
     ORDER BY next_retry_at ASC
        LIMIT ?`,
      nowMs,
      limit,
    )
    .toArray();
  return rows.map(rowToPending);
}

/** When the soonest retry is due, or null when no row awaits one. */
export function earliestRetryAt(sql: SqlExecutor): number | null {
  const rows = sql
    .exec(`SELECT min(next_retry_at) AS at FROM pending_attestations WHERE ${AWAITS_RETRY}`)
    .toArray();
  return (rows[0]?.["at"] as number | null | undefined) ?? null;
}

/**
 * Write the attestation a pending row stands for, and delete the row: one
 * step, which its caller runs in a transaction (`TrustStore.alarm`), so the
 * head it reads is the head its row follows and a failure writes nothing.
 *
 * It asks first whether the write has landed (`attestationOfRequest`): a
 * first attempt whose answer never reached its caller left its row in the
 * chain and a pending row here. That row is deleted and nothing more is
 * written, so one request makes one row.
 *
 * The row is dated `nowMs`, when it lands, and follows the rows that landed
 * while it waited.
 */
export function landPending(
  sql: SqlExecutor,
  row: PendingAttestation,
  nowMs: number,
): "landed" | "already_landed" {
  const alreadyLanded = attestationOfRequest(sql, row.peer_fp, row.content_hash, row.sig);
  if (!alreadyLanded) {
    appendAttestation(sql, {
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
    });
  }
  commitPending(sql, row.peer_fp, row.content_hash);
  return alreadyLanded ? "already_landed" : "landed";
}

/**
 * Delete a pending row whose attestation is in the chain.
 */
export function commitPending(
  sql: SqlExecutor,
  peerFp: string,
  contentHash: string,
): { deleted: boolean } {
  const rows = sql
    .exec(
      `DELETE FROM pending_attestations
        WHERE peer_fp = ? AND content_hash = ?
        RETURNING peer_fp`,
      peerFp,
      contentHash,
    )
    .toArray();
  return { deleted: rows.length === 1 };
}

/**
 * Record a FAILED retry attempt — increment attempts, push next_retry_at
 * forward by the backoff schedule. If attempts hits MAX_RETRY_ATTEMPTS,
 * `next_retry_at` is set to a sentinel (`Number.MAX_SAFE_INTEGER`) so
 * the row is never due again (`dueRetries`) but stays visible to the
 * disclosure endpoint, as exhausted.
 */
export function recordFailedAttempt(
  sql: SqlExecutor,
  peerFp: string,
  contentHash: string,
  nowMs: number,
): { newAttempts: number; nextRetryAt: number | null } {
  const current = sql
    .exec(
      `SELECT attempts FROM pending_attestations WHERE peer_fp = ? AND content_hash = ?`,
      peerFp,
      contentHash,
    )
    .toArray();
  if (current.length === 0) {
    return { newAttempts: 0, nextRetryAt: null };
  }
  const newAttempts = (current[0]!["attempts"] as number) + 1;
  const next = backoffNextRetry(newAttempts, nowMs);
  const stored = next ?? Number.MAX_SAFE_INTEGER;
  sql.exec(
    `UPDATE pending_attestations
        SET attempts = ?,
            next_retry_at = ?,
            last_attempt_at = ?
      WHERE peer_fp = ? AND content_hash = ?`,
    newAttempts,
    stored,
    nowMs,
    peerFp,
    contentHash,
  );
  return { newAttempts, nextRetryAt: next };
}

/**
 * List all pending rows for a single peer (used by the disclosure
 * endpoint to surface PENDING vs GAP vs COMPLETE state).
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
     ORDER BY created_at ASC`,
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
