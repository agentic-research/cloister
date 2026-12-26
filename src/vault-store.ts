// SPDX-License-Identifier: AGPL-3.0-or-later
//
// CredentialVault — Durable Object hosting the cluster's credential vault.
//
// Per ADR-0013 (slice-grant enforcement via V8 isolate + service-binding-
// as-syscall) + ADR-0011 three-criterion test, vault is hypervisor-tier:
//
//   - **mediates** every credential read across every tool bundle
//   - **multi-bundle blast radius** if compromised (every bundle's grants
//     gone)
//   - **singleton** per cluster — one vault, one master KEK, one set of
//     `allowedSubs` per credential (written before ADR-0021: the vault is now
//     one instance per bundle, below; the KEK is still one unless
//     VAULT_KEK_TENANT_SCOPED=1, see vaultKekSource)
//
// Keying: one instance per bundle, reached via
// `env.VAULT_STORE.idFromName(bundleIdName)` in
// src/routes/vault-do-credential-store.ts (ADR-0021). The name is a
// `vaultProxy` route's `bundleIdName`. TrustStore and BlobStore are the
// singletons, `idFromName("cluster")`.
//
// What this file wraps:
//
//   The pure library code in `vault/src/{vault,crypto,handler}.ts` (lifted
//   from notme/vault/ per cloister-9ad9eb, AGPL-3.0). Those files are
//   storage-and-runtime-agnostic — they take an injected `VaultStorage`
//   interface. This DO supplies the SQLite-backed storage, derives the
//   KEK via `vault/src/kek-source.ts` (URL-driven; supports env:// and,
//   through the helper, keychain:// and http(s)://), and exposes the methods callers
//   need. See ADR-0014 for the KEK-source design.
//
// What this file does NOT wrap (deliberate):
//
//   - **No HTTP route surface** — vault is not addressable at /vault on
//     cloister's public face. Reachability is via the DO binding from
//     inside cloister-router; future tool-bundle Workers will reach it
//     via a service binding (per ADR-0013). Wiring tool-bundle Workers
//     to vault is a separate concern — the identity-propagation question
//     is now RESOLVED by ADR-0047 (per-bundle DO + notme DPoP verify); the
//     verify core has landed, the DO wiring is in progress. See "Bundle
//     identity propagation: resolved by ADR-0047" below.
//
//   - **No automatic identity verification** — every method takes an
//     explicit `subjectFp` (and `callerSub` on proxyRequest) string.
//     The DO trusts what's passed; callers MUST verify identity BEFORE
//     calling. Today only cloister-router itself reaches vault, so
//     callers are gateway-internal and trust-bounded — the router
//     threads `VerifiedLease.peerFp` (post lease-middleware) as the
//     `subjectFp` arg.
//
// ── Cross-bundle isolation: layered defense (cloister-26546a) ────────────
//
// ADR-0013 places cross-bundle isolation at the BINDING layer: each
// bundle should be wired to a distinct vault DO via its own
// `idFromName(...)` namespace, and the manifest grants are the
// load-bearing thing. That contract holds: if the manifest is correct,
// bundles can't even *reach* each other's vault namespaces.
//
// But within a single vault DO, before this revision, the `credentials`
// table used `service` alone as the primary key. If a manifest mistake
// (or a transitional shared-binding configuration) ever placed two
// bundles in the same vault DO, bundle A could call putCredential with
// any `service` string and clobber bundle B's row — `allowedSubs` only
// gates READS at proxyRequest time. The write side was a flat namespace.
//
// Defense-in-depth fix: the credentials table now has a composite
// primary key `(subject_fp, service)`. `subject_fp` is the verified
// caller's cert fingerprint (`VerifiedLease.peerFp` for in-router
// callers; same for service-binding callers when identity propagation
// lands). The DO never accepts a caller-supplied `subject_fp` from
// request input — it's a positional argument that the router (the
// only caller today) threads from post-verify lease state. All
// read/write/delete/list methods filter by `(subject_fp, service)`.
//
// Layered model:
//
//   - Binding layer (which DO instance): manifest-enforced. Two
//     bundles wired to the same `env.VAULT_STORE` namespace can reach
//     the same DO; bundles wired to distinct namespaces cannot.
//   - SQL layer (which row): subject_fp-enforced. Even if two callers
//     share a binding, they cannot read or overwrite each other's
//     credential rows. This is layered protection, not the primary
//     gate.
//
// If the manifest is correct, the SQL layer is unreachable for
// cross-bundle traffic. If the manifest is wrong, the SQL layer is the
// next line of defense.
//
// Migration note: vault is pre-1.0 and ships with no production data
// (no in-cluster bundles call it yet — see "Open" below). The
// CREATE TABLE installs the new schema cleanly; an old table (if it
// exists from a prior workerd run) is dropped DESTRUCTIVELY at
// constructor time after a PRAGMA table_info check. Documented as
// destructive recreate in the migration section of `cluster.capnp`
// when the first production deploy nears.
//
// ── Bundle identity propagation: resolved by ADR-0047 ────────────────────
//
// How the first workerd-bundle Worker authenticates to vault is DECIDED
// (ADR-0047): a HYBRID of (1) per-bundle DO instances (ADR-0021 — the manifest
// binding IS the identity, since each bundle reaches exactly one DO) and (2) the
// vault VERIFYING a scoped notme DPoP access token, deriving `subjectFp` from the
// *verified* `sub`. That is option (a) from the old list — now cheap because
// notme ships `mintDPoPToken` (an `at+jwt` EdDSA, `cnf.jkt`-bound token). The
// ADR-0021 "(a)/(b)/(c) add machinery to retain a singleton" rejection is
// superseded: notme built the machinery. Threat model §20 covers the seam.
//
// Status: the auth logic is BUILT + tested. The cryptographic verify is the
// notme SDK (`@agentic-research/dpop`, `verifyDPoPToken` — EdDSA token
// + ES256/EC DPoP proof + RFC 7638 cnf.jkt binding, byte-identical to the notme
// issuer; cloister-0ae913 retired the hand-rolled Ed25519-only fork that could
// not verify notme's ES256-minted tokens). `src/routes/bundle-auth.ts`
// (`authenticateBundleRequest`) composes over it: the composed decision: token-or-deny
// [§20.9] + `token.sub == expectedSub` [§20.10] + DPoP proof + jti-replay +
// revocation, returning `subjectFp` derived from the verified `sub`). Remaining
// (cloister-2b98c0, gated on the FIRST real bundle per ADR-0047 migration order):
// JWK-by-`kid` fetch (caller plumbing) + WIRING this DO's bundle-facing entrypoint
// to call `authenticateBundleRequest` with the DO's pinned `expectedSub` + a
// seen-`jti` ledger. Until wired, the DO keeps the gateway-internal-only contract
// (only the router calls it, threading VerifiedLease.peerFp).
//
// Filed: cloister-ac30e7 (the substrate-property lint accompanying the choice).

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types.ts";
import { addressed, bindingText, type ConfiguredName } from "./core-env.ts";
import { logEvent } from "./obs/log.ts";
import {
  buildErrorResponse,
  checkAccess,
  secretRefusal,
  validateCredentialPayload,
  type StoredCredential,
  type VaultStorage,
} from "../vault/src/vault.ts";
import { buildDenialAuditEntry } from "../vault/src/handler.ts";
import {
  InjectionRefused,
  injectCredential,
  outboundRequest,
  sameUpstream,
  type DeclaredService,
} from "../vault/src/inject.ts";
import {
  decrypt,
  deriveKEK,
  encrypt,
  unseals,
  type SealedCredential,
} from "../vault/src/crypto.ts";
import { buildKekSource, HELPER_SCHEMES, type KekSource, type KekSourceEnv } from "../vault/src/kek-source.ts";
import { buildKekScopeSource } from "../vault/src/kek-scope.ts";
import {
  declaredRate,
  RATE_LIMITS,
  refillBucket,
  SUBJECT_BUDGET,
  tryConsume,
  type BucketLimits,
  type BucketState,
} from "../vault/src/rate-bucket.ts";
import {
  errorResponse,
  requestUpstream,
  SHAPE_U_ERROR_BODY,
  type VaultOutcome,
} from "./routes/vault-proxy.ts";

/**
 * SQLite row shape. `sealed_secret` is the JSON-serialized SealedCredential
 * of `{ credential, username? }` (ADR-0082 §3).
 */
interface StoredRow {
  upstream: string;
  sealed_secret: string;
  allowed_subs_json: string;
}


/**
 * Public RPC surface for VaultStore.
 *
 * The DO RPC contract intentionally omits a "get the decrypted credential"
 * method. Plaintext credential bytes never cross the RPC boundary —
 * `proxyRequest` decrypts inside the DO and performs the upstream fetch
 * from here. Callers see what the call came to (`VaultOutcome`): the
 * vault's refusal or the upstream's answer, never the credential.
 *
 * Every method takes a `subjectFp` argument — the verified caller's cert
 * fingerprint. Callers MUST derive this from `VerifiedLease.peerFp` (or
 * the service-binding identity once that lands); never from
 * request-supplied input. Per cloister-26546a.
 */
export interface VaultStoreRpc {
  putCredential(
    subjectFp: string,
    service: string,
    cred: { upstream: string; credential: string; username?: string; allowedSubs: string[] },
  ): Promise<void>;

  getCredentialMetadata(
    subjectFp: string,
    service: string,
  ): Promise<{
    upstream: string;
    allowedSubs: string[];
  } | null>;

  deleteCredential(subjectFp: string, service: string): Promise<boolean>;

  listServices(subjectFp: string): Promise<string[]>;

  proxyRequest(
    subjectFp: string,
    service: string,
    callerSub: string,
    incomingRequest: Request,
    declared: DeclaredService,
    lifeline: ReadableStream,
  ): Promise<VaultOutcome>;
}

/**
 * The signal of a call's caller, as the vault's Durable Object has it: one
 * that aborts when the call's lifeline breaks (ADR-0082, amended again
 * 2026-12-23).
 *
 * The caller's request reaches the vault as an RPC argument, a request whose
 * own signal nothing aborts, so the gateway passes a lifeline with the call:
 * a stream it never writes. workerd breaks a stream passed over RPC when the
 * request that passed it has ended, with the work it keeps under
 * `waitUntil`, so a break says the gateway's request has ended: its caller
 * went away, or read the answer to its end. The request to the upstream
 * carries the signal, so a break stops it before the upstream answers, stops
 * the answer's body while it is read, and after that changes nothing. A
 * closed lifeline stops nothing. `lint/test/workerd-caller-departure.test.mjs`
 * holds workerd to each.
 *
 * The lifeline is read as a body is (`arrayBuffer`), which ends when it
 * closes and fails when it breaks. A stream received over RPC that breaks
 * while a reader reads it leaves a rejection of workerd's own unhandled in
 * the object's isolate, whatever the reader handles; read as a body, it
 * leaves none, which the same test holds. The watch outlasts the call,
 * while the answer is read, so it is handed to the object to keep
 * (`waitUntil`).
 */
export function lifelineSignal(lifeline: ReadableStream, waitUntil: (watch: Promise<void>) => void): AbortSignal {
  const stop = new AbortController();
  waitUntil((async () => {
    try {
      await new Response(lifeline).arrayBuffer();
    } catch (err) {
      stop.abort(err);
    }
  })());
  return stop.signal;
}

// Per-caller rate budget (cloister-211b68 / dos-friend F1). The bucket
// math is pure and lives in vault/src/rate-bucket.ts so it can be tested
// exhaustively without going through the workerd RPC harness. This DO
// is the persistence + dispatch layer: load state from SQL, call refill
// + tryConsume, persist updated state back, gate the RPC.

export class CredentialVault extends DurableObject<Env> implements VaultStoreRpc {
  private kekPromise: Promise<CryptoKey> | null = null;
  /**
   * In-flight proxy-call counter, sharded by `subject_fp` per DoS F2 from
   * the 2026-05-18 adversarial cycle. Pre-this-fix this was a single
   * scalar `private inflight = 0` — one slow-upstream peer could saturate
   * the MAX_INFLIGHT cap and deny every other peer on the same DO. Now
   * each peer has its own per-(subject_fp) bucket against MAX_INFLIGHT;
   * entries are removed when the count returns to zero so the Map can't
   * grow unboundedly under unique-subject probing. Per cloister-6f21dc.
   */
  private inflightBySubject = new Map<string, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    // Rate-bucket table provisioned alongside credentials. Same SQL
    // Storage API; idempotent CREATE. tokens stored as REAL because
    // refill is sub-token-precise (10/sec means each ms is 0.01 token).
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS rate_buckets (
        subject_fp     TEXT    PRIMARY KEY,
        tokens         REAL    NOT NULL,
        last_refill_ms INTEGER NOT NULL
      )
    `);

    // Each service's declared rate, kept for each caller of it
    // (`rateLimitPerMinute`, ADR-0082, amended 2026-12-23): a bucket per
    // (subject, service), beside the subject's own budget above.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS service_rate_buckets (
        subject_fp     TEXT    NOT NULL,
        service        TEXT    NOT NULL,
        tokens         REAL    NOT NULL,
        last_refill_ms INTEGER NOT NULL,
        PRIMARY KEY (subject_fp, service)
      )
    `);

    // Vault-state table: scalar key/value pairs that need to survive
    // DO eviction. Currently used to pin the source of the key the vault
    // takes (`#holdKeySource`), so a config-write attacker can't swap the
    // spec between DO instantiations (cloister-fbc6eb / notme-69b3fd).
    // Per ADR-0014 v2 — the URL spec is a deployment-time decision,
    // not a runtime one. Schema: `(key TEXT PRIMARY KEY, value TEXT)`.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS vault_state (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);

    // Provision the credentials table once per DO lifetime. Composite PK
    // is `(subject_fp, service)` — every row is namespaced by the
    // verified caller's cert fingerprint. See file header for the
    // rationale (cloister-26546a, defense-in-depth against shared-
    // binding manifest mistakes).
    //
    // Same SQL Storage API shape as BeadStore / TrustStore / BlobStore.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS credentials (
        subject_fp TEXT NOT NULL,
        service TEXT NOT NULL,
        upstream TEXT NOT NULL,
        sealed_secret TEXT NOT NULL,
        allowed_subs_json TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (subject_fp, service)
      )
    `);

    // Defensive migration: if the table existed previously with an OLDER
    // shape, the CREATE TABLE IF NOT EXISTS above is a no-op and we'd
    // silently retain it. Two older shapes exist: a single PK `service`
    // with no `subject_fp` column (unsafe across subjects), and rows of
    // ready-made headers in `sealed_headers` (ADR-0082: a row now holds the
    // secret, and the declaration decides how it is presented). Detect either
    // via PRAGMA table_info and recreate destructively. Pre-1.0; nothing in
    // production writes credentials yet, and the dev seed writes its one
    // again on first use. Runs once per DO lifetime so the cost is negligible.
    const cols = ctx.storage.sql
      .exec("PRAGMA table_info(credentials)")
      .toArray() as unknown as Array<{ name: string }>;
    const hasSubjectFp = cols.some((c) => c.name === "subject_fp");
    const hasSealedSecret = cols.some((c) => c.name === "sealed_secret");
    if (cols.length > 0 && (!hasSubjectFp || !hasSealedSecret)) {
      ctx.storage.sql.exec("DROP TABLE credentials");
      ctx.storage.sql.exec(`
        CREATE TABLE credentials (
          subject_fp TEXT NOT NULL,
          service TEXT NOT NULL,
          upstream TEXT NOT NULL,
          sealed_secret TEXT NOT NULL,
          allowed_subs_json TEXT NOT NULL,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now')),
          PRIMARY KEY (subject_fp, service)
        )
      `);
    }
  }

  /**
   * Token-bucket budget consume. Per-subject_fp, persisted in SQL so a
   * DO eviction doesn't reset an attacker's budget. Workerd serializes
   * RPC handlers per DO id, so the SELECT/UPSERT pair is atomic without
   * a transaction. Math lives in vault/src/rate-bucket.ts as pure
   * functions (refillBucket + tryConsume); this method is the
   * persistence + log-emit shim.
   *
   * Open: the rate_buckets table grows with unique subject_fps. Pre-1.0
   * this is bounded by notme's cert-mint rate (itself rate-limited).
   * Filed as future cleanup: LRU eviction or TTL sweep, mirror the
   * seen_nonces retention sweep playbook.
   */
  #consumeBudget(
    subjectFp: string,
    cost: number,
  ): { ok: true } | { ok: false; retryAfterSec: number } {
    const now = Date.now();
    const rows = this.ctx.storage.sql.exec(
      "SELECT tokens, last_refill_ms FROM rate_buckets WHERE subject_fp = ?",
      subjectFp,
    ).toArray() as unknown as Array<{ tokens: number; last_refill_ms: number }>;

    const prev = rows.length === 0
      ? null
      : { tokens: rows[0]!.tokens, lastRefillMs: rows[0]!.last_refill_ms };
    const refilled = refillBucket(prev, now, SUBJECT_BUDGET);
    const result = tryConsume(refilled, cost, SUBJECT_BUDGET);

    // Persist updated bucket state regardless of accept/reject so the
    // refill timestamp advances (attacker can't "freeze time" by hammering
    // a depleted bucket).
    this.ctx.storage.sql.exec(
      "INSERT INTO rate_buckets (subject_fp, tokens, last_refill_ms) VALUES (?, ?, ?) ON CONFLICT(subject_fp) DO UPDATE SET tokens = excluded.tokens, last_refill_ms = excluded.last_refill_ms",
      subjectFp,
      result.next.tokens,
      result.next.lastRefillMs,
    );

    if (!result.ok) {
      // Structured emit so an operational-log audit can pick this up without
      // re-parsing a message. cloister-bd7e51: on the shared {target,op,outcome}
      // schema (was an ad-hoc {event:...} shape with camelCase field drift).
      logEvent("warn", {
        target: "vault",
        op: "rate_limit",
        outcome: "reject",
        subject_fp: subjectFp,
        cost,
        tokens_available: Number(refilled.tokens.toFixed(3)),
        retry_after_sec: result.retryAfterSec,
      });
      return { ok: false, retryAfterSec: result.retryAfterSec };
    }
    return { ok: true };
  }

  /**
   * The service's declared rate, for this caller of it: one call from the
   * bucket kept for (subject, service), refilled at the declared rate
   * (`declaredRate`). A service that declares 0 keeps no bucket. The bucket
   * is persisted on accept and on refusal alike, as the subject's budget is,
   * and the SELECT and the upsert run in one RPC handler, which workerd runs
   * to its first await before another starts.
   *
   * A bucket written under a rate since lowered holds no more than the new
   * capacity once refilled; one written under a rate since raised refills
   * toward the new one. Neither is reset by the change.
   */
  #consumeServiceRate(
    subjectFp: string,
    service: string,
    perMinute: number,
  ): { ok: true } | { ok: false; retryAfterSec: number } {
    const limits: BucketLimits | null = declaredRate(perMinute);
    if (limits === null) return { ok: true };
    const now = Date.now();
    const rows = this.ctx.storage.sql.exec(
      "SELECT tokens, last_refill_ms FROM service_rate_buckets WHERE subject_fp = ? AND service = ?",
      subjectFp,
      service,
    ).toArray() as unknown as Array<{ tokens: number; last_refill_ms: number }>;
    const prev: BucketState | null = rows.length === 0
      ? null
      : { tokens: rows[0]!.tokens, lastRefillMs: rows[0]!.last_refill_ms };
    const result = tryConsume(refillBucket(prev, now, limits), 1, limits);
    this.ctx.storage.sql.exec(
      "INSERT INTO service_rate_buckets (subject_fp, service, tokens, last_refill_ms) VALUES (?, ?, ?, ?) ON CONFLICT(subject_fp, service) DO UPDATE SET tokens = excluded.tokens, last_refill_ms = excluded.last_refill_ms",
      subjectFp,
      service,
      result.next.tokens,
      result.next.lastRefillMs,
    );
    return result.ok ? { ok: true } : { ok: false, retryAfterSec: result.retryAfterSec };
  }

  /**
   * Burst gate: workerd serializes handler dispatch per DO, but proxy's
   * upstream await yields, letting more handlers queue. Cap concurrent
   * in-flight RPCs **per subject_fp** so a slow-upstream attack from one
   * peer can't deny every other peer (DoS F2 from the 2026-05-18 cycle;
   * pre-fix this was a single shared scalar). Each verified peer gets
   * its own MAX_INFLIGHT allowance.
   */
  #checkInflight(subjectFp: string): { ok: true } | { ok: false } {
    const current = this.inflightBySubject.get(subjectFp) ?? 0;
    if (current >= RATE_LIMITS.MAX_INFLIGHT) {
      logEvent("warn", {
        target: "vault",
        op: "inflight_gate",
        outcome: "reject",
        subject_fp: subjectFp,
        inflight: current,
        cap: RATE_LIMITS.MAX_INFLIGHT,
      });
      return { ok: false };
    }
    return { ok: true };
  }

  #incInflight(subjectFp: string): void {
    this.inflightBySubject.set(subjectFp, (this.inflightBySubject.get(subjectFp) ?? 0) + 1);
  }

  /**
   * Decrement + GC: when a subject's count returns to 0 the entry is
   * removed so the Map can't grow unboundedly under unique-subject
   * probing (related to the keystore-cache concern in cloister-d9a3c6
   * resolved earlier — same "Map of state keyed by attacker-controlled
   * identifier" footgun).
   */
  #decInflight(subjectFp: string): void {
    const next = (this.inflightBySubject.get(subjectFp) ?? 1) - 1;
    if (next <= 0) this.inflightBySubject.delete(subjectFp);
    else this.inflightBySubject.set(subjectFp, next);
  }

  /**
   * Build the storage adapter the pure `vault/` library expects, bound
   * to a specific verified subject fingerprint. Every (subjectFp,
   * service) tuple is its own row; the adapter scopes all CRUD to that
   * subject so the library never sees cross-subject data.
   */
  #storageFor(subjectFp: string): VaultStorage {
    return {
      get: (service: string) => this.#readRow(subjectFp, service),
      put: (service: string, cred: StoredCredential) =>
        this.#writeRow(subjectFp, service, cred),
      delete: (service: string) => this.#deleteRow(subjectFp, service),
      list: () => this.#listRows(subjectFp),
    };
  }

  async putCredential(
    subjectFp: string,
    service: string,
    cred: { upstream: string; credential: string; username?: string; allowedSubs: string[] },
  ): Promise<void> {
    assertSubjectFp(subjectFp);
    // F1 gate: token-bucket budget. Write cost (3) — encrypt + SQL.
    const b = this.#consumeBudget(subjectFp, RATE_LIMITS.COST.write);
    if (!b.ok) throw new Error(`vault: rate limited — retry after ${b.retryAfterSec}s`);
    // F4 gate: reject oversized payloads before they touch encrypt + SQL write
    // (cloister-21b5eb). Without this gate, a single putCredential with
    // a megabyte secret blocks the single-threaded DO on AES-GCM + SQLite
    // write while queueing every co-resident call.
    const v = validateCredentialPayload(cred);
    if (!v.ok) throw new Error(`vault: rejected credential — ${v.reason}`);
    await this.#storageFor(subjectFp).put(service, cred);
  }

  async getCredentialMetadata(
    subjectFp: string,
    service: string,
  ): Promise<{
    upstream: string;
    allowedSubs: string[];
  } | null> {
    assertSubjectFp(subjectFp);
    const b = this.#consumeBudget(subjectFp, RATE_LIMITS.COST.read);
    if (!b.ok) throw new Error(`vault: rate limited — retry after ${b.retryAfterSec}s`);
    const row = await this.#readRow(subjectFp, service);
    if (!row) return null;
    return { upstream: row.upstream, allowedSubs: row.allowedSubs };
  }

  async deleteCredential(subjectFp: string, service: string): Promise<boolean> {
    assertSubjectFp(subjectFp);
    const b = this.#consumeBudget(subjectFp, RATE_LIMITS.COST.read);
    if (!b.ok) throw new Error(`vault: rate limited — retry after ${b.retryAfterSec}s`);
    return this.#deleteRow(subjectFp, service);
  }

  async listServices(subjectFp: string): Promise<string[]> {
    assertSubjectFp(subjectFp);
    const b = this.#consumeBudget(subjectFp, RATE_LIMITS.COST.read);
    if (!b.ok) throw new Error(`vault: rate limited — retry after ${b.retryAfterSec}s`);
    return this.#listRows(subjectFp);
  }

  /**
   * The try at storing the dev seed that is under way, or the one that stored
   * it. Null before the first, and after one that failed.
   */
  #seeding: Promise<void> | null = null;

  /**
   * Dev boot-seed (ADR-0042). When `CLOISTER_MODE === "dev"` and
   * `DEV_VAULT_SEED` is set, the vault stores that credential through its own
   * `putCredential` before it serves its first `proxyRequest`: in-boundary, no
   * external write route. Calls made meanwhile wait for the same try, so each
   * finds what it stored. A try that fails is logged, never thrown, since a
   * bad seed must not stop the calls for a credential the vault holds, and the
   * next call tries again. A no-op outside dev mode, so production is
   * untouched.
   */
  async #maybeDevSeed(): Promise<void> {
    const env = this.env;
    if (env.CLOISTER_MODE !== "dev" || !env.DEV_VAULT_SEED) return;
    this.#seeding ??= this.#storeSeed(env.DEV_VAULT_SEED).then((stored) => {
      if (!stored) this.#seeding = null;
    });
    await this.#seeding;
  }

  /** Store the credential `text` writes. Answers whether it did, and logs which; throws nothing. */
  async #storeSeed(text: string): Promise<boolean> {
    let seed: {
      peerFp: string;
      service: string;
      upstream: string;
      credential: string;
      username?: string;
      allowedSubs?: string[];
    };
    try {
      seed = JSON.parse(text) as typeof seed;
    } catch {
      // lint-allow-silent: JSON.parse's message quotes the text where it
      // stopped, and the seed holds a credential. What it throws is always a
      // SyntaxError, so the outcome says all the error does but the quote.
      logEvent("error", { target: "vault", op: "dev_seed", outcome: "not_json" });
      return false;
    }
    try {
      await this.putCredential(seed.peerFp, seed.service, {
        upstream: seed.upstream,
        credential: seed.credential,
        ...(seed.username !== undefined ? { username: seed.username } : {}),
        allowedSubs: seed.allowedSubs ?? [],
      });
      logEvent("info", { target: "vault", op: "dev_seed", outcome: "seeded", service: seed.service, peer_fp: seed.peerFp });
      return true;
    } catch (e) {
      logEvent("error", { target: "vault", op: "dev_seed", outcome: "failed", err: e });
      return false;
    }
  }

  async proxyRequest(
    subjectFp: string,
    service: string,
    callerSub: string,
    incomingRequest: Request,
    declared: DeclaredService,
    lifeline: ReadableStream,
  ): Promise<VaultOutcome> {
    assertSubjectFp(subjectFp);

    // The caller's request, with a signal that aborts when the caller goes
    // away, which the request to the upstream carries (`lifelineSignal`).
    const caller = new Request(incomingRequest, {
      signal: lifelineSignal(lifeline, (watch) => this.ctx.waitUntil(watch)),
    });

    // In dev mode, the credential DEV_VAULT_SEED gives is stored before any
    // call is served (ADR-0042). No-op outside it.
    await this.#maybeDevSeed();

    // F1 burst gate: concurrent in-flight proxies are capped because
    // each one holds the DO during upstream fetch. Refuse overflow with
    // a 429 (proxyRequest returns what the call came to, `VaultOutcome`,
    // unlike the other RPC methods, which throw).
    const inflight = this.#checkInflight(subjectFp);
    if (!inflight.ok) {
      // denial-audit emit (cloister-fb1ea2): structured log on the denial
      // so an operator can see burst-overflow rates per tenant. Wire
      // body stays constant-shape per the §9.4.b oracle invariant.
      console.log(JSON.stringify(buildDenialAuditEntry({
        event: "rate_limited_burst",
        subjectFp,
        callerSub,
        service,
        retryAfterSec: 1,
      })));
      return {
        kind:     "refused",
        response: errorResponse(
          429,
          JSON.stringify(buildErrorResponse("rate_limited", callerSub, service, null)),
          { "retry-after": "1" },
        ),
      };
    }

    // F1 sustained gate: token-bucket budget. Proxy cost (5) is the
    // highest — it does encrypt + SQL read + upstream fetch.
    const budget = this.#consumeBudget(subjectFp, RATE_LIMITS.COST.proxy);
    if (!budget.ok) {
      console.log(JSON.stringify(buildDenialAuditEntry({
        event: "rate_limited",
        subjectFp,
        callerSub,
        service,
        retryAfterSec: budget.retryAfterSec,
      })));
      return {
        kind:     "refused",
        response: errorResponse(
          429,
          JSON.stringify(buildErrorResponse("rate_limited", callerSub, service, null)),
          { "retry-after": String(budget.retryAfterSec) },
        ),
      };
    }

    // The service's declared rate, for this caller (ADR-0082, amended
    // 2026-12-23). It runs after the subject's own budget, so a call it
    // refuses has spent that budget's cost too, as a call the upstream
    // answers has.
    const rate = this.#consumeServiceRate(subjectFp, service, declared.rateLimitPerMinute);
    if (!rate.ok) {
      console.log(JSON.stringify(buildDenialAuditEntry({
        event: "service_rate_limited",
        subjectFp,
        callerSub,
        service,
        retryAfterSec: rate.retryAfterSec,
      })));
      return {
        kind:     "refused",
        response: errorResponse(
          429,
          JSON.stringify(buildErrorResponse("rate_limited", callerSub, service, null)),
          { "retry-after": String(rate.retryAfterSec) },
        ),
      };
    }

    this.#incInflight(subjectFp);
    try {
      return await this.#proxyRequestInner(subjectFp, service, callerSub, caller, declared);
    } finally {
      this.#decInflight(subjectFp);
    }
  }

  async #proxyRequestInner(
    subjectFp: string,
    service: string,
    callerSub: string,
    caller: Request,
    declared: DeclaredService,
  ): Promise<VaultOutcome> {
    const row = this.ctx.storage.sql.exec(
      "SELECT upstream, sealed_secret, allowed_subs_json FROM credentials WHERE subject_fp = ? AND service = ?",
      subjectFp,
      service,
    ).toArray() as unknown as StoredRow[];

    // ── cloister-aa9376: constant-shape rejection (mirrors disclosure §9.4.b) ─
    //
    // Two rejection paths used to distinguish — 403 for "row exists but
    // callerSub not in allowedSubs," 404 for "no row at all." That status
    // code split is a single-bit oracle that enumerates the service-name
    // namespace under a verified subject_fp (compromised in-cluster bundle
    // holding A's lease but excluded from A's allowedSubs for every
    // service). The bit composes with the planned in-cluster bundle Worker
    // future — P2 today, P1 the moment the first such bundle ships.
    //
    // Closure: collapse both rejections to a byte-identical 404
    // (`buildErrorResponse("not_found", ...)`) with the same wire shape.
    // Internal audit still distinguishes via structured logs at the call
    // site (proxyRequest's pre-#proxyRequestInner emit captures
    // callerSub + service + outcome) — only the wire collapses.
    //
    // Timing equalizer: both branches now run `checkAccess` so the per-
    // branch CPU profile matches at workerd's 1ms quantization floor.

    if (row.length === 0) {
      // Run the same shape of work as the row-present path so timing
      // doesn't leak existence. checkAccess against [] is always false;
      // result is intentionally discarded.
      void checkAccess([], callerSub);
      // denial-audit emit (cloister-fb1ea2): structured log distinguishes
      // missing-credential from ACL-deny INTERNALLY; the wire body
      // stays byte-identical per §9.4.b.
      console.log(JSON.stringify(buildDenialAuditEntry({
        event: "credential_missing",
        subjectFp,
        callerSub,
        service,
      })));
      return {
        kind:     "refused",
        response: errorResponse(
          404,
          JSON.stringify(buildErrorResponse("not_found", callerSub, service, null)),
        ),
      };
    }

    const sealedJson = row[0].sealed_secret;
    const upstream   = row[0].upstream;
    const allowedSubs = JSON.parse(row[0].allowed_subs_json) as string[];

    if (!checkAccess(allowedSubs, callerSub)) {
      // Byte-identical to the no-row branch above. `buildErrorResponse`
      // omits `_cred` by construction (pinned by
      // test/security/prompt-injection.test.ts scenario 2), so this
      // path cannot leak upstream / headers / allowedSubs into the wire.
      console.log(JSON.stringify(buildDenialAuditEntry({
        event: "credential_denied",
        subjectFp,
        callerSub,
        service,
      })));
      return {
        kind:     "refused",
        response: errorResponse(
          404,
          JSON.stringify(buildErrorResponse("not_found", callerSub, service, null)),
        ),
      };
    }

    // A credential is only ever sent to the upstream it was stored for
    // (ADR-0082 §2). A declaration that names another base, from a changed
    // manifest or a forged one, gets the same constant-shape 404.
    if (!sameUpstream(upstream, declared.upstreamBaseUrl)) {
      console.log(JSON.stringify(buildDenialAuditEntry({
        event: "credential_upstream_mismatch",
        subjectFp,
        callerSub,
        service,
      })));
      return {
        kind:     "refused",
        response: errorResponse(
          404,
          JSON.stringify(buildErrorResponse("not_found", callerSub, service, null)),
        ),
      };
    }

    const kek = await this.#getKEK();
    const sealed = JSON.parse(sealedJson) as SealedCredential;
    const secret = await decrypt(sealed, kek);
    // The vault carries only a secret it would store (`secretRefusal`, the
    // rule `putCredential` holds it to). One stored before a rule, or read
    // back damaged, is the vault's failure and not the caller's request: the
    // call is refused before anything is sent, with the 502 the spec gives a
    // vault that could not make the request (Shape U), and the reason, which
    // names a rule and never the value, stays in the vault's log (ADR-0082,
    // amended 2026-12-21).
    const unusable = secretRefusal(secret);
    if (unusable !== null) {
      logEvent("error", {
        target:     "vault",
        op:         "proxy_request",
        outcome:    "stored_secret_refused",
        subject_fp: subjectFp,
        service,
        reason:     unusable,
      });
      return { kind: "refused", response: errorResponse(502, SHAPE_U_ERROR_BODY) };
    }

    // The one injection (ADR-0082 §1): the declared strategy, the declared
    // base, the parsed path and the caller's query and headers.
    let proxyReq: Request;
    try {
      const out = injectCredential({
        injection:    declared.injection,
        credential:   secret.credential,
        username:     secret.username ?? service,
        upstreamBase: upstream,
        request: {
          method:       caller.method,
          upstreamPath: declared.upstreamPath,
          search:       new URL(caller.url).search,
          headers:      caller.headers,
        },
      });
      proxyReq = await outboundRequest(out, caller);
    } catch (e) {
      if (!(e instanceof InjectionRefused)) throw e;
      console.log(JSON.stringify(buildDenialAuditEntry({
        event:  "request_refused",
        subjectFp,
        callerSub,
        service,
        reason: e.message,
      })));
      return {
        kind:     "refused",
        response: errorResponse(400, JSON.stringify({ error: "bad_request", reason: e.message })),
      };
    }
    // The upstream's answer returns as it gave it, but for the fields of its
    // connection and the state it sets for the credential, which stay here
    // (`returnedResponse`; ADR-0082, amended 2026-12-21, and ADR-0002, amended
    // 2026-12-26). A request its caller stopped waiting for is stopped, and
    // the gateway that would record the call has gone with its caller, so the
    // vault records it (ADR-0082, amended again 2026-12-23).
    const outcome = await requestUpstream(proxyReq, (r) => fetch(r), "vault");
    if (outcome.kind === "stopped") {
      logEvent("info", {
        target:     "vault",
        op:         "proxy_request",
        outcome:    "stopped",
        subject_fp: subjectFp,
        service,
        err:        caller.signal.reason,
      });
    }
    return outcome;
  }

  override async fetch(_request: Request): Promise<Response> {
    return new Response("credential-vault: no inbound HTTP surface; use RPC", {
      status: 405,
      headers: { "content-type": "text/plain" },
    });
  }

  #getKEK(): Promise<CryptoKey> {
    if (!this.kekPromise) {
      // The vault holds to the source of the key it takes, which blocks the
      // config-write attack path (notme-69b3fd / cloister-fbc6eb): a
      // deployment that flips spec from `keychain://prod` to `env://ATTACKER`
      // between DO evictions would otherwise silently mint a new KEK from
      // attacker-controlled bytes. A source other than the pinned one is
      // refused before its key is read, and the source is pinned once the
      // vault takes the key, so a source whose key it refuses or cannot read
      // is never pinned (ADR-0014, amended 2026-12-23). Each check is one
      // SELECT and a compare, each time the vault derives its key.
      const source: KeySource = {
        spec: kekSourceSpec(this.env),
        tenantScoped: kekTenantScoped(this.env) ? "1" : "0",
      };
      this.#holdKeySource(source, "check");

      // Memoize the in-flight derive so concurrent callers share work.
      // CRITICAL: clear the slot on rejection — otherwise a single
      // transient helper flake at cold-start caches a rejected promise
      // for the DO instance lifetime, turning a recoverable failure into
      // a vault-wide outage with no retry path (cloister-2176e4 / dos-friend
      // pilot finding F3). The `=== p` guard handles the race where
      // another caller has already started a fresh derive.
      const p = vaultKekSource(this.env, this.ctx.id)
        .resolve()
        .then(deriveKEK)
        .then((kek) => this.#heldKey(kek))
        .then((kek) => {
          this.#holdKeySource(source, "pin");
          return kek;
        });
      p.catch(() => {
        if (this.kekPromise === p) this.kekPromise = null;
      });
      this.kekPromise = p;
    }
    return this.kekPromise;
  }

  /**
   * `kek`, when every credential this vault holds is sealed under it. A vault
   * that holds one the key does not unseal refuses the key, before it seals
   * anything under it: credentials sealed under two keys could not all be
   * opened under either, and nothing would say so until a call for one of
   * them failed. `unseals` asks each credential's wrapped data key, which
   * opens under the key it was sealed with and no other, and opens no secret.
   * A vault that holds none takes the key it is given. This runs each time
   * the vault derives its key, which it keeps for the instance's life once it
   * takes one, and asks each credential once.
   *
   * A source whose key changed gives another key, and so does one whose bytes
   * changed: the vault takes the bytes its source gives as they are (ADR-0014,
   * amended 2026-12-23). The pin below holds the source, not the key, and
   * pins none whose key this refuses. The refusal names neither the spec nor
   * anything of the key, and it is not cached: the next call that needs the
   * key resolves it again, so a source set right is read without a restart.
   */
  async #heldKey(kek: CryptoKey): Promise<CryptoKey> {
    const held = this.ctx.storage.sql
      .exec("SELECT sealed_secret FROM credentials")
      .toArray() as unknown as Array<{ sealed_secret: string }>;
    let unsealed = 0;
    for (const row of held) {
      if (await unseals(JSON.parse(row.sealed_secret) as SealedCredential, kek)) unsealed += 1;
    }
    if (unsealed === held.length) return kek;
    logEvent("error", {
      target:  "vault",
      op:      "derive_kek",
      outcome: "key_does_not_unseal",
      held:    held.length,
      unsealed,
    });
    throw new Error(
      "vault: the key VAULT_KEK_SOURCE gives does not unseal every credential this vault holds, so the vault uses it " +
        "for nothing. The vault takes the bytes its source gives as its key: a source whose key or whose bytes changed " +
        "gives another key (ADR-0014, amended 2026-12-23). Give the source the key they were sealed under; to rotate, " +
        "reset credentials (DELETE FROM credentials) and store each again.",
    );
  }

  /**
   * Refuse a key source other than the one the vault took its key from and,
   * with `"pin"`, pin each part of `source` that is not pinned yet. `#getKEK`
   * checks before it reads a key and pins once the vault takes it
   * (`#heldKey`), so a source whose key the vault refuses or cannot read is
   * never pinned (ADR-0014, amended 2026-12-23). The source is the spec and
   * the VAULT_KEK_TENANT_SCOPED flag, each pinned in `vault_state` under its
   * own key, since each changes the key the vault derives. One whose pin was
   * cleared is pinned again when the vault next takes a key, and the other is
   * kept.
   *
   * Per cloister-fbc6eb (migrated from notme-69b3fd): a config-write
   * attacker can swap VAULT_KEK_SOURCE from `keychain://prod` to
   * `env://ATTACKER` between DO instantiations. Without this pin, the
   * new DO derives a KEK from attacker-controlled bytes and silently
   * accepts new sealed credentials under that key. With the pin, the
   * spec mismatch surfaces as a hard `Error` at the next KEK derive —
   * the operator sees it in `wrangler tail`. While the vault holds a
   * credential, `#heldKey` refuses such a key too, pinned or not.
   *
   * Rotation playbook (intentional spec change): manually
   * `DELETE FROM vault_state WHERE key = 'kek_source'`, then redeploy
   * with the new spec. The OLD sealed credentials in `credentials`
   * become undecryptable under the new KEK; operators MUST also
   * `DELETE FROM credentials` and re-upload, OR ship a `rotateKEK()`
   * admin RPC (deferred follow-up — out of scope for this bead).
   */
  #holdKeySource(source: KeySource, mode: "check" | "pin"): void {
    const rows = this.ctx.storage.sql.exec(
      "SELECT key, value FROM vault_state WHERE key IN ('kek_source', 'kek_tenant_scoped')",
    ).toArray() as unknown as Array<{ key: string; value: string }>;

    const pinned = new Map(rows.map((r) => [r.key, r.value]));
    const pinnedSpec = pinned.get("kek_source");
    const pinnedTenantScoped = pinned.get("kek_tenant_scoped");

    if (pinnedSpec !== undefined && pinnedSpec !== source.spec) {
      // Neither spec is named. A helper's spec names the item its key is kept
      // in, which the key source's refusals of a helper's answer leave out,
      // naming its scheme alone (vault/src/kek-source.ts), and the route logs
      // this refusal (VaultDoCredentialStore.forward).
      throw new Error(
        "vault: VAULT_KEK_SOURCE pin mismatch — the DO storage records another " +
          "key source than the one env currently provides."
          + " This DO took its key from a different spec. "
          + "A spec change between DO instantiations is the config-write "
          + "attack path described by notme-69b3fd / cloister-fbc6eb — refusing "
          + "to derive a new KEK silently. To intentionally rotate: clear the "
          + "pin (DELETE FROM vault_state WHERE key='kek_source') and reset "
          + "credentials (DELETE FROM credentials) — the existing sealed rows "
          + "become undecryptable under the new KEK.",
      );
    }

    if (pinnedTenantScoped !== undefined && pinnedTenantScoped !== source.tenantScoped) {
      throw new Error(
        "vault: VAULT_KEK_TENANT_SCOPED pin mismatch — the DO storage records " +
          `kek_tenant_scoped=${JSON.stringify(pinnedTenantScoped)} but env ` +
          `currently provides ${JSON.stringify(source.tenantScoped)}.` +
          " Toggling this flag mid-lifetime changes the derived KEK " +
          "(per ADR-0030 §A3 HKDF), making existing sealed credentials " +
          "undecryptable. To intentionally flip: clear the pin " +
          "(DELETE FROM vault_state WHERE key='kek_tenant_scoped') and reset " +
          "credentials (DELETE FROM credentials).",
      );
    }

    if (mode === "check") return;
    if (pinnedSpec === undefined) {
      this.ctx.storage.sql.exec(
        "INSERT INTO vault_state (key, value) VALUES ('kek_source', ?)",
        source.spec,
      );
    }
    if (pinnedTenantScoped === undefined) {
      this.ctx.storage.sql.exec(
        "INSERT INTO vault_state (key, value) VALUES ('kek_tenant_scoped', ?)",
        source.tenantScoped,
      );
    }
  }

  async #readRow(subjectFp: string, service: string): Promise<StoredCredential | null> {
    const rows = this.ctx.storage.sql.exec(
      "SELECT upstream, sealed_secret, allowed_subs_json FROM credentials WHERE subject_fp = ? AND service = ?",
      subjectFp,
      service,
    ).toArray() as unknown as StoredRow[];
    if (rows.length === 0) return null;
    // Metadata only: the secret stays sealed, and is opened only to inject it.
    return {
      upstream: rows[0].upstream,
      credential: "",
      allowedSubs: JSON.parse(rows[0].allowed_subs_json),
    };
  }

  async #writeRow(
    subjectFp: string,
    service: string,
    cred: StoredCredential,
  ): Promise<void> {
    const kek = await this.#getKEK();
    const sealed = await encrypt(
      cred.username !== undefined
        ? { credential: cred.credential, username: cred.username }
        : { credential: cred.credential },
      kek,
    );

    this.ctx.storage.sql.exec(
      `INSERT INTO credentials (subject_fp, service, upstream, sealed_secret, allowed_subs_json)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(subject_fp, service) DO UPDATE SET
         upstream = excluded.upstream,
         sealed_secret = excluded.sealed_secret,
         allowed_subs_json = excluded.allowed_subs_json,
         updated_at = datetime('now')`,
      subjectFp,
      service,
      cred.upstream,
      JSON.stringify(sealed),
      JSON.stringify(cred.allowedSubs),
    );
  }

  async #deleteRow(subjectFp: string, service: string): Promise<boolean> {
    const result = this.ctx.storage.sql.exec(
      "DELETE FROM credentials WHERE subject_fp = ? AND service = ?",
      subjectFp,
      service,
    );
    return result.rowsWritten > 0;
  }

  async #listRows(subjectFp: string): Promise<string[]> {
    return this.ctx.storage.sql.exec(
      "SELECT service FROM credentials WHERE subject_fp = ? ORDER BY service",
      subjectFp,
    )
      .toArray()
      .map((r) => (r as unknown as { service: string }).service);
  }
}

/**
 * Where the vault instance that `id` names reads its key from (ADR-0014).
 *
 * `VAULT_KEK_SOURCE` is a non-empty URL spec, and the key is read from where
 * it says (ADR-0014 v2, amended 2026-05-12 / cloister-125199): the legacy
 * `VAULT_KEK_SECRET`, a binding of a fixed name holding the key, is gone. Dev
 * contributors run `cloister dev bootstrap`, which writes `env://DEV_VAULT_KEK`
 * and a generated key into `.env.local` for `wrangler dev`. Under workerd the
 * gateway's host declares the spec in cluster.toml, and the variable an
 * `env://` spec names as a secret, which the render binds (ADR-0090 §5,
 * amended 2026-12-20). On Cloudflare it is the deployment's VAULT_KEK_SOURCE,
 * which wrangler.toml declares. Empty or unset throws, with a message that
 * says where to set it.
 *
 * ## Tenant-scoped KEK (ADR-0030 §A3, opt-in via `VAULT_KEK_TENANT_SCOPED=1`)
 *
 * Under it the key is HKDF-derived from the spec's root for the tenant the
 * instance's name names (`buildKekScopeSource`'s cluster scope), so each
 * tenant's vault holds a different key while the operator manages one root.
 * The name is the `bundleIdName` the instance is reached by (ADR-0021).
 * workerd gives an instance the name of the stub that woke it, when that stub
 * was made by name (`idFromName`, `getByName`). One woken through an id with
 * none (`idFromString`, `newUniqueId`) has none, even when the id is a name's,
 * and it derives no key: the call that needs one fails (ADR-0030 §A3, amended
 * 2026-12-21). A tenant to fall back on would give it another tenant's key,
 * or one every nameless instance shares, by which stub woke it.
 * `lint:vault-id-source` holds the gateway's code to ids made by name, and
 * test/security/cross-tenant-vault.test.ts holds both halves in workerd.
 *
 * It is opt-in to keep existing data readable: turning it on changes every
 * tenant's key, so credentials sealed before it cannot be opened after it.
 * Operators turning it on must migrate their stored credentials, which is
 * their explicit decision under threat-model §13.7.3. Off (unset, or not
 * "1"), one key serves every instance: ADR-0021's `idFromName(bundleIdName)`
 * still gives each bundle its own storage, and only the key is shared. That
 * is acceptable for the OSS-launch default and insufficient against
 * compromise of the cluster master, the trade-off threat-model §13.7.3 states.
 */
export function vaultKekSource(env: Env, id: DurableObjectId): KekSource {
  const kekEnv = kekSourceEnv(env);
  const explicit = kekSourceSpec(env);
  if (explicit.length === 0) {
    throw new Error(
      "vault: VAULT_KEK_SOURCE is unset, so the vault has no key (ADR-0014). It names where the key is: " +
        `env://NAME, the variable NAME, or a key the helper bound as KEK_HELPER resolves (${HELPER_SCHEMES.join(", ")}). ` +
        "Under workerd it is a configuration value of the gateway's host, declared in cluster.toml (ADR-0090 §5); " +
        "under wrangler dev, `cloister dev bootstrap` writes one into .env.local; on Cloudflare it is the " +
        "deployment's VAULT_KEK_SOURCE, which wrangler.toml declares.",
    );
  }
  if (!kekTenantScoped(env)) return buildKekSource(explicit, kekEnv);
  // The cluster tier of ADR-0030 §A3: the vault reads no service-tier key,
  // which the operator provisions per service.
  if (id.name === undefined) {
    throw new Error(
      "vault: VAULT_KEK_TENANT_SCOPED derives each vault's key from its name, and this vault was woken through an id " +
        "with none (idFromString or newUniqueId), so it derives no key. A vault is reached by its name: " +
        "idFromName(bundleIdName) or getByName (ADR-0021; ADR-0030 §A3, amended 2026-12-21).",
    );
  }
  return buildKekScopeSource({ kind: "cluster", tenantName: id.name }, explicit, new Map(), kekEnv);
}

/**
 * Where the vault reads its key from, as the vault pins it: the spec
 * (`kekSourceSpec`) and the tenant flag (`kekTenantScoped`), written "1" or
 * "0". Each changes the key the vault derives.
 */
type KeySource = { spec: string; tenantScoped: "0" | "1" };

/**
 * The KEK source spec the environment gives, trimmed, and "" when it gives
 * none. The pin and the KEK are both derived from this one reading. Under
 * workerd the binding is null when the gateway's host declares the value and
 * its process lacks the variable (ADR-0090 §5), which is none as well.
 */
export function kekSourceSpec(env: Pick<Env, "VAULT_KEK_SOURCE">): string {
  return typeof env.VAULT_KEK_SOURCE === "string" ? env.VAULT_KEK_SOURCE.trim() : "";
}

/**
 * What the vault reads its key from (vault/src/kek-source.ts): the text an
 * env:// spec names, read by the name the spec gives, and the helper, read by
 * its own and addressed where the host dials it (ADR-0075 §18), with the
 * caller token the vault sends it (`kekHelperToken`). The spec is a
 * configuration value, and a deployment's secret, so no path's file holds the
 * name it gives (ADR-0090 §8, amended 2026-12-09). Under workerd the render
 * binds the variable a literal env:// spec of the gateway's host names
 * (`keySourceVariable`, cli/lib/cluster/gateway-config.mjs; ADR-0090 §5,
 * amended 2026-12-20), and dev/test/serve-local.test.mjs reads a key through
 * this function and `kekSourceSpec` on the config it renders.
 */
export function kekSourceEnv(env: Env): KekSourceEnv {
  return {
    text: (name: ConfiguredName) => bindingText(env, name),
    helper: env.KEK_HELPER,
    helperToken: kekHelperToken(env),
    helperUrl: (path) => addressed(env, "KEK_HELPER", path),
  };
}

/**
 * The caller token the vault sends the key helper (ADR-0019, amended
 * 2026-12-23): the text bound as KEK_HELPER_TOKEN, as written, and undefined
 * when none is. Under workerd the render binds the empty text when the
 * gateway's host declares none, and the binding is null when the host
 * declares it and its process lacks the variable (ADR-0090 §5): neither is a
 * token. The key source asks the helper nothing without one, and refuses a
 * token that is no bearer token (`bearerTokenProblem`, vault/src/kek-source.ts).
 */
export function kekHelperToken(env: Pick<Env, "KEK_HELPER_TOKEN">): string | undefined {
  return typeof env.KEK_HELPER_TOKEN === "string" && env.KEK_HELPER_TOKEN.length > 0 ? env.KEK_HELPER_TOKEN : undefined;
}

/**
 * Whether the environment derives the KEK per tenant (ADR-0030 §A3): "1",
 * trimmed, and nothing else. The pin and the KEK are both derived from this
 * one reading. Unset, empty and null derive one KEK for the cluster; null is
 * what workerd binds when the gateway's host declares the value and its
 * process lacks the variable (ADR-0090 §5).
 */
export function kekTenantScoped(env: Pick<Env, "VAULT_KEK_TENANT_SCOPED">): boolean {
  return typeof env.VAULT_KEK_TENANT_SCOPED === "string" && env.VAULT_KEK_TENANT_SCOPED.trim() === "1";
}

/**
 * Guard the load-bearing assumption: every RPC method takes a
 * non-empty subject fingerprint, and the DO refuses to operate
 * without one.
 *
 * This isn't authentication — the DO trusts what's passed (see file
 * header). It's a contract check: a caller forgetting to thread
 * `VerifiedLease.peerFp` through can't accidentally collapse to a
 * global namespace by passing `""`. Fail loud at the call site rather
 * than silent on the SQL row.
 */
function assertSubjectFp(subjectFp: string): void {
  if (typeof subjectFp !== "string" || subjectFp.length === 0) {
    throw new Error("vault: subjectFp is required and must be non-empty");
  }
  // Reject control characters — same family of injection concerns as
  // checkAccess (vault/src/vault.ts:137). subject_fp goes straight into
  // a SQL parameter, so the SQL driver handles quoting, but a control
  // char in here is a sign of upstream mishandling.
  if (/[\x00-\x1f]/.test(subjectFp)) {
    throw new Error("vault: subjectFp contains control characters");
  }
}
