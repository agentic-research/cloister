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
//     writes, and pending_attestations, the writes still to land.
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
//   3. BeadStore writes a row referencing the digest (per-repo DO; ACID).
//   4. TrustStore writes a peer_attestations row referencing the digest
//      (singleton DO; ACID).
//
// A step 4 that fails leaves its write in pending_attestations, and this
// object's alarm lands it (amended 2026-12-24). A bead with neither row is
// the §13.2 evidence the audit amendment was designed to detect.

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
import {
  SCHEMA_PENDING_ATTESTATIONS,
  dueRetries,
  earliestRetryAt,
  enqueuePending as enqueuePendingHelper,
  landPending,
  listPendingForPeer as listPendingForPeerHelper,
  recordFailedAttempt,
  type PendingAttestation,
} from "./storage/pending-attestations.ts";
import {
  SCHEMA_PEER_ATTESTATIONS,
  applyAttestation as applyAttestationHelper,
  attestationsForBead as attestationsForBeadHelper,
  lastAttestationForPeer as lastAttestationForPeerHelper,
  listAttestationsForPeer as listAttestationsForPeerHelper,
  type ApplyAttestationArgs,
  type ApplyAttestationResult,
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
  hasMembership as hasMembershipHelper,
  recordMembership as recordMembershipHelper,
  listReposWithMembership as listReposWithMembershipHelper,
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

const SCHEMA = `
${SCHEMA_PEER_LEASE_COUNTERS}
${SCHEMA_SEEN_NONCES}
${SCHEMA_PENDING_ATTESTATIONS}
${SCHEMA_PEER_ATTESTATIONS}
${SCHEMA_REGISTRY_TAGS}
${SCHEMA_REGISTRY_BLOB_MEMBERSHIP}
${SCHEMA_ACTOR_CA_BUNDLE}
${SCHEMA_ACCEPTED_CA_BUNDLES}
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
 * The pending attestations one run of the alarm lands. A run that leaves
 * more of them due sets the alarm for at once, so a backlog is worked off a
 * batch a run, each a bounded piece of work.
 */
export const PENDING_BATCH = 32;

// ── TEST-ONLY — DO NOT USE IN PRODUCTION ─────────────────────────────────
//
// Fault-injection seam for the cross-DO recovery test
// (`test/security/cross-do-recovery.test.ts`, cloister-fff647 + the
// expansion in cloister-3dd355 covering the earlier hops).
//
// At runtime in a deployed worker, `globalThis.__cloisterTestFaults` is
// `undefined` — the `Map.get` call below short-circuits to `undefined`
// and the production path proceeds unchanged. The seam is reachable
// ONLY when a test explicitly installs the map and the fault key. Tests
// install + remove the fault in `beforeEach`/`afterEach` so cross-test
// bleed is impossible.
//
// This is the recommended seam per cloister-fff647: a `globalThis` Map
// check is unambiguously test-only (production code never reads from
// it), unlike an env-var gate which could in principle be flipped at
// deploy time.
//
// The key type unions every fault key used across the pipeline DOs
// (BlobStore.put, BeadStore.write, TrustStore.applyAttestation). The
// per-DO seam files each filter to their own key locally; tests use
// the union type to hold the Map.
//
// Reviewers: if you see code reading from `__cloisterTestFaults`
// anywhere outside this file, that is a bug; the seam should never
// have callers, only this defender's check.
type FaultKey = "applyAttestation" | "blobStorePut" | "beadStoreWrite";
type FaultInjectionMap = Map<FaultKey, { failOnce: boolean }>;
function checkAndConsumeFault(key: FaultKey): boolean {
  const faults = (globalThis as { __cloisterTestFaults?: FaultInjectionMap })
    .__cloisterTestFaults;
  if (faults === undefined) return false;
  const entry = faults.get(key);
  if (entry === undefined) return false;
  if (entry.failOnce) {
    // Single-shot: consume the fault so the retry path sees a clean store.
    faults.delete(key);
    return true;
  }
  return false;
}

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
    ctx.blockConcurrencyWhile(() => this.bringAlarmForward());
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
   * Set the alarm for when it next has work, unless it is set for sooner.
   * A start and an enqueue call it, and neither moves the alarm later, so
   * nothing a caller does holds off a sweep or a retry.
   */
  private async bringAlarmForward(): Promise<void> {
    const wanted = this.nextAlarmAt(Date.now());
    const set = await this.ctx.storage.getAlarm();
    if (set === null || wanted < set) await this.ctx.storage.setAlarm(wanted);
  }

  /**
   * The store's periodic work (ADR-0012, amended 2026-12-24): sweep the
   * nonce ledger, land the pending attestations that are due, and set the
   * alarm for when it next has work.
   *
   * A sweep that fails is logged and the run goes on: the next run sweeps
   * again. A pending row that fails to land is counted on the row
   * (`landDuePending`). A failure the run cannot record, of that count or
   * of setting the alarm, ends it with the error, and the platform runs an
   * alarm that failed again.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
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
      pending_already_landed: pending.already_landed,
      pending_failed: pending.failed,
    });
    await this.ctx.storage.setAlarm(this.nextAlarmAt(now));
  }

  /**
   * Land each pending attestation that is due at `nowMs`, up to a batch,
   * each in a transaction of its own (`landPending`): the chain gains the
   * row and the queue loses it, or neither. One that fails is logged and
   * counted on its row, which sets its next retry, and the rest go on.
   */
  private landDuePending(nowMs: number): Record<"landed" | "already_landed" | "failed", number> {
    const counts = { landed: 0, already_landed: 0, failed: 0 };
    for (const row of dueRetries(this.db, nowMs, PENDING_BATCH)) {
      try {
        counts[this.ctx.storage.transactionSync(() => landPending(this.db, row, nowMs))]++;
      } catch (error) {
        logEvent("warn", {
          target: "trust_store", op: "land_pending",
          outcome: "attempt_failed",
          peer_fp: row.peer_fp,
          content_hash: row.content_hash,
          err: error,
        });
        recordFailedAttempt(this.db, row.peer_fp, row.content_hash, nowMs);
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
    addColumnWhereMissing(this.db, "peer_attestations", "bead_id");
    addColumnWhereMissing(this.db, "peer_attestations", "origins");
    addColumnWhereMissing(this.db, "peer_attestations", "request_hash");
    addColumnWhereMissing(this.db, "pending_attestations", "request_hash");
    // A pending row holds the rest of its write (ADR-0012, amended
    // 2026-12-24). A row in a table made before was bead_create's, the
    // queue's one writer, whose content type this is: SQLite adds a column
    // that takes no NULL only with a default, which it gives the rows there.
    // Such a row kept no bead, no origins and no reference of its peer's.
    addColumnWhereMissing(this.db, "pending_attestations", "content_type", "TEXT NOT NULL DEFAULT 'bead/v1'");
    addColumnWhereMissing(this.db, "pending_attestations", "bead_id");
    addColumnWhereMissing(this.db, "pending_attestations", "origins");
    addColumnWhereMissing(this.db, "pending_attestations", "prev_peer_ref");
    this.db.exec(SCHEMA);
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
   * Atomically check the (cert_fp, nonce) replay ledger AND advance the
   * peer's lease counter chain in ONE DO RPC + ONE SQL transaction. It is
   * the counter's one writer, and the ledger's.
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
   *   - `{ replayed: true }`  — duplicate (cert_fp, nonce); caller MUST
   *     reject as replay. Counter NOT advanced.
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
    peerFp:   string;
    certFp:   string;
    nonce:    string;
    signedTs: number;
    nowMs:    number;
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
          const nonceResult = recordSeenNonceHelper(this.db, args.certFp, args.nonce, args.nowMs);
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
   * Append one attestation row for a state-boundary write. The caller
   * (lease middleware on a state-mutating tools/call) supplies the
   * already-verified cert + canonical-bytes digest. Wrapped in
   * blockConcurrencyWhile so the read-then-write across the prev-ref
   * lookup holds the input gate.
   *
   * Returns the new (seq, row) pair on success, and
   * `prev_self_ref_mismatch`, with no row written, when prev_self_ref is
   * not the chain's head.
   */
  async applyAttestation(args: ApplyAttestationArgs): Promise<ApplyAttestationResult> {
    // TEST-ONLY fault-injection seam (cloister-fff647). The check is
    // inert in production: `globalThis.__cloisterTestFaults` is
    // `undefined` outside of cross-DO-recovery tests. See the
    // checkAndConsumeFault header for the safety argument.
    //
    // Result-shape failure (not a throw) per cloister-175a3a: throws
    // across the workerd RPC boundary surface as unhandled rejections
    // in the vitest reporter. The Result return mirrors the real
    // integrity-mismatch failure shape so the caller's recovery code
    // path is identical for both cases.
    if (checkAndConsumeFault("applyAttestation")) {
      return {
        ok:       false,
        error:    "prev_self_ref_mismatch",
        message:  "test-injected applyAttestation failure (cloister-fff647)",
        expected: null,
        got:      null,
      };
    }
    // Helper returns a Result; we just pass it through. blockConcurrencyWhile
    // serializes the read-then-write so concurrent calls can't both see the
    // same chain head + race to a fork (cloister-c66fea pattern).
    //
    // No throws cross the gate boundary — the integrity-failure path is
    // a Result. This eliminates the workerd-RPC unhandled-rejection
    // noise vitest used to see on the test reporter (cloister-175a3a).
    return this.ctx.blockConcurrencyWhile(async () =>
      applyAttestationHelper(this.db, args),
    );
  }

  /** Read the most-recent attestation for a peer, or null if none. */
  lastAttestationForPeer(peerFp: string): PeerAttestation | null {
    return lastAttestationForPeerHelper(this.db, peerFp);
  }

  /** List a peer's attestation chain from `fromSeq` ascending. */
  listAttestationsForPeer(
    peerFp: string,
    options: { fromSeq?: number; limit?: number } = {},
  ): PeerAttestation[] {
    return listAttestationsForPeerHelper(this.db, peerFp, options);
  }

  /**
   * §13.4 audit query — find every attestation row whose `bead_id` matches
   * the given id. Returns rows ordered by `created_at` ASC. Per
   * `cloister-dea77c` (sub-bead 1 of c8b907 / ADR-0033 D5 amendment): the
   * BeadStore-DO deprecation moves the bead row to rsry/bd's Dolt where
   * `content_hash` doesn't exist as a column. The attestation row
   * preserves the (bead, content_hash, scope, peer_fp) tuple; this RPC
   * surfaces the join for operator-facing audit tooling without exposing
   * direct DO storage access.
   *
   * Returns an empty array when:
   *   - The bead has no attestation row (created via direct rsry bypass,
   *     no orchestrator)
   *   - The bead_id pre-dates the c8b907 sub-bead 1 migration (NULL rows
   *     don't match)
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

  // ── pending_attestations (ADR-0012, amended 2026-12-24) ─────────────────
  //
  // The queue has three entries: this enqueue, the listing the disclosure
  // page reads, and the alarm, which lands the rows (`landDuePending`).

  /**
   * Keep an attestation write that failed, for the alarm to land, and bring
   * the alarm forward to its first retry. Idempotent on (peer,
   * content_hash): `enqueued` is false for a write already pending, whose
   * row is left as it is.
   */
  async enqueuePendingAttestation(write: AttestationWrite): Promise<{ enqueued: boolean }> {
    const result = enqueuePendingHelper(this.db, write);
    await this.bringAlarmForward();
    return result;
  }

  /** List all pending rows for a peer (disclosure endpoint feed). */
  listPendingForPeer(peerFp: string): PendingAttestation[] {
    return listPendingForPeerHelper(this.db, peerFp);
  }

  // ── OCI registry tag index (cloister-cabd57) ────────────────────────────
  //
  // Phase 1 (read-only pull path) — the RPC surface the OCI route relies
  // on. Writes happen via the `dev/import-image.mjs` import path
  // (operator-driven, deploy-time); reads happen on every `docker pull`.
  // Schema lives in src/storage/registry-tags.ts; this class re-exports
  // the helpers as DO RPC methods so callers don't poke at the SQL
  // executor through the stub.

  /**
   * UPSERT a `(repo, tag) → manifest_digest` mapping. Idempotent on
   * (repo, tag) — re-tagging the same blob is a no-op; re-pointing a tag
   * to a different blob overwrites the digest in place.
   *
   * `manifestDigest` MUST be in "sha256:<64-hex>" form. The route layer
   * validates the prefix; this method trusts its caller. The bytes the
   * digest points at MUST be in BlobStore — the OCI registry route
   * doesn't check (the import script writes blob-then-tag, so the
   * invariant holds at write time).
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
  // OCI pull surface consults `hasRegistryMembership` BEFORE serving
  // bytes from BlobStore; the push surface writes via
  // `recordRegistryMembership` as a side effect of every successful
  // blob/manifest persist. See docs/adr/0029-oci-per-repo-membership-
  // boundary.md for the design rationale.

  /**
   * Record that `repo` has access to `digest` (under `kind`). Idempotent
   * on the primary key (repo, digest, kind) — re-pushes refresh the
   * recorded_at + recorded_by columns in place.
   *
   * `digest` MUST be the bare hex (caller strips the "sha256:" prefix).
   * `peerFp` is the verified Interlace lease subject when available; null
   * is acceptable for dev-mode pushes (no lease in flight) and for the
   * initial deployment of this index before lease propagation lands.
   */
  recordRegistryMembership(
    repo:    string,
    digest:  string,
    kind:    MembershipKind,
    nowMs:   number,
    peerFp?: string | null,
  ): void {
    recordMembershipHelper(this.db, repo, digest, kind, nowMs, peerFp);
  }

  /**
   * Pull-side gate: does `repo` have access to `digest` (under `kind`)?
   *
   * A `false` return MUST translate to a constant-shape 404 at the OCI
   * route (matching the §9.4 "exists but not yours" precedent — the
   * response is indistinguishable from "digest doesn't exist anywhere"
   * so that the index can't be used as a cross-tenant existence oracle).
   */
  hasRegistryMembership(
    repo:   string,
    digest: string,
    kind:   MembershipKind,
  ): boolean {
    return hasMembershipHelper(this.db, repo, digest, kind);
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
}

export type { ActorCaBundleEntry };
