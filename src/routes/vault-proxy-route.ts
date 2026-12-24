// src/routes/vault-proxy-route.ts — EdgeRoute wrapper for the
// `cloister/credential-isolation/v1` capability (ADR-0024).
//
//   match(): path starts with `/vault/proxy/`
//   handle(), each gate refusing in the shape of its class (`refused`):
//     1. The pre-auth burst limit, per source address.
//     2. The body, read once (`receivedBody`).
//     3. The lease (`LeaseVerifier`), which every call needs.
//     4. The service the path names (`parseVaultProxyPath`), as the
//        declaration has it (`ServiceResolver`), and the declaration's
//        `defaultAllowedSubs`.
//     5. An audit passthrough goes to its upstream with the caller's own
//        credential. Every other call goes to the vault's Durable Object
//        (`CredentialStore.forward`), which holds the credential, applies
//        the service's declared rate and makes the request: the one path a
//        credential takes (ADR-0082, amended 2026-12-23).
//
// The route is composition-root-driven: dependencies are passed in
// (CredentialStore, ServiceResolver, the passthrough's UpstreamFetcher,
// receipts, metrics, the lease verifier). Defaults are safe-closed: an empty
// service registry refuses every call with 404, and with no vault bound a
// call that needs a credential is refused with 503.

import { checkAccess } from "../../vault/src/vault.ts";
import { buildDenialAuditEntry } from "../../vault/src/handler.ts";
import { gateAndVerify, ERR_CA_UNAVAILABLE, type LeasePolicy, type VerifiedLease } from "./lease-middleware.ts";
import { scopeOf, type Scope } from "./lease-scope.ts";
import { preAuthBurstLimit } from "./pre-auth-budget.ts";
import { claimMatcher, type EdgeRoute } from "../router.ts";
import type { Env } from "../types.ts";
import { logEvent } from "../obs/log.ts";
import {
  CONSTANT_TIME_ERROR_BODY,
  SHAPE_U_ERROR_BODY,
  errorResponse,
  parseVaultProxyPath,
  passthroughToUpstream,
  proxiedResponse,
  wireResponse,
  type MetricEmitter,
  type ReceiptEmitter,
  type UpstreamFetcher,
  type VaultProxyService,
} from "./vault-proxy.ts";
import type { CredentialStore } from "./vault-proxy-credential-store.ts";
import { VaultDoCredentialStore } from "./vault-do-credential-store.ts";
import type { DeclaredService } from "../../vault/src/inject.ts";
import { FIXED_MOUNTS } from "../manifest/route-claims.ts";

/**
 * Resolve a service name (`openai`, `anthropic`, ...) to its
 * `VaultProxyService` config. Returns null when the service isn't
 * declared. The route's composition root supplies one — production
 * reads from the manifest (`buildServiceRegistry`), tests pass a
 * Map-backed resolver.
 */
export type ServiceResolver = (serviceName: string) => VaultProxyService | null;

/**
 * Verify the lease on an incoming request. The gateway checks it with the
 * lease gate, for the policy it declares (`gatedLeaseVerifier`); tests pass a
 * stub that synthesizes a `VerifiedLease` without standing up a
 * real CA bundle + TrustStore. Every call needs a lease: the verifier
 * refuses one it cannot verify with 401, and answers 503 when it cannot
 * verify at all (no CA bundle).
 */
export type LeaseVerifier = (
  request: Request,
  body: Uint8Array,
  env: Env,
  parsed: { service: string; upstreamPath: string } | null,
) => Promise<{ ok: true; lease: VerifiedLease } | { ok: false; status: 401 | 503 }>;

/**
 * Default `bundleIdName` for vault-DO auto-selection. Per ADR-0021 each
 * distinct value yields an independent `env.VAULT_STORE.idFromName(...)`
 * instance. The literal `"router"` is the back-compat default for
 * single-bundle deploys that shipped before X-3 (cloister-6f06cc).
 *
 * Operators override per-route via the manifest's `VaultProxySpec.bundleIdName`
 * (runtime.ts:187 reads + threads through to `VaultProxyRouteDeps.bundleIdName`).
 */
export const DEFAULT_BUNDLE_ID_NAME = "router";

export interface VaultProxyRouteDeps {
  /**
   * The store a call goes to. Left out, it is the vault's Durable Object,
   * when `env.VAULT_STORE` is bound (`VaultDoCredentialStore`). A test passes
   * one to watch what the route sends the vault.
   */
  credentials?:   CredentialStore;
  services?:      ServiceResolver;
  /** What an audit passthrough requests its upstream through; global `fetch` when left out. */
  upstream?:      UpstreamFetcher;
  receipts?:      ReceiptEmitter;
  metrics?:       MetricEmitter;
  /** How a request's lease is checked: the gateway's is `gatedLeaseVerifier` for its declared policy. */
  leaseVerifier:  LeaseVerifier;
  /**
   * Logical bundle name passed to `env.VAULT_STORE.idFromName(...)` when
   * auto-selecting the `VaultDoCredentialStore`. Per ADR-0021 each
   * distinct value yields an independent vault DO instance with
   * independent SQLite + rate buckets + inflight cap. Default + empty
   * string both resolve to `DEFAULT_BUNDLE_ID_NAME` ("router") for
   * back-compat with single-bundle deploys that shipped before X-3
   * (cloister-6f06cc). Manifest-driven via `VaultProxySpec.bundleIdName`.
   */
  bundleIdName?: string;
}

export class VaultProxyRoute implements EdgeRoute {
  private readonly credentials:           CredentialStore | undefined;
  private readonly services:              ServiceResolver;
  private readonly upstream:               UpstreamFetcher;
  private readonly receipts?:              ReceiptEmitter;
  private readonly metrics?:               MetricEmitter;
  private readonly leaseVerifier:          LeaseVerifier;
  /** Manifest-driven bundle name for vault DO addressing (X-3 / ADR-0021). */
  private readonly bundleIdName:           string;
  /**
   * Lazily constructed when `env.VAULT_STORE` is present + the caller
   * didn't pass an explicit `deps.credentials`. Memoized across calls
   * so the per-bundle DO stub doesn't get rebuilt every request.
   * Per cloister-e2a12a (D2 of the DO saga).
   */
  private vaultDoStore: VaultDoCredentialStore | null = null;
  /** Every request beneath the vault proxy's prefix, by any method. */
  private readonly answers = claimMatcher(FIXED_MOUNTS.vaultProxy.claims);

  constructor(deps: VaultProxyRouteDeps) {
    this.credentials          = deps.credentials;
    this.services             = deps.services      ?? (() => null);
    this.upstream             = deps.upstream      ?? { fetch: (r) => fetch(r) };
    this.receipts             = deps.receipts;
    this.metrics              = deps.metrics;
    this.leaseVerifier        = deps.leaseVerifier;
    // Empty string → default (back-compat with VaultProxySpec where
    // operators may omit bundleIdName); explicit non-empty → use it.
    this.bundleIdName         = (deps.bundleIdName ?? "").length > 0
      ? deps.bundleIdName!
      : DEFAULT_BUNDLE_ID_NAME;
  }

  /**
   * Latch — emit the structured "vault binding missing" error log at
   * most once per route instance. Operator misconfiguration deserves
   * a loud signal in `wrangler tail` / CF Workers Logs, but logging
   * the same error per-request would spam. Per cloister-6e6bfb /
   * Obs O-OBS-3 (2026-05-18 adversarial cycle).
   */
  private loggedVaultMissing = false;

  /**
   * Pick the CredentialStore for this request. **Fail-closed** —
   * three branches in priority order:
   *
   * 1. Explicit `deps.credentials` → use it verbatim, and env is ignored.
   *    A test passes a stub to watch what the route sends the vault.
   * 2. `env.VAULT_STORE` binding present → lazily construct a
   *    `VaultDoCredentialStore` with the route's resolved `bundleIdName`
   *    (from `VaultProxySpec.bundleIdName`, defaulting to `"router"`
   *    per ADR-0021 X-3) and memoize. Production path. Plaintext stays
   *    inside the DO trust boundary (ADR-0013 slice-grant); the route
   *    delegates the entire Request via `store.forward(...)` further down.
   * 3. Neither → return `null`, and the call is refused: 503 SHAPE_U, with
   *    a one-shot structured error log so the operator sees the
   *    misconfiguration (Obs O-OBS-3 from the 2026-05-18 adversarial cycle).
   */
  private selectCredentialStore(env: Env): CredentialStore | null {
    if (this.credentials !== undefined)    return this.credentials;
    if (env.VAULT_STORE) {
      this.vaultDoStore ??= new VaultDoCredentialStore({ env, bundleIdName: this.bundleIdName });
      return this.vaultDoStore;
    }
    if (!this.loggedVaultMissing) {
      this.loggedVaultMissing = true;
      // eslint-disable-next-line no-console -- intentional structured emit
      console.error(JSON.stringify({
        kind:    "error",
        source:  "cloister/credential-isolation/v1",
        message: "env.VAULT_STORE binding is absent AND no explicit deps.credentials was passed. " +
                 "Route is failing-closed: every call that needs a credential returns 503 SHAPE_U_ERROR_BODY. " +
                 "Bind VAULT_STORE in wrangler.toml + config.capnp, OR pass " +
                 "deps.credentials explicitly (test path). No further error logs for this route instance.",
        bead:    "cloister-6e6bfb",
      }));
    }
    return null;
  }

  match(request: Request): boolean {
    return this.answers(request);
  }

  async handle(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const parsed = parseVaultProxyPath(url.pathname);

    // ── pre-auth budget (cloister-1d2e89 / notme-693d63) ────────
    //
    // Cheap per-IP burst limit runs BEFORE lease verification. The
    // verify path is expensive (wasm32 cert chain + Ed25519 sig +
    // TrustStore DO RPC for seen-nonces); a flood of well-formed
    // requests with valid signatures would otherwise saturate the
    // gateway before the per-tenant rate-bucket in vault DO could
    // gate them. The pre-auth bucket lives in-memory in the worker
    // isolate — coarse but cheap, and the per-tenant bucket is the
    // durable second line of defense.
    const preAuth = preAuthBurstLimit(request);
    if (!preAuth.ok) {
      console.log(JSON.stringify(buildDenialAuditEntry({
        event: "rate_limited_burst",
        service: parsed?.service,
        reason: "pre-auth IP burst limit (lease-verify protection)",
        retryAfterSec: preAuth.retryAfterSec,
      })));
      return refused(429, CONSTANT_TIME_ERROR_BODY, {
        "retry-after": String(preAuth.retryAfterSec),
      });
    }

    // ── the body ────────────────────────────────────────────────
    //
    // Read once. The lease verifies these bytes, the vault forwards the
    // request that carries them, and the receipt counts them, so the three
    // are one body (`receivedBody`).
    const received = await receivedBody(request);

    // ── lease verification ──────────────────────────────────────
    //
    // The verifier returns ok→VerifiedLease or fail→401/503. We
    // collapse 401 to the constant-shape body to preserve the
    // §9.4.b enumeration-oracle invariant (probing client can't
    // distinguish lease-bad from service-missing).
    const verdict = await this.leaseVerifier(received.request, received.body, env, parsed);
    if (!verdict.ok) {
      // denial-audit emit (cloister-fb1ea2): wire body collapses to
      // constant-shape; the structured log records the distinguishable
      // failure category for operator visibility (401 = lease invalid;
      // 503 = substrate dep down).
      console.log(JSON.stringify(buildDenialAuditEntry({
        event: verdict.status === 503 ? "store_unavailable" : "lease_failed",
        service: parsed?.service,
        reason: `lease verifier status ${verdict.status}`,
      })));
      return refused(verdict.status, CONSTANT_TIME_ERROR_BODY);
    }
    const verifiedLease = verdict.lease;

    // ── the service, as the declaration has it ──────────────────
    //
    // Checked before any request is made, so the vault never sees a call
    // for a service the declaration does not name, and the refusal is the
    // constant Shape R 404 (§9.4.b oracle closure). A path the grammar does
    // not read names no service.
    const serviceConfig = parsed === null
      ? null
      : applyDevPassthrough(applyDevAllowedSubs(this.services(parsed.service), env), env);
    if (parsed === null || serviceConfig === null) {
      console.log(JSON.stringify(buildDenialAuditEntry({
        event: "service_undeclared",
        callerSub: verifiedLease.peerFp,
        service: parsed?.service,
        ...(parsed === null ? { reason: "the path names no service" } : {}),
      })));
      return refused(404, CONSTANT_TIME_ERROR_BODY);
    }
    const { service, upstreamPath } = parsed;

    // Manifest defaultAllowedSubs gate (Bundle F1 / cloister-6ed9ae —
    // 2026-05-18 cycle), at the route, for every call: the vault's per-row
    // allowedSubs (stored at putCredential time) is a different gate, and
    // defense-in-depth on top of this one. Collapses to the same Shape R /
    // 404 constant-shape body the rest of the access-failure outcomes use
    // (X-2 invariant from PR #51).
    if (!checkAccess(serviceConfig.defaultAllowedSubs, verifiedLease.peerFp)) {
      console.log(JSON.stringify(buildDenialAuditEntry({
        event: "manifest_deny",
        callerSub: verifiedLease.peerFp,
        service,
      })));
      return refused(404, CONSTANT_TIME_ERROR_BODY);
    }

    // Audit passthrough (ADR-0040 amendment) — for OAuth-subscription
    // harnesses (Claude Code Max), there is no key to vault. Skip the
    // credential store entirely: forward the caller's OWN request + auth
    // headers to the upstream and emit the receipt. This is audit, not
    // custody — cloister records the call but holds no credential. Runs
    // AFTER lease + service-declaration + allowedSubs gates, so cloister's
    // own access control still applies.
    if (serviceConfig.injection.kind === "passthrough") {
      return proxiedResponse({
        receipts:         this.receipts,
        metrics:          this.metrics,
        peerFp:           verifiedLease.peerFp,
        cfg:              serviceConfig,
        upstreamPath,
        requestSizeBytes: received.body.byteLength,
        request: () => passthroughToUpstream(
          serviceConfig,
          upstreamPath,
          received.request,
          this.upstream,
          verifiedLease.peerFp,
        ),
      });
    }

    // Fail-closed on missing credential store (Obs O-OBS-3): when
    // neither env.VAULT_STORE nor explicit deps.credentials was wired,
    // selectCredentialStore returns null + emits a one-shot error log.
    // Every call that needs a credential is refused 503 SHAPE_U_ERROR_BODY,
    // a hard signal in wrangler tail. Per cloister-6e6bfb / 2026-05-18 cycle.
    const credentialStore = this.selectCredentialStore(env);
    if (credentialStore === null) {
      console.log(JSON.stringify(buildDenialAuditEntry({
        event: "store_unavailable",
        callerSub: verifiedLease.peerFp,
        service,
      })));
      return refused(503, SHAPE_U_ERROR_BODY);
    }

    // What the declaration says about this service; the vault applies it to
    // the credential it holds (ADR-0082 §2), and its declared rate to the
    // caller (ADR-0082, amended 2026-12-23).
    const declared: DeclaredService = {
      injection:          serviceConfig.injection,
      upstreamBaseUrl:    serviceConfig.upstreamBaseUrl,
      upstreamPath,
      rateLimitPerMinute: serviceConfig.rateLimitPerMinute,
    };
    // The vault's Durable Object says what the call came to
    // (`VaultOutcome`), and `proxiedResponse` writes from it the call's
    // receipt and metric (X-1, cloister-6e888b) and the wire's response: the
    // upstream's answer unchanged, the vault's own refusal in the canonical
    // cred-iso/v1 shape (X-2 / Oracle O1+O2+O4). Plaintext credential bytes
    // stay inside the vault's trust boundary (ADR-0013).
    return proxiedResponse({
      receipts:         this.receipts,
      metrics:          this.metrics,
      peerFp:           verifiedLease.peerFp,
      cfg:              serviceConfig,
      upstreamPath,
      requestSizeBytes: received.body.byteLength,
      request: () => credentialStore.forward(
        verifiedLease.peerFp,
        service,
        verifiedLease.peerFp,
        received.request,
        declared,
      ),
    });
  }
}

/**
 * The body of a request to the vault, read once, and the request that carries
 * it on. The lease verifies these bytes as they arrived (interlace-spec 0.1.0
 * §3.2), the receipt counts them (credential-isolation/v1 `requestSizeBytes`),
 * and the request the vault forwards carries them and no others: it is made
 * from them, so what reaches the upstream is what the caller signed. A GET or
 * HEAD carries none: §3.2 signs its body as empty, and the vault sends an
 * upstream none for either (`outboundRequest`, `vault/src/inject.ts`).
 */
async function receivedBody(request: Request): Promise<{ request: Request; body: Uint8Array }> {
  if (request.method === "GET" || request.method === "HEAD") {
    return { request, body: new Uint8Array(0) };
  }
  const body = new Uint8Array(await request.arrayBuffer());
  return { request: new Request(request, { body }), body };
}

/**
 * A refusal of the route's own: a gate refused the call before any request
 * was made. It is written as the wire writes the vault's (`wireResponse`), so
 * it has the canonical shape of its class and the reserved headers.
 */
function refused(
  status: number,
  body: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return wireResponse({ kind: "refused", response: errorResponse(status, body, extraHeaders) });
}

/**
 * Dev authz overlay (ADR-0042). In dev mode, merge `DEV_ALLOWED_SUBS` into the
 * matched service's `defaultAllowedSubs` so the dev identity passes the
 * manifest-side gate (which defaults to `[]` = deny-all). Accepts a JSON array
 * or a comma-separated list. A no-op outside dev mode or when unset, so
 * production honors the committed manifest verbatim.
 */
export function applyDevAllowedSubs(
  cfg: VaultProxyService | null,
  env: Env,
): VaultProxyService | null {
  if (cfg === null || env.CLOISTER_MODE !== "dev" || !env.DEV_ALLOWED_SUBS) return cfg;
  const raw = env.DEV_ALLOWED_SUBS.trim();
  let subs: string[];
  try {
    subs = raw.startsWith("[")
      ? (JSON.parse(raw) as string[])
      : raw.split(",").map((s) => s.trim()).filter(Boolean);
  } catch (error) {
    logEvent("warn", { target: "vault_proxy", op: "dev_allowed_subs", outcome: "not_json_read_as_list", err: error });
    subs = raw.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (subs.length === 0) return cfg;
  return { ...cfg, defaultAllowedSubs: [...cfg.defaultAllowedSubs, ...subs] };
}

/**
 * Dev passthrough (audit-mode) overlay (ADR-0040 amendment + ADR-0042). In dev
 * mode, force the named services to `injection = passthrough` so a locally-run
 * OAuth harness (Claude Code Max) forwards its own credential and cloister
 * injects nothing — audit, not custody. No-op outside dev mode or when unset,
 * so production honors the committed manifest injection kind.
 */
export function applyDevPassthrough(
  cfg: VaultProxyService | null,
  env: Env,
): VaultProxyService | null {
  if (cfg === null || env.CLOISTER_MODE !== "dev" || !env.DEV_PASSTHROUGH_SERVICES) return cfg;
  const names = env.DEV_PASSTHROUGH_SERVICES.split(",").map((s) => s.trim()).filter(Boolean);
  if (!names.includes(cfg.name)) return cfg;
  return { ...cfg, injection: { kind: "passthrough" } };
}

/**
 * What a call through the proxy needs of a lease (interlace-spec 0.2.0-draft
 * SCOPES.md §4; ADR-0047's vocabulary): `vault:proxy:<service>`, for the
 * service its path names. A path that names no service names every one,
 * which only a lease with `vault:proxy:*` covers; the route then answers it
 * as a path it does not serve.
 */
export function vaultProxyNeed(parsed: { readonly service: string } | null): Scope {
  return scopeOf("vault", ["proxy", parsed?.service]);
}

/**
 * The lease verifier the gateway runs: the full `verifyAndUpsertLease`
 * pipeline, through `gateAndVerify`, for the policy the gateway declares.
 */
export function gatedLeaseVerifier(policy: LeasePolicy): LeaseVerifier {
  return async (request, body, env, parsed) => {
    // ADR-0053 (cloister-220c9d): one flow owns gate → verify → verdict.
    // `denyWhenOff` — the vault requires auth, so an explicit CLOISTER_MODE=dev
    // opt-out (gate off) still denies (401) rather than passing through. A prod
    // deploy with an empty anchor fails closed (CA-unavailable → 503).
    const nowMs = Date.now();
    const verdict = await gateAndVerify(env, nowMs, {
      req: request, body, method: "vaultProxy", need: vaultProxyNeed(parsed), policy,
    }, { denyWhenOff: true });
    if (verdict.kind !== "pass") {
      // reject (auth failure / CA-unavailable) — or, with denyWhenOff, a dev-off
      // deny. CA-unavailable maps to 503; everything else to 401.
      const status = verdict.kind === "reject" && verdict.code === ERR_CA_UNAVAILABLE ? 503 : 401;
      return { ok: false, status };
    }
    return { ok: true, lease: verdict.lease };
  };
}
