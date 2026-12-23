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
//   - peer_attestations (planned, cloister-bdcbe7) — per-(actor, peer)
//     bilateral chain entries on state-boundary writes.
//
//   - accepted_ca_bundles — the newest CA bundle the gateway has accepted
//     from each root, so it takes none older (ADR-0007, amended 2026-12-23).
//
//   - vault entries (planned, ADR-0010 phases 3-4) — sealed credentials.
//
// Keying: SINGLETON per cluster. The DO is reached via
// `env.TRUST_STORE.idFromName("cluster")`. (When ADR-0010 phase 3 ships
// multi-cluster deploys, the key becomes the cluster's actor fingerprint.)
// This is distinct from BeadStore (per-repo, idFromName(repo)).
//
// Cross-DO transactional contract:
//
// ADR-0007's bolded transactional rule — attestation rows are written
// "inside the same SQL transaction as the underlying state change" — held
// when both tables lived in BeadStore. After the split, beads live in
// BeadStore (per-repo) and attestations live in TrustStore (singleton).
// Workerd's DO ACID is per-DO; cross-DO writes have no distributed
// transaction primitive. The 2026-05-09 review identified this as
// catastrophic if not handled.
//
// The handoff design (per the math friend's recommendation, requires
// ADR-0003 phase 1 to land):
//
//   1. bead_create writes the canonical bead bytes to BlobStore (CAS;
//      idempotent — same bytes → same digest).
//   2. BlobStore returns the digest.
//   3. BeadStore writes a row referencing the digest (per-repo DO; ACID).
//   4. TrustStore writes a peer_attestations row referencing the digest
//      (singleton DO; ACID).
//
// Failure between steps is recoverable: the blob is content-addressed,
// so step 1 is idempotent; a missing peer_attestations row is exactly
// the §13.2 evidence the audit amendment was designed to detect.
//
// Until ADR-0003 phase 1 ships, peer_attestations writes are NOT yet
// transactionally safe across the BeadStore/TrustStore boundary. Only
// peer_lease_counters writes (which don't reference bead state) are
// landed in this DO today; peer_attestations waits.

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
  claimRetryBatch as claimRetryBatchHelper,
  commitPending as commitPendingHelper,
  enqueuePending as enqueuePendingHelper,
  listPendingForPeer as listPendingForPeerHelper,
  recordFailedAttempt as recordFailedAttemptHelper,
  type PendingAttestation,
} from "./storage/pending-attestations.ts";
import {
  AttestationIntegrityError,
  SCHEMA_PEER_ATTESTATIONS,
  applyAttestation as applyAttestationHelper,
  attestationsForBead as attestationsForBeadHelper,
  findAttestationByContent as findAttestationByContentHelper,
  lastAttestationForPeer as lastAttestationForPeerHelper,
  listAttestationsForPeer as listAttestationsForPeerHelper,
  type ApplyAttestationArgs,
  type ApplyAttestationResult,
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
  DEFAULT_RECEIPT_RETENTION_MS,
  SCHEMA_PEER_RECEIPTS,
  findPeerReceipt as findPeerReceiptHelper,
  listReceiptsForActorEpoch as listReceiptsForActorEpochHelper,
  pruneExpiredReceipts as pruneExpiredReceiptsHelper,
  upsertPeerReceipt as upsertPeerReceiptHelper,
  type PeerReceiptRow,
} from "./storage/peer-receipts.ts";
import {
  SCHEMA_ACTOR_CA_BUNDLE,
  attachCompromiseNotice as attachCompromiseNoticeHelper,
  getActorCaBundle as getActorCaBundleHelper,
  listActorCaBundleEpochs as listActorCaBundleEpochsHelper,
  upsertActorCaBundle as upsertActorCaBundleHelper,
  type ActorCaBundleEntry,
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
${SCHEMA_PEER_RECEIPTS}
${SCHEMA_ACTOR_CA_BUNDLE}
${SCHEMA_ACCEPTED_CA_BUNDLES}
`;

/**
 * Internal sentinel thrown inside `verifyLeaseAndAdvanceChain`'s
 * `transactionSync` callback to roll back when the nonce was a
 * duplicate (replay attempt). Caught immediately by the surrounding
 * `try/catch` — never escapes the RPC method. Using a sentinel
 * (rather than a real Error subclass) keeps the rollback path free of
 * stack-trace allocation, and the `===` identity check is unambiguous.
 */
const REPLAY_SENTINEL: unique symbol = Symbol("replay-sentinel");

// ── DO alarm cadence + retention cutoffs (cloister-0719da) ───────────────
//
// First DO alarm in the cloister codebase. Runs hourly, sweeps the two
// known periodic tables (seen_nonces + peer_receipts) in one pass.
// Both prune helpers existed as orphan methods before this scaffolding
// landed (filed as cloister-0719da from the c1691c Phase 1 discovery).
//
// Hour cadence: frequent enough to keep tables tidy under normal load
// (1000 nonces/min → 60k entries between sweeps, still trivial on SQLite);
// rare enough that the alarm-handler cost is amortized.
//
// How long a nonce is kept, and the bound it is held to, is said beside the
// ledger (SEEN_NONCES_RETENTION_MS, src/storage/seen-nonces.ts).
const ALARM_INTERVAL_MS = 60 * 60 * 1000;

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

export class TrustStore extends DurableObject<Env> {
  private readonly db: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = ctx.storage.sql;
    this.initSchema();
    // Bootstrap the periodic-sweep alarm — idempotent (no-op if an
    // alarm is already scheduled), so re-instantiation after a DO
    // eviction doesn't reschedule on top of an existing one.
    // blockConcurrencyWhile defers all method calls until bootstrap
    // resolves, so callers always see a scheduled alarm.
    ctx.blockConcurrencyWhile(async () => {
      await this.ensureAlarmScheduled();
    });
  }

  /**
   * Idempotent — schedules the periodic-sweep alarm if (and only if)
   * none is currently scheduled. Called once on construction; safe to
   * call again from any entry-point that wants to re-arm after a
   * manual `deleteAlarm()`.
   */
  private async ensureAlarmScheduled(): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing !== null) return;
    await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
  }

  /**
   * Periodic-sweep handler. Runs hourly per `ALARM_INTERVAL_MS`.
   * Sweeps both periodic tables in one pass + reschedules itself so
   * the cadence continues. Per cloister-0719da.
   *
   * Sweep order is deliberate: seen_nonces first (bounded growth, hot
   * read path), then peer_receipts (cold path; size matters
   * operationally, not latency-wise).
   *
   * Failure in either sweep doesn't stop the other or the reschedule —
   * a transient SQL error shouldn't cost us the alarm cadence.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    let noncesDeleted = 0;
    let receiptsDeleted = 0;
    let oldestRemainingReceiptMs: number | null = null;
    try {
      noncesDeleted = this.pruneSeenNonces(now - SEEN_NONCES_RETENTION_MS);
    } catch (e) {
      logEvent("error", {
        target: "trust_store", op: "alarm",
        outcome: "seen_nonces_prune_failed",
        err: e,
      });
    }
    try {
      const r = this.pruneExpiredReceipts(now);
      receiptsDeleted = r.deleted;
      oldestRemainingReceiptMs = r.oldestRemainingMs;
    } catch (e) {
      logEvent("error", {
        target: "trust_store", op: "alarm",
        outcome: "receipts_prune_failed",
        err: e,
      });
    }
    logEvent("info", {
      target: "trust_store", op: "alarm",
      outcome: "trust_store_alarm_swept",
      seen_nonces_deleted: noncesDeleted,
      receipts_deleted: receiptsDeleted,
      oldest_remaining_receipt_ms: oldestRemainingReceiptMs,
    });
    // Reschedule. If this fails, the alarm cadence stops — that's a
    // hard failure worth surfacing.
    await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
  }

  private initSchema(): void {
    this.db.exec(SCHEMA);

    // ── cloister-c8b907 sub-bead 1 migration: bead_id column on
    //    peer_attestations. CREATE TABLE IF NOT EXISTS doesn't add
    //    columns to a pre-existing table; PRAGMA-detect + ALTER TABLE
    //    when the column is missing.
    //
    // Same shape as vault-store.ts's destructive subject_fp migration
    // (cloister-26546a), but additive — bead_id is NULL-able for old
    // rows so no destructive recreate is required.
    const cols = this.db
      .exec("PRAGMA table_info(peer_attestations)")
      .toArray() as unknown as Array<{ name: string }>;
    const hasBeadId = cols.some((c) => c.name === "bead_id");
    if (!hasBeadId && cols.length > 0) {
      this.db.exec("ALTER TABLE peer_attestations ADD COLUMN bead_id TEXT");
      // Re-create the partial index (CREATE INDEX IF NOT EXISTS in the
      // SCHEMA is idempotent but only runs if the table CREATE ran).
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS peer_attestations_bead_id " +
        "ON peer_attestations(bead_id) WHERE bead_id IS NOT NULL",
      );
    }

    // ── ADR-0065 phase 1 (cloister-16f81c): origins column. Same additive
    //    PRAGMA-detect + ALTER shape as bead_id above, and additive for the
    //    same reason — NULL is a meaningful value here, not a gap to backfill.
    //    A row written before this column made no provenance claim, which is
    //    exactly what `deriveConfidence` reads NULL as ("unknown"). Backfilling
    //    it with anything would manufacture a claim nobody made.
    //
    //    Re-reads table_info rather than reusing `cols`: the ALTER above may
    //    have just changed it, and a stale snapshot would skip this migration
    //    on precisely the databases that needed both.
    const colsNow = this.db
      .exec("PRAGMA table_info(peer_attestations)")
      .toArray() as unknown as Array<{ name: string }>;
    if (colsNow.length > 0 && !colsNow.some((c) => c.name === "origins")) {
      this.db.exec("ALTER TABLE peer_attestations ADD COLUMN origins TEXT");
    }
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
   * Returns the new (seq, row) pair on success. Throws
   * AttestationIntegrityError if prev_self_ref is wrong.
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
   * EITHER `peer_attestations` OR `pending_attestations` has any row
   * for the given fingerprint. Used by the disclosure endpoint as the
   * "this peer has data" gate (per cloister-1c42ae §9.4 timing-oracle
   * fix).
   *
   * Why this exists (vs. just calling `listAttestationsForPeer`):
   *
   *   The result-set size of `listAttestationsForPeer` scales with the
   *   peer's chain length (up to the requested `limit`). RPC marshaling
   *   cost scales with the result-set bytes. An attacker probing
   *   different peers gets different timing back even on rejected
   *   requests because the DO returned different amounts of data.
   *
   *   `peerHasChain` uses `SELECT 1 ... LIMIT 1` on both tables. SQLite
   *   stops at the first match; the return value is a boolean. Both
   *   the SQL execution time AND the RPC marshaling cost are
   *   effectively constant in chain length — eliminating the cross-
   *   peer enumeration oracle that the row-count variation creates.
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
    // NB: the two tables use different column names for the same
    // logical field. peer_attestations uses `peer_fingerprint` (per
    // its CREATE TABLE in src/storage/peer-attestations.ts);
    // pending_attestations uses `peer_fp` (per
    // src/storage/pending-attestations.ts). Don't try to unify these
    // here — that's a separate migration if anyone cares to do it.
    const attRow = this.db.exec(
      "SELECT 1 FROM peer_attestations WHERE peer_fingerprint = ? LIMIT 1",
      peerFp,
    ).toArray();
    if (attRow.length > 0) return true;
    const pendingRow = this.db.exec(
      "SELECT 1 FROM pending_attestations WHERE peer_fp = ? LIMIT 1",
      peerFp,
    ).toArray();
    return pendingRow.length > 0;
  }

  /** Lookup attestation by (peer, content_hash) — used for retry idempotency. */
  findAttestationByContent(peerFp: string, contentHash: string): PeerAttestation | null {
    return findAttestationByContentHelper(this.db, peerFp, contentHash);
  }

  // ── pending_attestations RPC (cloister-c6d378 retry queue) ──────────────

  /**
   * Enqueue a pending attestation after a TrustStore write fails or is
   * deferred. Idempotent on (peer_fp, content_hash). Returns whether a
   * new row was actually inserted (false = already pending).
   */
  enqueuePendingAttestation(args: {
    peerFp:      string;
    contentHash: string;
    scope:       string;
    cert:        Uint8Array;
    sig:         Uint8Array;
    nowMs:       number;
  }): { enqueued: boolean } {
    return enqueuePendingHelper(this.db, args);
  }

  /** Mark a pending row as committed (deleted) after successful retry. */
  commitPendingAttestation(peerFp: string, contentHash: string): { deleted: boolean } {
    return commitPendingHelper(this.db, peerFp, contentHash);
  }

  /** Increment retry attempts + push next_retry_at on failed retry. */
  recordPendingFailedAttempt(
    peerFp: string,
    contentHash: string,
    nowMs: number,
  ): { newAttempts: number; nextRetryAt: number | null } {
    return recordFailedAttemptHelper(this.db, peerFp, contentHash, nowMs);
  }

  /** List all pending rows for a peer (disclosure endpoint feed). */
  listPendingForPeer(peerFp: string): PendingAttestation[] {
    return listPendingForPeerHelper(this.db, peerFp);
  }

  /**
   * Drain due retry rows from `pending_attestations`. Sequenced as
   * (claim → applyAttestation → commit) per row, with `recordFailedAttempt`
   * on integrity-mismatch or thrown error. Returns counts for the caller.
   *
   * This is the same orchestration an alarm-driven retry pump would do.
   * The alarm wiring is filed as a follow-up bead (see
   * `src/storage/pending-attestations.ts` header); this method exposes
   * the drain path explicitly so callers (the cross-DO recovery test
   * cloister-fff647 today; an alarm handler tomorrow) don't have to
   * reach into the helpers.
   *
   * `contentType` and `prevSelfRef`/`prevPeerRef` aren't stored on the
   * pending row — the caller supplies them per-claim by looking up the
   * current chain head + bead's content type. Genesis attestations use
   * `prevSelfRef: null`. The retry path computes the prev-ref by reading
   * the current chain head, so the drain is correct against concurrent
   * direct writes.
   */
  async drainPendingRetries(args: {
    nowMs:        number;
    contentType:  string;
    limit?:       number;
  }): Promise<{ claimed: number; committed: number; failed: number }> {
    const batch = claimRetryBatchHelper(this.db, args.nowMs, args.limit ?? 32);
    let committed = 0;
    let failed = 0;
    for (const row of batch) {
      try {
        // Recompute prev_self_ref from the current chain head — handles
        // the case where direct writes raced in while the row was pending.
        const head = lastAttestationForPeerHelper(this.db, row.peer_fp);
        const prevSelfRef = head?.content_hash ?? null;
        const result = await this.ctx.blockConcurrencyWhile(async () =>
          applyAttestationHelper(this.db, {
            peerFingerprint: row.peer_fp,
            contentHash:     row.content_hash,
            contentType:     args.contentType,
            scope:           row.scope,
            cert:            row.cert,
            sig:             row.sig,
            prevSelfRef,
            prevPeerRef:     null,
            nowMs:           args.nowMs,
          }),
        );
        if (result.ok) {
          commitPendingHelper(this.db, row.peer_fp, row.content_hash);
          committed++;
        } else {
          recordFailedAttemptHelper(this.db, row.peer_fp, row.content_hash, args.nowMs);
          failed++;
        }
      } catch (error) {
        logEvent("warn", {
          target: "trust_store", op: "drain_pending_retries",
          outcome: "apply_threw",
          peer_fp: row.peer_fp,
          content_hash: row.content_hash,
          err: error,
        });
        recordFailedAttemptHelper(this.db, row.peer_fp, row.content_hash, args.nowMs);
        failed++;
      }
    }
    return { claimed: batch.length, committed, failed };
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

  // ── Receipts (cloister-ae713f / RECEIPTS.md §2.2.2 + §2.3) ──────────────
  //
  // peer_receipts holds the receipt envelopes for both directions:
  // receipts cloister observed as a CLIENT (direction='in') and receipts
  // cloister emitted as the actor (direction='out'). The audit (V) path
  // walks `actor_fp + epoch` to re-verify against the archived CA bundle
  // entry below.

  /** Idempotent UPSERT — re-observation of the same receipt is a no-op. */
  upsertReceipt(row: PeerReceiptRow): void {
    upsertPeerReceiptHelper(this.db, row);
  }

  /** Lookup a stored receipt — returns null if not found. */
  getReceipt(
    actorFp: string,
    requestHash: string,
    direction: "in" | "out",
  ): PeerReceiptRow | null {
    return findPeerReceiptHelper(this.db, actorFp, requestHash, direction);
  }

  /** List receipts for an actor+epoch (audit sweep). */
  listReceiptsForActorEpoch(actorFp: string, epoch: number, limit = 100): PeerReceiptRow[] {
    return listReceiptsForActorEpochHelper(this.db, actorFp, epoch, limit);
  }

  /**
   * Prune `direction='out'` receipts whose epoch was retired more than
   * `retentionMs` ago. Defaults to 7-year retention per
   * RECEIPTS.md §2.3 (`DEFAULT_RECEIPT_RETENTION_MS`).
   *
   * Returns `{ deleted, oldestRemainingMs }`. Caller (alarm handler or
   * op-level sweep) logs the result with `outcome=receipt_prune`.
   * Active-epoch receipts (epoch in `actor_ca_bundle` with
   * `status='active'`, or epoch absent from `actor_ca_bundle`) are
   * NEVER pruned — they remain verifiable while the key is in
   * rotation.
   *
   * Alarm wiring (hourly cadence + matching seen-nonces sweep) lands
   * as a follow-up under the substrate-pattern bead that also covers
   * `pruneSeenNonces`. Per cloister-c1691c Phase 1.
   */
  pruneExpiredReceipts(
    nowMs: number,
    retentionMs: number = DEFAULT_RECEIPT_RETENTION_MS,
  ): { deleted: number; oldestRemainingMs: number | null } {
    return pruneExpiredReceiptsHelper(this.db, nowMs, retentionMs);
  }

  // ── Actor CA bundle archive (RECEIPTS.md §2.3 + §2.7) ───────────────────
  //
  // Each epoch's master signing key + cert + status (active/retired) +
  // any compromise notice live here. The well-known endpoint /interlace/
  // ca-bundle/<epoch> projects this table; the well-known/interlace/
  // index.json synthesis reads `status='active'` + previous to build the
  // epoch index.

  /** Insert/update a CA bundle entry. Idempotent on (epoch). */
  upsertCaBundle(row: ActorCaBundleEntry): void {
    upsertActorCaBundleHelper(this.db, row);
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
   * if the row doesn't exist (caller MUST upsert the bundle entry
   * first).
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

export { AttestationIntegrityError };
export type { PeerReceiptRow, ActorCaBundleEntry };
