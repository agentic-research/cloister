// SPDX-License-Identifier: AGPL-3.0-or-later
//
// peer_attestations — per-(peer, seq) bilateral chain entry written on
// state-boundary mutations.
//
// Per ADR-0007 amendment 2026-05-08 + ADR-0012 (the BeadStore/TrustStore
// split). The table lives in TrustStore (singleton per cluster), NOT in
// BeadStore (per-repo). Cross-DO consistency between bead state and
// attestation state is via ADR-0003 content-addressed handoff:
//
//   1. bead_create writes canonical bytes to BlobStore (CAS; idempotent)
//   2. BlobStore returns digest
//   3. BeadStore stages the bead, which references the      (per-repo, ACID)
//      digest, with the attestation it is owed
//   4. TrustStore writes peer_attestations row referencing  (singleton, ACID)
//      the same digest
//   5. BeadStore shows the bead                             (per-repo, ACID)
//
// A call of a tool the `/mcp` route attests has two rows, whoever's the store
// the tool writes to: what the call asked, written before the tool is asked,
// and what it was answered, written before the client is
// (src/routes/attested-call.ts; ADR-0012, amended 2026-12-27). BlobStore holds
// the content of each first, as in step 1.
//
// A write the chain does not take in step 4 waits in pending_attestations
// (src/storage/pending-attestations.ts), and TrustStore's alarm tries it on
// a backoff schedule until it lands (ADR-0012, amended 2026-12-24 and twice
// 2026-12-26). Three states for a peer's chain:
//
//   COMPLETE — every state-write has a peer_attestations row
//   PENDING  — pending_attestations row awaiting its retry
//   GAP      — neither — real misbehavior or unrecoverable failure
//
// Schema invariants:
//   - PRIMARY KEY (peer_fingerprint, seq) — sequence is per-peer monotonic
//   - prev_self_ref points at the previous row's content_hash (chain self)
//   - a row follows its peer's last one in both, and never changes: the
//     store computes them in the step that writes the row
//     (`appendAttestation`), and the table refuses a statement that would
//     break the chain (ADR-0012, amended 2026-12-24)
//   - prev_peer_ref points at the peer-side counterpart digest (cross-chain)
//   - cert + sig are stored in raw DER/bytes form so a holder of a
//     disclosure page and the master key re-verifies them offline
//   - request_hash names the request sig signs, whose bytes BlobStore
//     holds, so a verifier has what the signature covers (ADR-0007,
//     amended 2026-12-24)

import type { Digest } from "./types.ts";

/** SQL DDL — idempotent via CREATE IF NOT EXISTS. */
export const SCHEMA_PEER_ATTESTATIONS = `
CREATE TABLE IF NOT EXISTS peer_attestations (
  peer_fingerprint TEXT NOT NULL,
  seq              INTEGER NOT NULL,
  prev_self_ref    TEXT,
  prev_peer_ref    TEXT,
  content_hash     TEXT NOT NULL,
  content_type     TEXT NOT NULL,
  scope            TEXT NOT NULL,
  cert             BLOB NOT NULL,
  sig              BLOB NOT NULL,
  created_at       INTEGER NOT NULL,
  -- bead_id: the bead the row is about (cloister-c8b907 sub-bead 1; ADR-0033
  -- D5, amended 2026-06-24, and ADR-0012, amended 2026-12-27). A bead rosary
  -- keeps has no digest there that a row here could name, so the audit of a
  -- bead (threat model §13.4) reads the rows that name it by its id, whichever
  -- store holds it. NULL for a row that names none: one written before the
  -- column, the row of what a call asked, and the row of an answer that names
  -- no bead.
  bead_id          TEXT,
  -- origins: ADR-0065 phase 1 (cloister-16f81c). Serialized origin set for
  -- the attested content — the sources it derives from, each naming the
  -- authority that vouches for it. Lives HERE and not in the bead's canonical
  -- bytes, so content_hash is unchanged for every bead written before this
  -- column, and so two peers claiming different provenance for byte-identical
  -- content produce two attestations rather than colliding into one.
  -- NULL means the row makes no provenance claim and derives origin-unknown;
  -- absence must never read as vouched.
  origins          TEXT,
  -- request_hash: ADR-0007, amended 2026-12-24. The SHA-256 (lowercase hex)
  -- of the canonical request bytes the lease check verified, the bytes sig
  -- signs (interlace-spec 0.1.0 §3.2), which BlobStore holds under it. The
  -- receipt for that request commits to the same digest (RECEIPTS.md §5).
  -- NULL for a row written before the column, which kept no request.
  request_hash     TEXT,
  PRIMARY KEY (peer_fingerprint, seq)
);
CREATE INDEX IF NOT EXISTS peer_attestations_content
  ON peer_attestations(peer_fingerprint, content_hash);
-- Non-unique index — a bead may in principle have multiple attestations
-- across retries / recoveries. Single-attestation-per-bead is the common
-- case but not an invariant.
CREATE INDEX IF NOT EXISTS peer_attestations_bead_id
  ON peer_attestations(bead_id) WHERE bead_id IS NOT NULL;
-- The chain's rule, held by the table (interlace-spec 0.1.0 §4.2; ADR-0012,
-- amended 2026-12-24). A row added is its peer's next: its seq is one more
-- than the last row's, and its prev_self_ref is that row's content_hash. A
-- peer's first row is seq 1 and links to none. A row the table holds never
-- changes. A statement that would break either fails, and writes nothing.
CREATE TRIGGER IF NOT EXISTS peer_attestations_follow_the_last
  BEFORE INSERT ON peer_attestations
BEGIN
  SELECT RAISE(ABORT, 'peer_attestations: seq does not follow the peer''s last row')
   WHERE NEW.seq IS NOT (
     SELECT coalesce(max(seq), 0) + 1 FROM peer_attestations
      WHERE peer_fingerprint = NEW.peer_fingerprint);
  SELECT RAISE(ABORT, 'peer_attestations: prev_self_ref is not the content_hash of the peer''s last row')
   WHERE NEW.prev_self_ref IS NOT (
     SELECT content_hash FROM peer_attestations
      WHERE peer_fingerprint = NEW.peer_fingerprint
      ORDER BY seq DESC LIMIT 1);
END;
CREATE TRIGGER IF NOT EXISTS peer_attestations_never_change
  BEFORE UPDATE ON peer_attestations
BEGIN
  SELECT RAISE(ABORT, 'peer_attestations: a row never changes');
END;
`;

/** The columns of a row, in the order every read of one selects them. */
const ROW_COLUMNS =
  "peer_fingerprint, seq, prev_self_ref, prev_peer_ref, content_hash, " +
  "content_type, scope, cert, sig, created_at, bead_id, origins, request_hash";

/** Minimal SQL executor surface. */
export interface SqlExecutor {
  exec(query: string, ...bindings: unknown[]): {
    toArray(): Record<string, unknown>[];
  };
}

export interface PeerAttestation {
  peer_fingerprint: string;
  seq:              number;
  prev_self_ref:    string | null;
  prev_peer_ref:    string | null;
  content_hash:     string;
  content_type:     string;
  scope:            string;
  cert:             Uint8Array;
  sig:              Uint8Array;
  created_at:       number;
  /**
   * The id of the bead the row is about. Null for a row that names none: one
   * written before the column (`cloister-c8b907` sub-bead 1), the row of what
   * a call asked, and the row of an answer that names no bead (ADR-0012,
   * amended 2026-12-27).
   */
  bead_id:          string | null;
  /** Serialized origin set, or null for a row making no provenance claim. */
  origins:          string | null;
  /**
   * SHA-256 (lowercase hex) of the canonical request bytes `sig` signs, which
   * BlobStore holds under it. Null for a row written before the request was
   * kept (ADR-0007, amended 2026-12-24).
   */
  request_hash:     Digest | null;
}

/** Read the most-recent attestation for a peer, or null if none exist. */
export function lastAttestationForPeer(
  sql: SqlExecutor,
  peerFingerprint: string,
): PeerAttestation | null {
  const rows = sql
    .exec(
      `SELECT ${ROW_COLUMNS}
         FROM peer_attestations
        WHERE peer_fingerprint = ?
     ORDER BY seq DESC
        LIMIT 1`,
      peerFingerprint,
    )
    .toArray();
  return rows[0] ? rowToAttestation(rows[0]) : null;
}

/**
 * The rows about one bead, by its id: the §13.4 audit of the bead, whichever
 * store holds it (cloister-c8b907 / ADR-0033 D5 amendment). They are the rows
 * of the writes the gateway attested that name it, its creation and each
 * change, by created_at ascending, and by seq where a time is shared, so one
 * peer's come in the order its chain has them. None where no attested write
 * names it: one made without the gateway, or by a tool its route does not
 * attest, or before the column was.
 *
 * `peer_attestations_bead_id` partial index covers this query.
 */
export function attestationsForBead(
  sql: SqlExecutor,
  beadId: string,
): PeerAttestation[] {
  const rows = sql
    .exec(
      `SELECT ${ROW_COLUMNS}
         FROM peer_attestations
        WHERE bead_id = ?
     ORDER BY created_at ASC, seq ASC`,
      beadId,
    )
    .toArray();
  return rows.map((r) => rowToAttestation(r));
}

/**
 * A state-boundary write, as its caller hands it to the chain: the same type
 * here, on the TrustStore's RPC method (`TrustStore.applyAttestation`), and in
 * a pending row (pending-attestations.ts), so a caller of the stub and the
 * row it writes cannot disagree.
 *
 * It says nothing of the row's place in its peer's chain. That depends on the
 * order rows land in, so the store reads it in the step that writes the row
 * (`appendAttestation`).
 */
export interface AttestationWrite {
  peerFingerprint: string;
  /** sha256 hex of the canonical bead bytes (via BlobStore). */
  contentHash:     string;
  contentType:     string;
  scope:           string;
  /** Cert DER from the verified lease envelope. */
  cert:            Uint8Array;
  /**
   * The lease's signature: Ed25519 over the canonical request bytes the
   * lease check verified (interlace-spec 0.1.0 §3.2), under the key `cert`
   * binds. `requestHash` names those bytes.
   */
  sig:             Uint8Array;
  /**
   * SHA-256 (lowercase hex) of the canonical request bytes `sig` signs, which
   * the caller has put in BlobStore under it. Null where no request was
   * kept: the retry of a pending attestation enqueued before one was
   * (ADR-0007, amended 2026-12-24). Every caller states which.
   */
  requestHash:     Digest | null;
  /** Cross-chain ref to the peer-side counterpart, or null at genesis. */
  prevPeerRef:     string | null;
  /** Server-side timestamp (Unix ms). */
  nowMs:           number;
  /**
   * The id of the bead the write is about (cloister-c8b907 sub-bead 1): the
   * one the bead-create orchestrator made
   * (`src/routes/bead-create-orchestrator.ts`), or the one an attested call's
   * answer names (`src/routes/attested-call.ts`). Null or absent where the
   * write names none.
   */
  beadId?:         string | null;
  /**
   * Serialized origin set for the attested content (ADR-0065 phase 1).
   * Serialized by `src/wire/origin.ts`, for a bead and for an attested
   * call's answer; null/undefined for writes that make no provenance claim,
   * which derive origin-unknown.
   *
   * On the ATTESTATION, deliberately not in the bead's canonical bytes. Two
   * consequences, both wanted: `content_hash` is unchanged, so every bead
   * written before this field still digests identically; and two peers may
   * claim different provenance for byte-identical content, which produces
   * two attestations rather than one — the correct outcome, since the §13.4
   * audit should record both claims and who made each.
   *
   * Stored verbatim — this layer does not derive confidence from it, because
   * `deriveConfidence` is the only thing that may, and it needs the
   * EVALUATOR's trust set, which a storage write does not have.
   */
  origins?:        string | null;
}

/**
 * Append a write to its peer's chain and return the row it wrote: the one
 * after the peer's last row as this reads it. Every row of the chain is
 * written here. The read and the write are one synchronous step, which no
 * other call to the store runs between, so each row follows the one before
 * it whatever landed since the write was first made, and the chain has no
 * fork and no gap (ADR-0012, amended 2026-12-24).
 *
 * The caller has verified the lease the write's cert, scope and sig are of,
 * and put the bytes its digests name in BlobStore.
 *
 * Two requests that attest the same content are two rows, at two seqs:
 * each state-boundary observation is its own row even if the underlying
 * content didn't change. ONE write makes one row, of the writes a request
 * makes: its caller asks first whether the chain has it (`landAttestation`,
 * pending-attestations.ts), and this does not.
 */
export function appendAttestation(sql: SqlExecutor, write: AttestationWrite): PeerAttestation {
  const head = lastAttestationForPeer(sql, write.peerFingerprint);
  const row: PeerAttestation = {
    peer_fingerprint: write.peerFingerprint,
    seq:              (head?.seq ?? 0) + 1,
    prev_self_ref:    head?.content_hash ?? null,
    prev_peer_ref:    write.prevPeerRef,
    content_hash:     write.contentHash,
    content_type:     write.contentType,
    scope:            write.scope,
    cert:             write.cert,
    sig:              write.sig,
    created_at:       write.nowMs,
    bead_id:          write.beadId ?? null,
    origins:          write.origins ?? null,
    request_hash:     write.requestHash,
  };
  sql.exec(
    `INSERT INTO peer_attestations (${ROW_COLUMNS})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.peer_fingerprint,
    row.seq,
    row.prev_self_ref,
    row.prev_peer_ref,
    row.content_hash,
    row.content_type,
    row.scope,
    row.cert,
    row.sig,
    row.created_at,
    row.bead_id,
    row.origins,
    row.request_hash,
  );
  return row;
}

/**
 * List all attestations for a peer, ordered by seq ASC. Used by the
 * disclosure endpoint (bdef0c) to return a peer's chain from genesis
 * forward.
 */
export function listAttestationsForPeer(
  sql: SqlExecutor,
  peerFingerprint: string,
  options: { fromSeq?: number; limit?: number } = {},
): PeerAttestation[] {
  const fromSeq = options.fromSeq ?? 0;
  const limit = options.limit ?? 1000;
  const rows = sql
    .exec(
      `SELECT ${ROW_COLUMNS}
         FROM peer_attestations
        WHERE peer_fingerprint = ? AND seq >= ?
     ORDER BY seq ASC
        LIMIT ?`,
      peerFingerprint,
      fromSeq,
      limit,
    )
    .toArray();
  return rows.map(rowToAttestation);
}

/**
 * The row one write made in its peer's chain, or null when the chain has
 * none: the row of its peer, its content and its request's signature, which
 * is over that request alone, its nonce and its time among the bytes signed.
 * A write asks before it is made (`landAttestation`,
 * pending-attestations.ts), so one whose answer was lost is not made twice.
 */
export function attestationOfWrite(
  sql: SqlExecutor,
  peerFingerprint: string,
  contentHash: string,
  sig: Uint8Array,
): PeerAttestation | null {
  const rows = sql
    .exec(
      `SELECT ${ROW_COLUMNS}
         FROM peer_attestations
        WHERE peer_fingerprint = ? AND content_hash = ? AND sig = ?
        LIMIT 1`,
      peerFingerprint,
      contentHash,
      sig,
    )
    .toArray();
  return rows[0] ? rowToAttestation(rows[0]) : null;
}

// ── helpers ──────────────────────────────────────────────────────────────

function rowToAttestation(r: Record<string, unknown>): PeerAttestation {
  return {
    peer_fingerprint: r["peer_fingerprint"] as string,
    seq:              r["seq"]              as number,
    prev_self_ref:    (r["prev_self_ref"]   as string | null) ?? null,
    prev_peer_ref:    (r["prev_peer_ref"]   as string | null) ?? null,
    // Absent column (a row read through a pre-migration path) and NULL both
    // land as null, which `deriveConfidence` reads as "unknown". That is the
    // fail-closed direction: absence must never read as vouched.
    origins:          (r["origins"]         as string | null) ?? null,
    content_hash:     r["content_hash"]     as string,
    content_type:     r["content_type"]     as string,
    scope:            r["scope"]            as string,
    cert:             r["cert"]             as Uint8Array,
    sig:              r["sig"]              as Uint8Array,
    created_at:       r["created_at"]       as number,
    // bead_id: nullable per cloister-c8b907 sub-bead 1. Old rows
    // pre-migration return undefined → coerce to null. Newer rows
    // carry the bead_id of their write (`AttestationWrite.beadId`).
    bead_id:          (r["bead_id"]         as string | null | undefined) ?? null,
    // request_hash: NULL on a row written before the column (ADR-0007,
    // amended 2026-12-24), which the disclosure page says of it. Every read
    // names the column (ROW_COLUMNS), so the value is text or NULL.
    request_hash:     r["request_hash"]     as Digest | null,
  };
}
