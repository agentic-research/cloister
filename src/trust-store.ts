// SPDX-License-Identifier: AGPL-3.0-or-later
//
// TrustStore — Durable Object holding cluster-singleton trust state.
//
// Per ADR-0011 + the 2026-05-09 adversarial review of the BeadStore/TrustStore
// split: trust state belongs in a hypervisor-layer DO, separate from the
// per-repo BeadStore (which is bundle-layer per ADR-0011's three-criterion
// test). Trust state is:
//
//   - peer_lease_counters — per-peer hash-chained counter, UPSERT per
//     authenticated request. Captures every authenticated call so spec
//     §13.2 "silence is evidence" holds even on read-only traffic.
//
//   - peer_attestations — per-(actor, peer) chain entries on state-boundary
//     writes, what an attested call asked and was answered among them, and
//     pending_attestations, the writes still to land.
//
//   - accepted_ca_bundles — the newest CA bundle the gateway has accepted
//     from each root, so it takes none older (ADR-0007, amended 2026-12-23).
//
// Keying: SINGLETON per cluster. The DO is reached via
// `env.TRUST_STORE.idFromName("cluster")`. (When ADR-0010 phase 3 ships
// multi-cluster deploys, the key becomes the cluster's actor fingerprint.)
// This is distinct from BeadStore (per-repo, idFromName(repo)).
//
// Cross-DO contract (ADR-0012). A bead lives in BeadStore and its
// attestation here, and workerd's ACID is per DO, so the two are written by
// a content-addressed handoff:
//
//   1. bead_create writes the canonical bead bytes to BlobStore (CAS;
//      idempotent — same bytes → same digest).
//   2. BlobStore returns the digest.
//   3. BeadStore stages the bead, which references the digest, with the
//      attestation it is owed (per-repo DO; ACID).
//   4. TrustStore writes a peer_attestations row referencing the digest
//      (singleton DO; ACID).
//   5. BeadStore shows the bead (per-repo DO; ACID).
//
// A write the chain does not take in step 4 waits in pending_attestations,
// and this object's alarm tries it until it lands. A handoff that ends after
// step 3 is taken up again by BeadStore's (amended 2026-12-24 and twice
// 2026-12-26). So a bead BeadStore shows has one of the two rows here, and
// one with neither is the §13.2 evidence the audit amendment was designed to
// detect.
//
// A call of a tool whose store is another server's is handed over in two
// writes, one before the tool is asked and one before the client is answered
// (src/routes/attested-call.ts; ADR-0012, amended 2026-12-27).

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types.ts";
import { logEvent } from "./obs/log.ts";
import {
  SCHEMA_PEER_LEASE_COUNTERS,
  computeNextLeaseStep,
  readLeaseCounter,
  writeLeaseCounterRow,
  type PeerLeaseCounter,
} from "./storage/peer-lease-counters.ts";
import {
  SCHEMA_SEEN_NONCES,
  SEEN_NONCES_RETENTION_MS,
  pruneSeenNoncesBefore,
  recordSeenNonce as recordSeenNonceHelper,
} from "./storage/seen-nonces.ts";
import { bringAlarmForward, runAlarm } from "./storage/alarm.ts";
import {
  PENDING_BATCH,
  SCHEMA_PENDING_ATTESTATIONS,
  backoffNextRetry,
  dueRetries,
  earliestRetryAt,
  enqueuePending,
  landAttestation,
  listPendingForPeer as listPendingForPeerHelper,
  recordFailedAttempt,
  resumeSpentRows,
  tellApartByRequest,
  writeOf,
  type PendingAttestation,
} from "./storage/pending-attestations.ts";
import {
  SCHEMA_PEER_ATTESTATIONS,
  attestationsForBead as attestationsForBeadHelper,
  listAttestationsForPeer as listAttestationsForPeerHelper,
  type AttestationWrite,
  type PeerAttestation,
} from "./storage/peer-attestations.ts";
import {
  SCHEMA_REGISTRY_TAGS,
  getManifestDigestForTag as getManifestDigestForTagHelper,
  listRepos as listReposHelper,
  listTagsForRepo as listTagsForRepoHelper,
  upsertTag as upsertTagHelper,
} from "./storage/registry-tags.ts";
import {
  SCHEMA_REGISTRY_BLOB_MEMBERSHIP,
  getMembership as getMembershipHelper,
  listNotHeld as listNotHeldHelper,
  recordMembership as recordMembershipHelper,
  listReposWithMembership as listReposWithMembershipHelper,
  type HeldAs,
  type NamedContent,
  type Membership,
  type MembershipKind,
} from "./storage/registry-membership.ts";
import {
  SCHEMA_ACTOR_CA_BUNDLE,
  attachCompromiseNotice as attachCompromiseNoticeHelper,
  getActorCaBundle as getActorCaBundleHelper,
  listActorCaBundleEpochs as listActorCaBundleEpochsHelper,
  recordEpochKey,
  type ActorCaBundleEntry,
  type EpochKeyRecord,
  type ReceiptKeyLedger,
} from "./storage/actor-ca-bundle.ts";
import { SCHEMA_ACCEPTED_CA_BUNDLES, admitAuthorityBundle } from "./storage/accepted-ca-bundles.ts";
import type { BundleLedger, CABundle } from "./storage/ca-bundle-cache.ts";
import { SCHEMA_SEAL_KEY, sealHolds, sealOf } from "./storage/seal-key.ts";
import type { Digest } from "./storage/types.ts";

const SCHEMA = `
${SCHEMA_PEER_LEASE_COUNTERS}
${SCHEMA_SEEN_NONCES}
${SCHEMA_PENDING_ATTESTATIONS}
${SCHEMA_PEER_ATTESTATIONS}
${SCHEMA_REGISTRY_TAGS}
${SCHEMA_REGISTRY_BLOB_MEMBERSHIP}
${SCHEMA_ACTOR_CA_BUNDLE}
${SCHEMA_ACCEPTED_CA_BUNDLES}
${SCHEMA_SEAL_KEY}
`;

/**
 * Add a column to a table an earlier version of this object made without
 * it: a nullable TEXT one, unless `definition` says otherwise. The table's
 * columns are read from SQLite (`PRAGMA table_info`), each time, since an
 * earlier call may have added one. A table the database does not hold yet
 * has no columns to read, and the schema makes it whole. `table`, `column`
 * and `definition` are text this file writes, never a caller's value.
 */
function addColumnWhereMissing(sql: SqlStorage, table: string, column: string, definition = "TEXT"): void {
  const columns = sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray();
  if (columns.length === 0 || columns.some((each) => each.name === column)) return;
  sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/**
 * Drop `peer_receipts`, a table earlier versions of this object made for
 * receipts the gateway would keep: the ones it received as the peer of an
 * upstream that signs them, and the ones it signs itself. A receipt is kept
 * by the peer it is sent to (RECEIPTS.md §2.5), and none is sent to the
 * gateway: its requests to an upstream carry no lease (ADR-0007, amended
 * 2026-12-23). A table that holds a row is left as it is, and the start says
 * so: a receipt is evidence, and a change of schema destroys none. Run each
 * time the object starts, with the schema.
 */
export function retireReceiptTable(sql: SqlStorage): "absent" | "dropped" | "kept" {
  if (sql.exec("PRAGMA table_info(peer_receipts)").toArray().length === 0) return "absent";
  const rows = sql.exec<{ rows: number }>("SELECT count(*) AS rows FROM peer_receipts").one().rows;
  if (rows === 0) {
    // Its indexes go with it.
    sql.exec("DROP TABLE peer_receipts");
    return "dropped";
  }
  logEvent("warn", {
    target: "trust_store", op: "init_schema",
    outcome: "retired_table_kept", table: "peer_receipts", rows,
  });
  return "kept";
}

/**
 * Internal sentinel thrown inside `verifyLeaseAndAdvanceChain`'s
 * `transactionSync` callback to roll back when the nonce was a
 * duplicate (replay attempt). Caught immediately by the surrounding
 * `try/catch` — never escapes the RPC method. Using a sentinel
 * (rather than a real Error subclass) keeps the rollback path free of
 * stack-trace allocation, and the `===` identity check is unambiguous.
 */
const REPLAY_SENTINEL: unique symbol = Symbol("replay-sentinel");

// ── DO alarm cadence (cloister-0719da) ───────────────────────────────────
//
// Runs at least hourly, to sweep the nonce ledger (seen_nonces), the one
// table here kept for a bound rather than for good, and sooner when a
// pending attestation's retry is due first (`nextAlarmAt`).
//
// Hour cadence: frequent enough to keep tables tidy under normal load
// (1000 nonces/min → 60k entries between sweeps, still trivial on SQLite);
// rare enough that the alarm-handler cost is amortized.
//
// How long a nonce is kept, and the bound it is held to, is said beside the
// ledger (SEEN_NONCES_RETENTION_MS, src/storage/seen-nonces.ts).
const ALARM_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The cluster's one TrustStore (ADR-0012), reached by the one name every
 * caller uses. Env types the namespace by this class, so the stub's methods
 * are the class's own: a caller cannot name a method it lacks or pass it the
 * wrong arguments.
 */
export function trustStoreStub(env: Env): DurableObjectStub<TrustStore> {
  return env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
}

/**
 * Hand an attestation to the cluster's TrustStore, and end once it has it
 * (`TrustStore.applyAttestation`). A call that fails is made once more,
 * through a stub got after the failure: one whose object was reset under a
 * call fails every later call on it, and a new one reaches the object as it
 * starts again. The store makes one row of one write however often it is
 * handed over, so this may be called again whatever became of the last call.
 */
export async function attest(env: Env, write: AttestationWrite): Promise<void> {
  try {
    await trustStoreStub(env).applyAttestation(write);
  } catch (error) {
    logEvent("warn", {
      target: "trust_store", op: "attest", outcome: "asked_again",
      peer_fp: write.peerFingerprint, content_hash: write.contentHash, err: error,
    });
    await trustStoreStub(env).applyAttestation(write);
  }
}

/**
 * The cluster's ledger of accepted CA bundles: the TrustStore's
 * (`admitAuthorityBundle`), which every isolate of the gateway reads, so none
 * takes a bundle older than one another has accepted.
 */
export function caBundleLedger(env: Env): BundleLedger {
  return { admit: (anchor, bundle) => trustStoreStub(env).admitAuthorityBundle(anchor, bundle) };
}

/**
 * Where the gateway records the keys it signs receipts with: the
 * TrustStore's (`recordReceiptKey`), whose table the discovery index and
 * GET /interlace/ca-bundle serve (ADR-0007, amended 2026-12-24).
 */
export function receiptKeyLedger(env: Env): ReceiptKeyLedger {
  return { record: (key) => trustStoreStub(env).recordReceiptKey(key.epoch, key.pubkey) };
}

export class TrustStore extends DurableObject<Env> {
  private readonly db: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = ctx.storage.sql;
    this.initSchema();
    // No method runs before the alarm is set (blockConcurrencyWhile): for
    // the next sweep, or sooner for a pending attestation a start finds.
    ctx.blockConcurrencyWhile(() => bringAlarmForward(ctx.storage, this.nextAlarmAt(Date.now())));
  }

  /**
   * When the alarm next has work, seen from `nowMs`: a sweep of the nonce
   * ledger one interval on, or the soonest retry of a pending attestation,
   * whichever comes first. An overdue retry is a time in the past, and an
   * alarm set for one runs at once.
   */
  private nextAlarmAt(nowMs: number): number {
    return Math.min(nowMs + ALARM_INTERVAL_MS, earliestRetryAt(this.db) ?? Infinity);
  }

  /**
   * The store's periodic work (ADR-0012, amended 2026-12-24 and 2026-12-26):
   * sweep the nonce ledger, land the pending attestations that are due, and
   * say when there is more, which the alarm is set for.
   *
   * A sweep that fails is logged and the run goes on: the next run sweeps
   * again. A pending row that fails to land is counted on the row
   * (`landDuePending`). When the count fails too, the work ends there, and a
   * run follows it as one does any that fails (`runAlarm`).
   */
  override alarm(): Promise<void> {
    return runAlarm(this.ctx.storage, "trust_store", (now) => {
      let noncesDeleted = 0;
      try {
        noncesDeleted = this.pruneSeenNonces(now - SEEN_NONCES_RETENTION_MS);
      } catch (e) {
        logEvent("error", {
          target: "trust_store", op: "alarm",
          outcome: "seen_nonces_prune_failed",
          err: e,
        });
      }
      const pending = this.landDuePending(now);
      logEvent("info", {
        target: "trust_store", op: "alarm",
        outcome: "trust_store_alarm_swept",
        seen_nonces_deleted: noncesDeleted,
        pending_landed: pending.landed,
        pending_failed: pending.failed,
      });
      return this.nextAlarmAt(now);
    });
  }

  /**
   * Land each pending attestation that is due at `nowMs`, up to a batch,
   * each in a transaction of its own (`landAttestation`): the chain gains the
   * row and the queue loses it, or neither. One that fails is logged and
   * counted on its row, which sets its next retry, and the rest go on.
   */
  private landDuePending(nowMs: number): Record<"landed" | "failed", number> {
    const counts = { landed: 0, failed: 0 };
    for (const row of dueRetries(this.db, nowMs, PENDING_BATCH)) {
      try {
        this.ctx.storage.transactionSync(() => landAttestation(this.db, writeOf(row, nowMs)));
        counts.landed++;
      } catch (error) {
        logEvent("warn", {
          target: "trust_store", op: "land_pending",
          outcome: "attempt_failed",
          peer_fp: row.peer_fp,
          content_hash: row.content_hash,
          retries_failed: row.attempts + 1,
          err: error,
        });
        recordFailedAttempt(this.db, row, nowMs);
        counts.failed++;
      }
    }
    return counts;
  }

  private initSchema(): void {
    // `CREATE TABLE IF NOT EXISTS` adds no column to a table an earlier
    // version made, so each column added since is added first, where the
    // table lacks it (`addColumnWhereMissing`): the schema's statements name
    // the columns (the index over `bead_id`), so they run after. NULL is
    // what a row written before a column means, never a gap to backfill:
    //
    //   - bead_id (cloister-c8b907 sub-bead 1): the bead a row audits.
    //   - origins (ADR-0065 phase 1, cloister-16f81c): a row written before
    //     made no provenance claim, which `deriveConfidence` reads NULL as
    //     ("unknown"). Backfilling it would manufacture a claim nobody made.
    //   - request_hash (ADR-0007, amended 2026-12-24), on both tables: a
    //     row written before kept no request, and the disclosure page says
    //     so of it.
    //   - media_type (ADR-0029, amended 2026-12-24): what a repository's
    //     manifest was pushed as, which the registry did not keep.
    //   - ephemeral_pubkey (ADR-0007, amended 2026-12-26): the key a
    //     request was signed with. A row written before names its
    //     certificate alone, and is refused again by it until it is swept.
    addColumnWhereMissing(this.db, "peer_attestations", "bead_id");
    addColumnWhereMissing(this.db, "peer_attestations", "origins");
    addColumnWhereMissing(this.db, "peer_attestations", "request_hash");
    addColumnWhereMissing(this.db, "pending_attestations", "request_hash");
    addColumnWhereMissing(this.db, "registry_blob_membership", "media_type");
    addColumnWhereMissing(this.db, "seen_nonces", "ephemeral_pubkey");
    // A pending row holds the rest of its write (ADR-0012, amended
    // 2026-12-24). A row in a table made before was bead_create's, the
    // queue's one writer, whose content type this is: SQLite adds a column
    // that takes no NULL only with a default, which it gives the rows there.
    // Such a row kept no bead, no origins and no reference of its peer's.
    addColumnWhereMissing(this.db, "pending_attestations", "content_type", "TEXT NOT NULL DEFAULT 'bead/v1'");
    addColumnWhereMissing(this.db, "pending_attestations", "bead_id");
    addColumnWhereMissing(this.db, "pending_attestations", "origins");
    addColumnWhereMissing(this.db, "pending_attestations", "prev_peer_ref");
    this.ctx.storage.transactionSync(() => tellApartByRequest(this.db));
    this.db.exec(SCHEMA);
    resumeSpentRows(this.db, Date.now());
    retireReceiptTable(this.db);
  }

  // The DO has no inbound HTTP handler: the gateway reaches it through its
  // binding (`env.TRUST_STORE`) and calls its methods, workerd's Durable
  // Object RPC. The lease middleware (cloister-bd7770) calls
  // `verifyLeaseAndAdvanceChain`, the lease counter's one writer.
  override async fetch(_request: Request): Promise<Response> {
    return new Response("trust-store: no inbound HTTP surface", {
      status: 405,
      headers: { "content-type": "text/plain" },
    });
  }

  /** Read the current counter for a peer; null if no observations yet. */
  getLeaseCounter(peerFp: string): PeerLeaseCounter | null {
    return readLeaseCounter(this.db, peerFp);
  }

  /**
   * Atomically check the replay ledger, which holds a request by the key
   * that signed it and its nonce, AND advance the peer's lease counter
   * chain in ONE DO RPC + ONE SQL transaction. It is the counter's one
   * writer, and the ledger's.
   *
   * The lease middleware calls it on every authenticated POST /mcp, after
   * it has verified the cert and the request's signature. It does not
   * verify them again: only a holder of the binding reaches this DO
   * (service-binding-as-capability), and the gateway is that holder.
   *
   * The middleware once made two RPCs here, one to the ledger and one to
   * the counter. Two motivations for one (cloister-ee51b8):
   *
   *   1. **Perf.** The two cross-DO RPCs together accounted for ~85% of
   *      lease-pipeline cost (~760µs of 925µs on local workerd; 2–6ms
   *      on CF Workers prod). Coalescing them halves the cross-DO
   *      overhead at the call site.
   *
   *   2. **Correctness.** The two-RPC version was NOT atomic. Workerd's
   *      `sql.exec` auto-commits per call, so a crash between the
   *      seen_nonces INSERT and the peer_lease_counters UPSERT left the
   *      nonce consumed but the chain un-advanced — a §13.2 off-by-one
   *      ("silence is evidence" reads the missing counter advance as a
   *      malicious-cloister signal even though the cluster did nothing
   *      wrong). Wrapping the two writes in a single `transactionSync`
   *      closes this window.
   *
   * Two times, two uses (ADR-0007, amendment 2026-12-22):
   *
   *   - `signedTs` is the `X-Signet-Ts` the caller signed (interlace-spec
   *     0.1.0 §3.1). The chain folds it, as it folds the header's nonce
   *     (§4.1), so a peer reconstructs each step from what it sent.
   *   - `nowMs` is the gateway's clock when it verified the request: the
   *     row's `updated_at`, and the time the ledger records the nonce at,
   *     which its retention is measured on.
   *
   * Return values:
   *
   *   - `{ replayed: true }`  — the key has signed with this nonce
   *     before; caller MUST reject as replay. Counter NOT advanced.
   *   - `{ replayed: false, seq, last_chain_hash }` — fresh; counter
   *     advanced. Caller proceeds with dispatch.
   *
   * Atomicity model:
   *
   *   - The outer `blockConcurrencyWhile` holds the DO input gate across
   *     `await crypto.subtle.digest` so two concurrent same-peer calls
   *     can't read the same `prevHash` + fork the chain (cloister-c66fea,
   *     threat-model §7.3).
   *   - The digest is computed BEFORE the `transactionSync` because
   *     `transactionSync` accepts only synchronous callbacks. Safe to
   *     compute outside the txn: it's pure SHA-256 over deterministic
   *     inputs, and the read of the prev row also happens inside the
   *     gate so the inputs to the digest are consistent with the row
   *     we're about to UPDATE.
   *   - Inside `transactionSync`: nonce INSERT-OR-NOTHING → if not
   *     fresh, throw to roll back (no counter write); if fresh, UPSERT
   *     the counter. Both writes commit atomically.
   *
   * The chain is `computeNextLeaseStep`'s, held to
   * `interlace-spec/0.1.0/test-vectors/lease-counter.json`.
   */
  async verifyLeaseAndAdvanceChain(args: {
    peerFp:          string;
    certFp:          string;
    /** The key the request verified under, in base64url (`SeenRequest`). */
    ephemeralPubkey: string;
    nonce:           string;
    signedTs:        number;
    nowMs:           number;
  }): Promise<
    | { replayed: true }
    | { replayed: false; seq: number; last_chain_hash: string }
  > {
    return this.ctx.blockConcurrencyWhile(async () => {
      // Compute the next chain step OUTSIDE transactionSync — the
      // digest is async and transactionSync only accepts sync
      // callbacks. blockConcurrencyWhile ensures the prev-row read +
      // digest + write all see a consistent view (no concurrent same-
      // peer interleave).
      const step = await computeNextLeaseStep(
        this.db,
        args.peerFp,
        args.certFp,
        args.nonce,
        args.signedTs,
      );

      // Atomic write: nonce ledger + counter UPSERT in one txn. Throwing
      // inside transactionSync rolls back; we use a sentinel error to
      // signal the replay case so the counter UPSERT never lands when
      // the nonce was a duplicate.
      let replayed = false;
      try {
        this.ctx.storage.transactionSync(() => {
          const nonceResult = recordSeenNonceHelper(this.db, {
            certFp:          args.certFp,
            ephemeralPubkey: args.ephemeralPubkey,
            nonce:           args.nonce,
            tsMs:            args.nowMs,
          });
          if (!nonceResult.fresh) {
            replayed = true;
            throw REPLAY_SENTINEL;
          }
          writeLeaseCounterRow(
            this.db,
            args.peerFp,
            args.certFp,
            args.nowMs,
            step.seq,
            step.last_chain_hash,
          );
        });
      } catch (err) {
        if (err !== REPLAY_SENTINEL) throw err;
      }

      if (replayed) return { replayed: true };
      return {
        replayed: false,
        seq:             step.seq,
        last_chain_hash: step.last_chain_hash,
      };
    });
  }

  /**
   * Garbage-collect nonces older than `beforeTsMs`. Intended to be
   * called periodically (e.g. by a scheduled handler) with a cutoff of
   * `now - max_cert_ttl_ms`. Returns the number of rows deleted.
   */
  pruneSeenNonces(beforeTsMs: number): number {
    return pruneSeenNoncesBefore(this.db, beforeTsMs);
  }

  // ── peer_attestations RPC (cloister-bdcbe7) ─────────────────────────────

  /**
   * Take the attestation of a state-boundary write. Once this answers, the
   * store has it: as a row of its peer's chain, which it returns, or, where
   * the chain did not take it, as a pending one, which the alarm lands, and
   * null. The caller (`attest`) supplies the cert the request's lease was
   * verified by, and the digests of the bytes BlobStore holds.
   *
   * Where the row goes in its peer's chain is read here, in the step that
   * writes it, so calls in flight together land one after another, each
   * linked to the row before it (ADR-0012, amended 2026-12-24). A write
   * handed over again, as a caller does whose answer was lost, is the row it
   * made or the pending one it left, and makes no second (amended
   * 2026-12-26).
   *
   * It throws where the store takes neither row, and serves the next call:
   * it takes no `blockConcurrencyWhile`, since a throw inside one resets the
   * object, and each of its two steps awaits nothing.
   */
  async applyAttestation(write: AttestationWrite): Promise<PeerAttestation | null> {
    try {
      return this.ctx.storage.transactionSync(() => landAttestation(this.db, write));
    } catch (error) {
      logEvent("warn", {
        target: "trust_store", op: "apply_attestation", outcome: "not_landed",
        peer_fp: write.peerFingerprint, content_hash: write.contentHash, err: error,
      });
    }
    // The alarm first: one set for no row finds nothing to do, and a row with
    // no alarm waits for a call.
    await bringAlarmForward(this.ctx.storage, backoffNextRetry(0, write.nowMs));
    enqueuePending(this.db, write);
    return null;
  }

  /** List a peer's attestation chain from `fromSeq` ascending. */
  listAttestationsForPeer(
    peerFp: string,
    options: { fromSeq?: number; limit?: number } = {},
  ): PeerAttestation[] {
    return listAttestationsForPeerHelper(this.db, peerFp, options);
  }

  /**
   * §13.4 audit query — every attestation row about the bead `beadId`, in the
   * order they were made (`attestationsForBead`,
   * storage/peer-attestations.ts), whichever store holds the bead: rosary's
   * has no digest of its content to join on (`cloister-dea77c`, sub-bead 1 of
   * c8b907 / ADR-0033 D5 amendment). This is how audit tooling asks, with no
   * access to the store's tables. None where no attested write names the
   * bead.
   *
   * Pairs with the SQL snippet documented in threat-model §13.8.3.
   */
  attestationsForBead(beadId: string): PeerAttestation[] {
    return attestationsForBeadHelper(this.db, beadId);
  }

  /**
   * Constant-cost existence check for a peer's chain — returns true if
   * `peer_attestations`, `pending_attestations` or `peer_lease_counters`
   * has any row for the given fingerprint. Used by the disclosure endpoint
   * as the "this peer has data" gate (per cloister-1c42ae §9.4
   * timing-oracle fix). The counter's table is read since the page carries
   * the counter's row (ADR-0007, amended 2026-12-24): a peer whose only row
   * it is, one that has read and never written, is answered with it.
   *
   * Why this exists (vs. just calling `listAttestationsForPeer`):
   *
   *   The result-set size of `listAttestationsForPeer` scales with the
   *   peer's chain length (up to the requested `limit`). RPC marshaling
   *   cost scales with the result-set bytes. An attacker probing
   *   different peers gets different timing back even on rejected
   *   requests because the DO returned different amounts of data.
   *
   *   `peerHasChain` uses `SELECT 1 ... LIMIT 1` on each table. SQLite
   *   stops at the first match; the return value is a boolean. Both
   *   the SQL execution time AND the RPC marshaling cost are
   *   effectively constant in chain length — eliminating the cross-
   *   peer enumeration oracle that the row-count variation creates.
   *   Every table is read on every call, whatever an earlier one held,
   *   so the work does not depend on which table holds the peer's rows.
   *
   *   Callers MUST NOT use this method's result to gate ANY decision
   *   that's externally observable beyond a constant-time 404. The
   *   returned boolean is a substrate-internal hint; the moment it
   *   leaks into a wire-visible distinction it becomes the oracle
   *   we're trying to suppress.
   *
   *   Calling it on every reject path is REQUIRED for §9.4 timing
   *   equality across cases; calling it on the happy path is also fine
   *   (the boolean says whether to fetch and emit).
   */
  peerHasChain(peerFp: string): boolean {
    // NB: the tables use different column names for the same logical
    // field. peer_attestations and peer_lease_counters use
    // `peer_fingerprint` (per their CREATE TABLEs in
    // src/storage/peer-attestations.ts and peer-lease-counters.ts);
    // pending_attestations uses `peer_fp` (per
    // src/storage/pending-attestations.ts). Don't try to unify these
    // here — that's a separate migration if anyone cares to do it.
    const held = [
      "SELECT 1 FROM peer_attestations WHERE peer_fingerprint = ? LIMIT 1",
      "SELECT 1 FROM pending_attestations WHERE peer_fp = ? LIMIT 1",
      "SELECT 1 FROM peer_lease_counters WHERE peer_fingerprint = ? LIMIT 1",
    ].map((query) => this.db.exec(query, peerFp).toArray().length > 0);
    return held.includes(true);
  }

  /**
   * List all pending rows for a peer (disclosure endpoint feed): the writes
   * `applyAttestation` kept, which the alarm lands (`landDuePending`).
   */
  listPendingForPeer(peerFp: string): PendingAttestation[] {
    return listPendingForPeerHelper(this.db, peerFp);
  }

  // ── OCI registry tag index (cloister-cabd57) ────────────────────────────
  //
  // The RPC surface the OCI route relies on: a pushed manifest writes its
  // tag, and a pull by tag reads it. Schema lives in
  // src/storage/registry-tags.ts; this class re-exports the helpers as DO
  // RPC methods so callers don't poke at the SQL executor through the stub.

  /**
   * UPSERT a `(repo, tag) → manifest_digest` mapping. Idempotent on
   * (repo, tag) — re-tagging the same blob is a no-op; re-pointing a tag
   * to a different blob overwrites the digest in place.
   *
   * `manifestDigest` MUST be in "sha256:<64-hex>" form. The route layer
   * validates the prefix; this method trusts its caller. The bytes the
   * digest points at MUST be in BlobStore: the route writes a manifest's
   * blob and its repository's membership before its tag, so the
   * invariant holds at write time.
   */
  upsertRegistryTag(
    repo:           string,
    tag:            string,
    manifestDigest: string,
    nowMs:          number,
  ): void {
    upsertTagHelper(this.db, repo, tag, manifestDigest, nowMs);
  }

  /** Resolve a tag → digest; null if the tag is unknown for that repo. */
  getRegistryManifestDigestForTag(repo: string, tag: string): string | null {
    return getManifestDigestForTagHelper(this.db, repo, tag);
  }

  /** List a repo's tags (lex ascending). Empty array for unknown repo. */
  listRegistryTagsForRepo(repo: string): string[] {
    return listTagsForRepoHelper(this.db, repo);
  }

  /** List all repos with at least one tag (lex ascending). */
  listRegistryRepos(): string[] {
    return listReposHelper(this.db);
  }

  // ── Registry blob membership (ADR-0029, cloister-7c0a0b) ────────────────
  //
  // Per-repo membership index over the cluster-singleton BlobStore. The
  // OCI pull surface consults `getRegistryMembership` BEFORE serving
  // bytes from BlobStore; the push surface writes via
  // `recordRegistryMembership` as a side effect of every successful
  // blob/manifest persist. See docs/adr/0029-oci-per-repo-membership-
  // boundary.md for the design rationale.

  /**
   * Record that `repo` has access to `digest`, and what it holds it as.
   * Idempotent on the primary key (repo, digest, kind) — re-pushes write
   * the other columns again in place.
   *
   * `digest` MUST be the bare hex (caller strips the "sha256:" prefix).
   * `peerFp` is the verified Interlace lease subject when available; null
   * is acceptable for dev-mode pushes (no lease in flight) and for the
   * initial deployment of this index before lease propagation lands.
   */
  recordRegistryMembership(
    repo:    string,
    digest:  string,
    held:    HeldAs,
    nowMs:   number,
    peerFp?: string | null,
  ): void {
    recordMembershipHelper(this.db, repo, digest, held, nowMs, peerFp);
  }

  /**
   * Pull-side gate: what `repo` records of `digest` (under `kind`), or
   * null when it has no access to it.
   *
   * A null return MUST translate to a constant-shape 404 at the OCI
   * route (matching the §9.4 "exists but not yours" precedent — the
   * response is indistinguishable from "digest doesn't exist anywhere"
   * so that the index can't be used as a cross-tenant existence oracle).
   */
  getRegistryMembership(
    repo:   string,
    digest: string,
    kind:   MembershipKind,
  ): Membership | null {
    return getMembershipHelper(this.db, repo, digest, kind);
  }

  /**
   * Push-side gate for a manifest: those of the contents it names that the
   * repository does not hold, each asked as a pull's is. One synchronous
   * step, so a caller asks of a bounded number at a time.
   */
  listRegistryNotHeld(repo: string, named: readonly NamedContent[]): NamedContent[] {
    return listNotHeldHelper(this.db, repo, named);
  }

  /** Diagnostic: list repos with membership of a digest. NOT on pull path. */
  listRegistryReposWithMembership(digest: string): string[] {
    return listReposWithMembershipHelper(this.db, digest);
  }

  // ── Actor CA bundle archive (RECEIPTS.md §2.3 + §2.7) ───────────────────
  //
  // Each epoch's master signing key + status (active/retired) + any
  // compromise notice live here. The well-known endpoint /interlace/
  // ca-bundle/<epoch> projects this table; the well-known/interlace/
  // index.json synthesis reads `status='active'` + previous to build the
  // epoch index.

  /**
   * Record the key the gateway signs receipts with at `epoch`, before it
   * signs one (`recordEpochKey`; ADR-0007, amended 2026-12-24): the one
   * writer of the epochs this table holds. A refusal is answered, not
   * thrown, and leaves the table as it was. `epoch` is an unsigned
   * integer and `pubkey` a raw Ed25519 public key, 32 bytes; anything else
   * is the caller's error, thrown as a `TypeError`.
   */
  recordReceiptKey(epoch: number, pubkey: Uint8Array): EpochKeyRecord {
    if (!Number.isSafeInteger(epoch) || epoch < 0) {
      throw new TypeError("a receipt key's epoch is an unsigned integer");
    }
    if (!(pubkey instanceof Uint8Array) || pubkey.length !== 32) {
      throw new TypeError("a receipt key is a raw Ed25519 public key, 32 bytes");
    }
    return this.ctx.storage.transactionSync(() => recordEpochKey(this.db, { epoch, pubkey }, Date.now()));
  }

  /** Look up the bundle for an epoch; null if not present. */
  getCaBundle(epoch: number): ActorCaBundleEntry | null {
    return getActorCaBundleHelper(this.db, epoch);
  }

  /** List every archived epoch entry, most-recent first. */
  listCaBundleEpochs(): ActorCaBundleEntry[] {
    return listActorCaBundleEpochsHelper(this.db);
  }

  /**
   * Attach a compromise notice to an existing epoch row. Returns false
   * if the row doesn't exist (the epoch's key is recorded first, by
   * `recordReceiptKey`).
   */
  attachCompromiseNoticeToEpoch(compromisedEpoch: number, noticeB64u: string): boolean {
    return attachCompromiseNoticeHelper(this.db, compromisedEpoch, noticeB64u);
  }

  // ── The authority's CA bundles: the newest accepted from each root ────────
  //
  // Not the actor's own bundles above: these are the ones notme serves, which
  // the lease gate verifies certificates with (ADR-0007, amended 2026-12-23).

  /**
   * Offer a CA bundle that verified under the root `anchor` names, and answer
   * with the one held for that root afterward (`admitAuthorityBundle`): a
   * newer one, or the one offered. The object runs one call at a time and
   * this one awaits nothing between its read and its write, so two isolates
   * offering at once leave the newer kept.
   */
  admitAuthorityBundle(anchor: string, bundle: CABundle): CABundle {
    return admitAuthorityBundle(this.db, anchor, bundle);
  }

  // ── Seals: what the gateway gives a client to bring back ──────────────────
  //
  // Under a key this object makes and gives no one (src/storage/seal-key.ts;
  // ADR-0015, amended 2026-12-26).

  /** The seal of `digest`, in base64url. */
  seal(digest: Digest): Promise<string> {
    return sealOf(this.db, digest);
  }

  /** Whether `seal` is the one this object gives `digest`. */
  sealHolds(digest: Digest, seal: string): Promise<boolean> {
    return sealHolds(this.db, digest, seal);
  }
}

export type { ActorCaBundleEntry };
