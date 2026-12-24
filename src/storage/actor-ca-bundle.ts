// SPDX-License-Identifier: AGPL-3.0-or-later
//
// actor_ca_bundle — archival CA bundle entries for §2.2.2 V-archival
// receipt verification + §2.7 compromise-notice tracking.
//
// Per RECEIPTS.md §2.3: actors retain every per-epoch master pubkey
// indefinitely (or until `ca_decommission_after`), so a verifier can
// resolve historical receipts. The gateway records here the key it signs
// receipts with, at its epoch, before it signs one (`recordEpochKey`;
// ADR-0007, amended 2026-12-24), and the discovery index and
// GET /interlace/ca-bundle[/<epoch>] serve what is recorded.
//
// Compromise notices (§2.7) live in a sibling column on the same
// table: each row may carry a compromise-notice blob signed by the
// NEXT-EPOCH key.
//
// Per ADR-0012 this table lives in TrustStore (singleton).

import { base64UrlEncode } from "../wire/base64.ts";

export const SCHEMA_ACTOR_CA_BUNDLE = `
CREATE TABLE IF NOT EXISTS actor_ca_bundle (
  epoch                   INTEGER PRIMARY KEY,
  signing_key_pubkey_b64u TEXT NOT NULL,
  cert_der_b64u           TEXT,
  issued_at_ms            INTEGER NOT NULL,
  retired_at_ms           INTEGER,
  status                  TEXT NOT NULL CHECK (status IN ('active','retired')),
  compromise_notice_b64u  TEXT,
  external_anchor_uri     TEXT
);
CREATE INDEX IF NOT EXISTS actor_ca_bundle_status
  ON actor_ca_bundle(status, epoch);
`;

export interface SqlExecutor {
  exec(query: string, ...bindings: unknown[]): {
    toArray(): Record<string, unknown>[];
  };
}

export interface ActorCaBundleEntry {
  epoch:                    number;
  signing_key_pubkey_b64u:  string;
  cert_der_b64u:            string | null;
  issued_at_ms:             number;
  retired_at_ms:            number | null;
  status:                   "active" | "retired";
  compromise_notice_b64u:   string | null;
  external_anchor_uri:      string | null;
}

/** A key the gateway signs receipts with, and the epoch its receipts name (RECEIPTS.md §2.1). */
export interface EpochKey {
  /** The epoch, an unsigned integer. */
  readonly epoch:  number;
  /** The raw Ed25519 public key, 32 bytes. */
  readonly pubkey: Uint8Array;
}

/** What `recordEpochKey` did with a key: recorded it, or refused it and why. */
export type EpochKeyRecord =
  | { readonly recorded: true }
  | { readonly recorded: false; readonly refusal: string };

/**
 * Where the gateway records each key it signs receipts with, at its epoch,
 * before it signs with it: the trust store's (`receiptKeyLedger`,
 * src/trust-store.ts), which every isolate of the gateway reads and the
 * discovery index and the CA bundle route serve.
 */
export interface ReceiptKeyLedger {
  record(key: EpochKey): Promise<EpochKeyRecord>;
}

/**
 * Record `key.pubkey` as the key `key.epoch`'s receipts are signed with,
 * before the first one is (ADR-0007, amended 2026-12-24). A verifier finds
 * a receipt's key by its epoch, in the index (RECEIPTS.md §2.2.1 step 7)
 * and the CA bundle (step 8), and an auditor finds a retired epoch's the
 * same way (§2.2.2), so an epoch is recorded with one key and keeps it
 * (§2.3). Refused, with the row left as it was:
 *
 *   - a key at an epoch recorded with another;
 *   - a key whose epoch carries a compromise notice (§2.7), whose receipts
 *     an auditor refuses;
 *   - an epoch older than the newest recorded: step 7 reads the current
 *     epoch and the one before it, so epochs are recorded in order.
 *
 * A key at its epoch, recorded already, is recorded, and nothing is
 * written, whether the epoch is active or retired: a verifier accepts the
 * epoch before the current one (step 7), so a gateway still configured with
 * it signs while a rotation reaches every isolate. A new epoch is the active
 * one from `nowMs`, and the epoch that was active is retired at `nowMs`
 * (§2.3's `status` and retirement time). The caller runs it in one
 * transaction.
 */
export function recordEpochKey(sql: SqlExecutor, key: EpochKey, nowMs: number): EpochKeyRecord {
  const pubkey = base64UrlEncode(key.pubkey);
  const held = getActorCaBundle(sql, key.epoch);
  if (held !== null) {
    if (held.signing_key_pubkey_b64u !== pubkey) {
      return { recorded: false, refusal: `epoch ${key.epoch} is recorded with another key` };
    }
    if (held.compromise_notice_b64u !== null) {
      return { recorded: false, refusal: `epoch ${key.epoch}'s key is compromised: a compromise notice is recorded for it` };
    }
    return { recorded: true };
  }
  const newest = sql.exec(`SELECT MAX(epoch) AS epoch FROM actor_ca_bundle`).toArray()[0]?.["epoch"];
  if (typeof newest === "number" && newest > key.epoch) {
    return { recorded: false, refusal: `epoch ${key.epoch} is older than epoch ${newest}, the newest recorded` };
  }
  sql.exec(
    `UPDATE actor_ca_bundle SET status = 'retired', retired_at_ms = ? WHERE status = 'active'`,
    nowMs,
  );
  sql.exec(
    `INSERT INTO actor_ca_bundle
       (epoch, signing_key_pubkey_b64u, cert_der_b64u, issued_at_ms,
        retired_at_ms, status, compromise_notice_b64u, external_anchor_uri)
     VALUES (?, ?, NULL, ?, NULL, 'active', NULL, NULL)`,
    key.epoch,
    pubkey,
    nowMs,
  );
  return { recorded: true };
}

/** Look up the bundle entry for an epoch. */
export function getActorCaBundle(sql: SqlExecutor, epoch: number): ActorCaBundleEntry | null {
  const rows = sql.exec(
    `SELECT epoch, signing_key_pubkey_b64u, cert_der_b64u, issued_at_ms,
            retired_at_ms, status, compromise_notice_b64u, external_anchor_uri
       FROM actor_ca_bundle
      WHERE epoch = ?
      LIMIT 1`,
    epoch,
  ).toArray();
  if (rows.length === 0) return null;
  return rows[0] as unknown as ActorCaBundleEntry;
}

/**
 * List all epochs in the archive, ordered by epoch DESC (most recent
 * first). Used to synthesize the `.well-known/interlace/index.json`
 * epoch index + the `/interlace/ca-bundle/list` debugging view.
 */
export function listActorCaBundleEpochs(sql: SqlExecutor): ActorCaBundleEntry[] {
  const rows = sql.exec(
    `SELECT epoch, signing_key_pubkey_b64u, cert_der_b64u, issued_at_ms,
            retired_at_ms, status, compromise_notice_b64u, external_anchor_uri
       FROM actor_ca_bundle
   ORDER BY epoch DESC`,
  ).toArray();
  return rows as unknown as ActorCaBundleEntry[];
}

/**
 * Attach a compromise-notice blob to an existing epoch's row. The blob
 * is the base64url-encoded canonical CBOR envelope of the notice (see
 * RECEIPTS.md §2.7). Caller is responsible for verifying the notice's
 * signature was made by the NEXT-epoch key before attaching.
 *
 * Returns true if the row existed and was updated, false otherwise
 * (the epoch's key is recorded first, by `recordEpochKey`).
 */
export function attachCompromiseNotice(
  sql: SqlExecutor,
  compromisedEpoch: number,
  noticeB64u: string,
): boolean {
  // Read the row first so we can detect "no such epoch" — SqlStorage's
  // exec doesn't surface row-count info, so we round-trip via SELECT.
  const existing = getActorCaBundle(sql, compromisedEpoch);
  if (existing === null) return false;
  sql.exec(
    `UPDATE actor_ca_bundle
        SET compromise_notice_b64u = ?
      WHERE epoch = ?`,
    noticeB64u, compromisedEpoch,
  );
  return true;
}
