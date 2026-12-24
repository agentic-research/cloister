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
//   3. BeadStore writes bead row referencing digest         (per-repo, ACID)
//   4. TrustStore writes peer_attestations row referencing  (singleton, ACID)
//      the same digest
//
// On step-4 failure the caller enqueues the write into pending_attestations
// (src/storage/pending-attestations.ts), and TrustStore's alarm lands it on
// a backoff schedule (ADR-0012, amended 2026-12-24). Three states for a
// peer's chain:
//
//   COMPLETE — every state-write has a peer_attestations row
//   PENDING  — pending_attestations row awaiting retry (maybe exhausted)
//   GAP      — neither — real misbehavior or unrecoverable failure
//
// Schema invariants:
//   - PRIMARY KEY (peer_fingerprint, seq) — sequence is per-peer monotonic
//   - prev_self_ref points at the previous row's content_hash (chain self)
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
  -- bead_id: cloister-c8b907 sub-bead 1 / ADR-0033 D5 amendment 2026-06-24.
  -- After BeadStore-DO deprecation the §13.4 audit chain reconstitutes via
  -- a JOIN through this column: each attestation row knows which bead row
  -- it audits, even when the bead row lives in rsry/bd's Dolt (which
  -- doesn't carry content_hash). NULL is valid for pre-migration rows AND
  -- for attestations that aren't bead-create (e.g. future state-boundary
  -- writes against other DO state).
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
   * Cross-table link to the bead row this attestation audits. NULL means
   * either (a) pre-migration row that predates `cloister-c8b907 sub-bead 1`,
   * or (b) an attestation against state OTHER than a bead (future
   * state-boundary writes — none today). cloister-c8b907 / ADR-0033 D5
   * amendment 2026-06-24.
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

/**
 * Result of `applyAttestation`. Returned (not thrown) so the failure mode
 * crosses workerd RPC boundaries cleanly. The integrity-failure path is
 * defense-in-depth — it should NEVER fire under correct caller behavior,
 * but when it does fire it must be observable as a value, not a hidden
 * unhandled rejection in the test reporter.
 *
 * - `ok: true`  — INSERT happened; row is the new chain entry.
 * - `ok: false, error: "prev_self_ref_mismatch"` — caller's claimed
 *   prev_self_ref didn't match the actual chain head. `expected` is
 *   what the chain says; `got` is what the caller supplied. No row was
 *   written.
 */
export type ApplyAttestationResult =
  | { ok: true;  seq: number; row: PeerAttestation }
  | {
      ok: false;
      error: "prev_self_ref_mismatch";
      message: string;
      expected: string | null;
      got: string | null;
    };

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
 * Look up attestations by bead_id — the §13.4 audit query post-BeadStore-DO
 * deprecation (cloister-c8b907 / ADR-0033 D5 amendment). Returns all
 * attestation rows whose bead_id matches, ordered by created_at ASC. Empty
 * list means either the bead has no attestation (created via direct rsry
 * bypass, no orchestrator) or no rows match (the bead doesn't exist or
 * was created pre-migration).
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
     ORDER BY created_at ASC`,
      beadId,
    )
    .toArray();
  return rows.map((r) => rowToAttestation(r));
}

/**
 * What one attestation row is written from: the same type here and on the
 * TrustStore's RPC method (`TrustStore.applyAttestation`), which passes it
 * through, so a caller of the stub and the row it writes cannot disagree.
 */
export interface ApplyAttestationArgs {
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
  /** Caller's claim about the peer's previous chain head. */
  prevSelfRef:     string | null;
  /** Cross-chain ref to the peer-side counterpart, or null at genesis. */
  prevPeerRef:     string | null;
  /** Server-side timestamp (Unix ms). */
  nowMs:           number;
  /**
   * Optional bead_id linking this attestation to a specific bead row
   * (cloister-c8b907 sub-bead 1). The bead-create orchestrator
   * (`src/routes/bead-create-orchestrator.ts`) passes the id step 2 returns
   * for the row it wrote. After BeadStore-DO deprecation the §13.4 chain
   * reconstitutes via this link: the bead row in rsry/bd lacks
   * content_hash, and the join recovers it from the attestation row.
   * Future state-boundary writes against non-bead state leave this null.
   */
  beadId?:         string | null;
  /**
   * Serialized origin set for the attested content (ADR-0065 phase 1).
   * Built by the bead-create orchestrator via `src/wire/origin.ts`;
   * null/undefined for writes that make no provenance claim, which derive
   * origin-unknown.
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
 * A write, but for its link to the chain's head: what the chain's writer
 * reads the head for (`appendAttestation`), and what a pending row holds
 * (pending-attestations.ts).
 */
export type AttestationWrite = Omit<ApplyAttestationArgs, "prevSelfRef">;

/**
 * Append one peer_attestations row for a state-boundary write whose caller
 * names the row before it.
 *
 * The caller already verified the cert + extracted scope + computed
 * content_hash via the cross-DO handoff (BlobStore-CAS step). This
 * helper:
 *   1. Looks up the peer's previous chain head
 *   2. Validates that caller-supplied prev_self_ref matches it, and on a
 *      mismatch returns it and writes no row, so the chain never forks
 *   3. Appends the new row (`appendAttestation`)
 *
 * Two requests that attest the same content are two rows, at two seqs:
 * each state-boundary observation is its own row even if the underlying
 * content didn't change. The retry of ONE request asks first whether its
 * row is in the chain (`attestationOfRequest`), and this helper does not.
 */
export function applyAttestation(
  sql: SqlExecutor,
  args: ApplyAttestationArgs,
): ApplyAttestationResult {
  const expectedPrevSelfRef = lastAttestationForPeer(sql, args.peerFingerprint)?.content_hash ?? null;
  if (args.prevSelfRef !== expectedPrevSelfRef) {
    return {
      ok: false,
      error: "prev_self_ref_mismatch",
      message:
        `prev_self_ref mismatch for peer ${args.peerFingerprint}: ` +
        `expected ${expectedPrevSelfRef ?? "(genesis)"}, got ${args.prevSelfRef ?? "(genesis)"}`,
      expected: expectedPrevSelfRef,
      got:      args.prevSelfRef,
    };
  }
  const row = appendAttestation(sql, args);
  return { ok: true, seq: row.seq, row };
}

/**
 * Append a write to its peer's chain, after the head as this reads it: the
 * row links to the one before it whatever has landed since the write was
 * first made, so a chain written through this has no fork and no gap.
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
 * Whether the chain holds the row one request wrote: its peer, its content
 * and its signature, which is over that request alone, its nonce and its
 * time among the bytes signed. A retry asks before it writes
 * (`landPending`, pending-attestations.ts), so a write whose answer was
 * lost is not written twice.
 */
export function attestationOfRequest(
  sql: SqlExecutor,
  peerFingerprint: string,
  contentHash: string,
  sig: Uint8Array,
): boolean {
  const rows = sql
    .exec(
      `SELECT 1 FROM peer_attestations
        WHERE peer_fingerprint = ? AND content_hash = ? AND sig = ?
        LIMIT 1`,
      peerFingerprint,
      contentHash,
      sig,
    )
    .toArray();
  return rows.length > 0;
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
    // carry the bead_id from `applyAttestation.args.beadId`.
    bead_id:          (r["bead_id"]         as string | null | undefined) ?? null,
    // request_hash: NULL on a row written before the column (ADR-0007,
    // amended 2026-12-24), which the disclosure page says of it. Every read
    // names the column (ROW_COLUMNS), so the value is text or NULL.
    request_hash:     r["request_hash"]     as Digest | null,
  };
}
