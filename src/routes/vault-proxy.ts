// src/routes/vault-proxy.ts — `cloister/credential-isolation/v1` route.
//
// Route handler module. The phased plan in
// docs/plans/credential-isolation-capability.md started with this type
// surface; the success path now injects a vaulted credential, forwards
// the request, streams the upstream response body, and emits call
// telemetry through the route wrapper.
//
// Spec: leyline-schema-spec/credential-isolation/v1/
// ADR: docs/adr/0024-credential-isolation-capability.md
// Tracking: cloister-8f57f0

import { checkAccess } from "../../vault/src/vault.ts";
import {
  InjectionRefused,
  injectCredential,
  outboundRequest,
  passthroughRequest,
  returnedResponse,
  type CarriedCredential,
  type Injection,
} from "../../vault/src/inject.ts";
import { buildDenialAuditEntry } from "../../vault/src/handler.ts";
import type { VerifiedLease } from "../routes/lease-middleware.ts";
import { findForbiddenReceiptField } from "./receipt-guard.ts";
import { describeError, logEvent } from "../obs/log.ts";
import { hexEncode } from "../wire/hex.ts";

/**
 * Discriminated union of injection strategies per
 * leyline-schema-spec/credential-isolation/v1/wire/injection-strategies.md.
 * Closed-by-design in v1; adding a strategy requires a spec extension.
 */
export type InjectionStrategy =
  // The five that inject a credential, computed by the one injection
  // (vault/src/inject.ts, ADR-0082 §1).
  | Injection
  // Audit passthrough (ADR-0040 amendment): inject NOTHING; forward the
  // caller's own request + auth headers and receipt it. For OAuth-subscription
  // harnesses (Claude Code Max) with no key to vault — audit, not custody.
  // Handled at the route level (vault-proxy-route.ts) before credential
  // lookup; never reaches the credential-injecting handler below.
  | { kind: "passthrough" };

/**
 * Per-service config the proxy consumes from the manifest's
 * `Gateway.vaultProxyServices` registry. `cluster.toml` is the operator
 * source of truth and the capnp manifest is emitted from it.
 */
export interface VaultProxyService {
  /** Logical service name, e.g. "openai". Matches the path segment. */
  name: string;
  /** Upstream base URL, e.g. "https://api.openai.com". */
  upstreamBaseUrl: string;
  /** Where the credential is injected into the upstream request. */
  injection: InjectionStrategy;
  /**
   * Glob list applied when a credential is added without explicit
   * allowedSubs (e.g. `[ "skill/openai/*" ]`).
   */
  defaultAllowedSubs: string[];
  /** Per-(peerFp, service) bucket. 0 = unlimited (NOT recommended). */
  rateLimitPerMinute: number;
}

/**
 * Upstream fetcher seam. The route's composition root supplies a
 * concrete fetcher (the global `fetch`, or a service-binding fetcher
 * for in-cluster upstreams); tests supply a mock. The handler never
 * dials directly so identity-isolation tests + integration tests can
 * pin the exact outbound request shape.
 */
export interface UpstreamFetcher {
  fetch: (request: Request) => Promise<Response>;
}

/**
 * What a call through the vault came to. Each path that makes a request to
 * an upstream returns one: the vault's Durable Object, the audit
 * passthrough, and the route's own gates. The route writes the wire's
 * response from it (`wireResponse`) and the call's receipt
 * (`proxiedResponse`), so the vault's own refusal and the upstream's answer
 * are told apart by what happened, never by a status, which both may give
 * (credential-isolation/v1, `wire/error-responses.md` "Upstream
 * pass-through"; ADR-0082, amended 2026-12-21).
 *
 * - `refused`: the vault sent no request. A gate refused the call, or the
 *   vault could not make it. `response` is the vault's own.
 * - `answered`: the upstream answered. `response` is its answer, unchanged.
 * - `unreached`: the request was sent and failed before an answer.
 * - `unknown`: the vault failed, so whether a request was sent is not known.
 */
export type VaultOutcome =
  | { readonly kind: "refused";   readonly response: Response }
  | { readonly kind: "answered";  readonly response: Response }
  | { readonly kind: "unreached" }
  | { readonly kind: "unknown" };

/**
 * Make a request to an upstream: what it answered, as the caller receives it
 * (`returnedResponse`, by whose credential the request carried), or
 * `unreached` when the request failed before an answer. Every path that
 * sends one sends it here, the vault's Durable Object's included, so a
 * failed request is one outcome however it was made.
 *
 * The failure is logged by its type alone. A fetch error's message can name
 * the URL, and the URL's query can hold the credential (`queryParam`) or the
 * caller's own secrets.
 */
export async function requestUpstream(
  request: Request,
  fetcher: (request: Request) => Promise<Response>,
  credential: CarriedCredential,
): Promise<VaultOutcome> {
  let answer: Response;
  try {
    answer = await fetcher(request);
  } catch (err) {
    logEvent("error", {
      target:   "vault-proxy",
      op:       "upstream-request",
      outcome:  "unreached",
      err_type: describeError(err).type,
    });
    return { kind: "unreached" };
  }
  return { kind: "answered", response: returnedResponse(answer, credential) };
}

/**
 * Phase 5 — audit receipts seam. The handler emits exactly one
 * `ProxyCallReceipt` per call (success OR upstream error), capturing
 * only non-sensitive metadata: capability + peerFp + service +
 * upstreamStatus + sizes + wall-clock + tsMs + nonceHex. The
 * receipt MUST NOT carry credential bytes, request body, query
 * string, or response bytes — those are spec-pinned by the
 * "no-leak" Phase 5 tests + the Phase 7 follow-up invariants.
 */
export interface ReceiptEmitter {
  emit: (receipt: ProxyCallReceipt) => void;
}

/**
 * Phase 7 — metric emitter seam. The handler emits exactly one
 * `(name, labels)` pair per call. Labels are bounded-cardinality
 * non-secret metadata: `service`, `peer_fp` (cert fingerprint, NOT
 * credential), `status`, `injection_kind`. NEVER includes the
 * credential value, request body, query string, or upstream URL
 * fragments — pinned by the Phase 7 "metric labels do NOT include
 * credential" test.
 */
export interface MetricEmitter {
  emit: (metric: { name: string; labels: Record<string, string | number> }) => void;
}

/**
 * What the route gets after middleware passes. The lease is verified
 * upstream by `src/routes/lease-middleware.ts` per ADR-0007. The
 * credential lookup happens at route entry too (keyed by peerFp +
 * service); the handler is pure over its inputs.
 */
export interface VaultProxyRequest {
  request: Request;
  service: string;
  upstreamPath: string;
  verifiedLease: VerifiedLease | null;
  serviceConfig: VaultProxyService | null;
  /** Credential bytes for the matched (peerFp, service). null if no cred is stored. */
  storedCredential: string | null;
  /** Optional username pair for `authorizationBasic` injection (else service.name). */
  storedUsername?: string;
  /** Upstream fetcher (production wires global fetch; tests pass a mock). */
  upstream: UpstreamFetcher;
  /** Optional receipt emitter — when present, one receipt per call (Phase 5). */
  receipts?: ReceiptEmitter;
  /** Optional metric emitter — when present, one metric per call (Phase 7). */
  metrics?: MetricEmitter;
}

/**
 * The proxy handler. Returns the upstream response streamed through,
 * with a signed Interlace-Receipt header attached.
 *
 * Conformance shape: leyline-schema-spec/credential-isolation/v1/wire/proxy-envelope.md
 *
 * Phase 1 — identity gates only:
 *
 *   - `verifiedLease === null`  → 401 (lease invalid / missing / replayed
 *                                / past clock-skew bound; upstream
 *                                middleware collapses ALL of those to
 *                                a null lease before we see it).
 *   - `serviceConfig === null`  → 404 (service not declared in manifest).
 *   - `peerFp ∉ allowedSubs`    → 403 (caller not authorized for this
 *                                service; glob-matched via checkAccess).
 *
 * All three rejection paths return the SAME constant-time JSON body
 * (CONSTANT_TIME_ERROR_BODY) so a probing client cannot distinguish
 * "service missing" from "I'm not authorized" from "lease invalid" —
 * enumeration-oracle closure mirrored from vault DO's §9.4.b
 * collapse (cloister-aa9376).
 *
 * The success path handles header/query/body injection, streaming,
 * receipts, rate limit, and no-leak invariants.
 */
export async function vaultProxyHandler(
  req: VaultProxyRequest,
): Promise<Response> {
  if (req.verifiedLease === null) return rejection(401);
  if (req.serviceConfig === null) return rejection(404);
  if (!checkAccess(req.serviceConfig.defaultAllowedSubs, req.verifiedLease.peerFp)) {
    return rejection(403);
  }
  // No stored credential for this (peerFp, service) → 404 with same
  // constant-shape body. From a probing client's POV this is
  // indistinguishable from "service not declared," preserving the
  // §9.4.b enumeration-oracle invariant.
  if (req.storedCredential === null) return rejection(404);

  // Phase 6 — per-(peerFp, service) rate limit. 429 is distinct
  // from the constant-shape 401/403/404 because reaching this gate
  // means the caller already passed identity + scope + credential
  // checks — they're authorized, just being slowed. No additional
  // oracle is leaked vs. the 200 they'd otherwise get.
  if (!consumeRateBudget(req.verifiedLease.peerFp, req.serviceConfig)) {
    return errorResponse(
      429,
      JSON.stringify({ error: "rate_limited", service: req.serviceConfig.name }),
    );
  }

  return proxyWithReceipt(req, req.storedCredential, req.serviceConfig);
}

/**
 * Phase 6 — per-(peerFp, service) fixed-window rate limit. Module-
 * scoped Map keyed by `${peerFp}::${service}` so two distinct peers
 * (or one peer hitting two distinct services) get independent
 * buckets. Window is 60s rolling. `rateLimitPerMinute = 0` is
 * documented as "unlimited" and skips the gate.
 *
 * Fixed window is simpler than token bucket and adequate for the
 * defense-in-depth role: per-(peerFp, service) rate limits AREN'T
 * the primary cost shield (the verified-lease pipeline + the
 * per-service rateLimitPerMinute config + upstream's own rate
 * limits all sit in front); this gate exists so a single
 * compromised peer can't burn down a service's upstream-side budget
 * without the operator noticing.
 */
const RATE_BUCKETS = new Map<string, { count: number; windowStart: number }>();
const RATE_WINDOW_MS = 60 * 1000;

function consumeRateBudget(peerFp: string, cfg: VaultProxyService): boolean {
  if (cfg.rateLimitPerMinute <= 0) return true;
  const key = `${peerFp}::${cfg.name}`;
  const now = Date.now();
  let bucket = RATE_BUCKETS.get(key);
  if (bucket === undefined || (now - bucket.windowStart) >= RATE_WINDOW_MS) {
    bucket = { count: 0, windowStart: now };
    RATE_BUCKETS.set(key, bucket);
  }
  if (bucket.count >= cfg.rateLimitPerMinute) return false;
  bucket.count += 1;
  return true;
}

/** Test-only — clears the rate-limit state between tests. */
export function __resetRateBuckets(): void {
  RATE_BUCKETS.clear();
}

/**
 * Phase 5 — wrap `proxyToUpstream` with measure-and-emit. One
 * receipt per call regardless of outcome (success, upstream 5xx,
 * thrown). The receipt commits only non-sensitive metadata; the
 * helpers `requestSizeFromHeaders` + `peekResponseSize` use
 * content-length when available and fall back to 0 (an unknown size
 * is information about the body, but it's not credential bytes —
 * acceptable per spec).
 */
async function proxyWithReceipt(
  req: VaultProxyRequest,
  credential: string,
  cfg: VaultProxyService,
): Promise<Response> {
  const peerFp = req.verifiedLease!.peerFp;
  const startMs = Date.now();
  const reqSize = requestSizeFromHeaders(req.request);
  let status = 0;
  let respSize = 0;
  try {
    const res = await proxyToUpstream(req, credential, cfg);
    status = res.status;
    respSize = peekResponseSize(res);
    return res;
  } finally {
    emitProxyCallTelemetry(req.receipts, req.metrics, {
      peerFp,
      cfg,
      upstreamPath:      req.upstreamPath,
      startMs,
      status,
      requestSizeBytes:  reqSize,
      responseSizeBytes: respSize,
    });
  }
}

/**
 * The response the route writes for a call through the vault, and the
 * call's receipt and metric. The production paths, the vault's Durable
 * Object (`CredentialStore.forward`) and the audit passthrough, both come
 * through here. Closes X-1 from the 2026-05-18 adversarial cycle, where the
 * forward branch emitted no receipt (cloister-6e888b).
 *
 * A receipt records each call that sent the upstream a request, or may have
 * (`leyline-schema-spec/credential-isolation/v1/wire/receipt-commitment.md`:
 * "every proxy call (success OR upstream error)"). Its `upstreamStatus` is
 * the upstream's status when it `answered`, 502 when the request was
 * `unreached` (the spec's "connection-failed proxied as 502"), and 0 when
 * the outcome is `unknown`: a request may have been made and its status is
 * not known, which a missing receipt could not say (Interlace §13.2,
 * silence is evidence). A call the vault `refused` sent nothing, so it has
 * no upstream status to record; the gate that refused it logs the denial
 * (`buildDenialAuditEntry`).
 *
 * `request` throwing is a defect, never an outcome: it is logged by the
 * error's type and written as `unknown`, so the caller gets the wire's 502
 * and not the platform's own error page.
 */
export async function proxiedResponse(
  args: {
    receipts?:         ReceiptEmitter;
    metrics?:          MetricEmitter;
    peerFp:            string;
    cfg:               VaultProxyService;
    upstreamPath:      string;
    requestSizeBytes:  number;
    request:           () => Promise<VaultOutcome>;
  },
): Promise<Response> {
  const startMs = Date.now();
  let outcome: VaultOutcome;
  try {
    outcome = await args.request();
  } catch (err) {
    logEvent("error", {
      target:   "vault-proxy",
      op:       "proxy-call",
      outcome:  "unknown",
      err_type: describeError(err).type,
    });
    outcome = { kind: "unknown" };
  }
  const status = receiptStatus(outcome);
  if (status !== null) {
    emitProxyCallTelemetry(args.receipts, args.metrics, {
      peerFp:            args.peerFp,
      cfg:               args.cfg,
      upstreamPath:      args.upstreamPath,
      startMs,
      status,
      requestSizeBytes:  args.requestSizeBytes,
      responseSizeBytes: outcome.kind === "answered" ? peekResponseSize(outcome.response) : 0,
    });
  }
  return wireResponse(outcome);
}

/** The status a receipt records for an outcome, or null when it gets none. */
function receiptStatus(outcome: VaultOutcome): number | null {
  switch (outcome.kind) {
    case "answered":  return outcome.response.status;
    case "unreached": return 502;
    case "unknown":   return 0;
    case "refused":   return null;
  }
}

/** Shared between `proxyWithReceipt` + `proxiedResponse` — single
 *  source of truth for receipt + metric field shape. */
function emitProxyCallTelemetry(
  receipts: ReceiptEmitter | undefined,
  metrics:  MetricEmitter  | undefined,
  args: {
    peerFp:            string;
    cfg:               VaultProxyService;
    upstreamPath:      string;
    startMs:           number;
    status:            number;
    requestSizeBytes:  number;
    responseSizeBytes: number;
  },
): void {
  if (receipts) {
    const receipt: ProxyCallReceipt = {
      capability:       "cloister/credential-isolation/v1",
      peerFp:           args.peerFp,
      service:          args.cfg.name,
      upstreamStatus:   args.status,
      // Path-only, NO query string (Phase 5 no-leak invariant) —
      // strip everything from `?` onward; query params can carry
      // PII / tokens / user-supplied secrets.
      upstreamUrlPath:  args.upstreamPath.split("?")[0],
      requestSizeBytes: args.requestSizeBytes,
      responseSizeBytes: args.responseSizeBytes,
      wallClockMs:      Date.now() - args.startMs,
      tsMs:             args.startMs,
      nonceHex:         generateNonceHex(),
    };
    // `{ ...receipt }` because `ProxyCallReceipt` is a closed interface with no
    // index signature — spreading gives the guard a plain record without
    // widening the receipt type itself, which is the structural guarantee worth
    // keeping.
    if (refuseIfForbidden({ ...receipt }, "receipt")) return;
    receipts.emit(receipt);
  }
  if (metrics) {
    // Phase 7 — bounded-cardinality labels only. NEVER include
    // the credential value, request body, query string, or
    // upstream URL fragments. That sentence used to be the only
    // thing enforcing it here — labels are assembled from `args`
    // and `ProxyCallReceipt`'s type does not constrain them, so
    // this arm was the weaker of the two. `refuseIfForbidden` is
    // now the rail (cloister-d7216a).
    const labels = {
      service:        args.cfg.name,
      peer_fp:        args.peerFp,
      status:         args.status,
      injection_kind: args.cfg.injection.kind,
    };
    if (refuseIfForbidden(labels, "metric")) return;
    metrics.emit({ name: "vault_proxy_call", labels });
  }
}

/**
 * Gate one telemetry row before it leaves the process. Returns `true` when the
 * row was REFUSED and the caller must not emit it.
 *
 * Refuses rather than throws: `emitProxyCallTelemetry` runs in a `finally`
 * after the upstream response is already in hand, so throwing would convert a
 * successful proxied call into a 500 for what can only be a code change to the
 * receipt shape. Per credential-isolation/v1's vector, the requirement is that
 * a leaky receipt "never reaches the signing key" — dropping it satisfies that;
 * failing the caller's request does not follow from it.
 *
 * Dropping is not silent. A missing receipt is itself meaningful under
 * Interlace §13.2 ("silence is evidence"), so the refusal is logged at error
 * level with the offending field NAME — never its value, which is the material
 * we are refusing to commit in the first place.
 */
function refuseIfForbidden(row: Record<string, unknown>, kind: "receipt" | "metric"): boolean {
  const field = findForbiddenReceiptField(row);
  if (field === null) return false;
  logEvent("error", {
    target:  "vault-proxy",
    op:      `emit-${kind}`,
    outcome: "refused",
    reason:  "forbidden field in telemetry row (credential-isolation/v1)",
    field,
  });
  return true;
}

// ── Default emitters (cloister-6e888b / X-1 production-readiness) ────────
//
// `runtime.ts` wires these by default so the production composition
// emits to wrangler tail / CF Workers Logs without operator config.
// Operators wanting structured telemetry sinks (Logpush, etc.) replace
// these via `VaultProxyRouteDeps.receipts` / `.metrics` overrides at
// composition time.
//
// JSON-per-line, prefixed with `kind:"receipt"|"metric"` so log
// readers can filter by event class.

export function consoleReceiptEmitter(): ReceiptEmitter {
  return {
    emit: (receipt) => {
      // eslint-disable-next-line no-console -- intentional structured emit
      console.log(JSON.stringify({ kind: "receipt", ...receipt }));
    },
  };
}

export function consoleMetricEmitter(): MetricEmitter {
  return {
    emit: (m) => {
      // eslint-disable-next-line no-console -- intentional structured emit
      console.log(JSON.stringify({ kind: "metric", ...m }));
    },
  };
}

function requestSizeFromHeaders(r: Request): number {
  const cl = r.headers.get("content-length");
  if (cl !== null) {
    const n = Number.parseInt(cl, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }
  return 0;
}

function peekResponseSize(r: Response): number {
  const cl = r.headers.get("content-length");
  if (cl !== null) {
    const n = Number.parseInt(cl, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }
  return 0;
}

function generateNonceHex(): string {
  return hexEncode(crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * Phase 2 — inject the credential as the service declares and forward to
 * upstream, through the one injection (vault/src/inject.ts, ADR-0082 §1)
 * that the vault's Durable Object applies too. The credential goes UPSTREAM
 * only; the caller-facing response is the upstream's response unmodified (the
 * "client never observes the stored credential" invariant relies on the
 * upstream being trusted not to echo, which is the contract operators sign up
 * for when they declare a service in the manifest).
 *
 * Header and query strategies stream the body through; `bodyField` buffers by
 * design, because it edits the JSON before it is forwarded. A body that
 * `bodyField` cannot carry the credential in is a 400.
 */
async function proxyToUpstream(
  req: VaultProxyRequest,
  credential: string,
  cfg: VaultProxyService,
): Promise<Response> {
  const strategy = cfg.injection;

  // passthrough is handled at the route level (before credential lookup);
  // it must never reach this credential-injecting path.
  if (strategy.kind === "passthrough") {
    throw new Error(
      "cloister/credential-isolation/v1: passthrough injection must be handled at the route level, not proxyToUpstream",
    );
  }

  let upstreamRequest: Request;
  try {
    const out = injectCredential({
      injection:    strategy,
      credential,
      username:     req.storedUsername ?? cfg.name,
      upstreamBase: cfg.upstreamBaseUrl,
      request: {
        method:       req.request.method,
        upstreamPath: req.upstreamPath,
        search:       new URL(req.request.url).search,
        headers:      req.request.headers,
      },
    });
    upstreamRequest = await outboundRequest(out, req.request);
  } catch (e) {
    if (!(e instanceof InjectionRefused)) throw e;
    return errorResponse(400, JSON.stringify({ error: "bad_request", reason: e.message }));
  }
  return req.upstream.fetch(upstreamRequest);
}

/**
 * Audit passthrough (ADR-0040 amendment) — forward the caller's OWN request to
 * the service upstream, carrying its own credential (e.g. Claude Code Max's
 * OAuth bearer, sent as `X-Harness-Authorization` because the lease holds the
 * `Authorization` of the caller's hop), injecting NOTHING. Streams the
 * response through. The route wraps this in `proxiedResponse`, so the call
 * is still on the receipt chain — this is **audit, not custody**: cloister
 * observes + records but holds no credential.
 *
 * The request is computed where the custody path's is
 * (`passthroughRequest`, vault/src/inject.ts): the URL by `upstreamUrl`
 * (ADR-0082 as amended 2026-12-20), the declared base with the path and the
 * query the caller sent, and the headers by `forwardedHeaders`, which carries
 * none of the caller's hop to the gateway. It follows no redirect
 * (`outboundRequest`). This function once wrote its own URL and left the
 * query out, and stripped only the lease and `host`, so the caller's address
 * and the platform's hop fields reached the upstream. A path or a query that
 * could name another host is refused, and nothing is requested.
 *
 * It returns what the call came to (`VaultOutcome`), as the vault's Durable
 * Object does, and sends the request through `requestUpstream`.
 */
export async function passthroughToUpstream(
  cfg: VaultProxyService,
  upstreamPath: string,
  request: Request,
  upstream: UpstreamFetcher,
  callerSub: string,
): Promise<VaultOutcome> {
  let upstreamRequest: Request;
  try {
    const out = passthroughRequest({
      upstreamBase: cfg.upstreamBaseUrl,
      request: {
        method:       request.method,
        upstreamPath,
        search:       new URL(request.url).search,
        headers:      request.headers,
      },
    });
    upstreamRequest = await outboundRequest(out, request);
  } catch (e) {
    if (!(e instanceof InjectionRefused)) throw e;
    console.log(JSON.stringify(buildDenialAuditEntry({
      event:   "request_refused",
      callerSub,
      service: cfg.name,
      reason:  e.message,
    })));
    return {
      kind:     "refused",
      response: errorResponse(400, JSON.stringify({ error: "bad_request", reason: e.message })),
    };
  }
  return requestUpstream(upstreamRequest, (r) => upstream.fetch(r), "caller");
}

function rejection(status: 401 | 403 | 404): Response {
  return errorResponse(status, CONSTANT_TIME_ERROR_BODY);
}

/**
 * Parse `/vault/proxy/<service>/<rest...>` into a service + upstream
 * path. Returns null if the path doesn't match the proxy shape.
 *
 * The route wrapper uses this before lease verification so audit logs
 * can include the service name when parsing succeeds.
 */
export function parseVaultProxyPath(
  pathname: string,
): { service: string; upstreamPath: string } | null {
  const PREFIX = "/vault/proxy/";
  if (!pathname.startsWith(PREFIX)) return null;
  const tail = pathname.slice(PREFIX.length);
  const firstSlash = tail.indexOf("/");
  if (firstSlash === -1) {
    // /vault/proxy/<service> with no upstream path. The canonical service-root
    // upstream path is the EMPTY STRING, not "/", per
    // leyline-schema-spec/credential-isolation/v1 path-parsing vectors
    // (happy_service_root_no_trailing_slash). cloister returned "/" here and
    // pinned it in a test; the change is unobservable upstream because the
    // value is concatenated as `baseUrl.replace(/\/+$/,"") + upstreamPath` and
    // both forms normalize to the same URL — but it makes `/vault/proxy/svc`
    // and `/vault/proxy/svc/` distinguishable, which the receipt records.
    return isValidServiceName(tail) ? { service: tail, upstreamPath: "" } : null;
  }
  const service = tail.slice(0, firstSlash);
  const upstreamPath = tail.slice(firstSlash); // includes leading slash
  if (!isValidServiceName(service)) return null;
  return { service, upstreamPath };
}

/**
 * `[a-z0-9][a-z0-9._-]{0,62}` — the service-name grammar from
 * credential-isolation/v1's path-parsing vectors.
 *
 * Case-sensitive by requirement, not by accident. The vector's rationale:
 * "case-sensitivity in service names would create lookup hazards (manifest
 * entries are lowercase by convention; accepting OpenAI would either silently
 * miss the openai entry or silently equate them, both bad)." Rejecting is the
 * only option that is neither silent miss nor silent equate.
 *
 * Rejection is uniform `null` at the call sites, indistinguishable from a
 * malformed prefix. That is deliberate: every rejection on this surface
 * collapses into one constant-time 404 so the proxy cannot be used to
 * enumerate which services exist, so a discriminated reject kind would be a
 * channel that has to be kept closed rather than a feature.
 */
function isValidServiceName(name: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,62}$/.test(name);
}

/**
 * Constant-time error body shape — same JSON for 401/403/404 to
 * prevent the proxy from being used as an enumeration oracle for
 * which credentials are stored. Per
 * leyline-schema-spec/credential-isolation/v1/wire/proxy-envelope.md.
 */
export const CONSTANT_TIME_ERROR_BODY = JSON.stringify({
  error: "unauthorized",
  reason: "credential not available or caller not authorized",
});

/**
 * Canonical body for the upstream class (502 / 503, Shape U): the call could
 * not be served, because the vault could not make or send its request,
 * something the call needs was unavailable, or the upstream answered 502 or
 * 503 itself. The body is the same bytes for each, and closes Oracle O2 (the
 * undocumented `vault_unavailable` shape) from the 2026-05-18 adversarial
 * cycle.
 */
export const SHAPE_U_ERROR_BODY = JSON.stringify({
  error: "upstream_unavailable",
});

/**
 * Response headers the proxy CONTROLS on every response it emits — never
 * copied from upstream. Per credential-isolation/v1
 * `wire/proxy-envelope.md` §"Response" and its reserved-response-headers
 * vector. Compared case-insensitively on the wire (HTTP §3.2).
 *
 * `Interlace-Receipt` is listed because the contract reserves it, NOT because
 * cloister emits it yet — that needs the master Ed25519 signing key the
 * vault-proxy handler does not have (see the known-gap test in
 * test/routes/vault-proxy-reserved-headers.test.ts).
 */
export const RESERVED_RESPONSE_HEADERS: readonly string[] = Object.freeze([
  "Interlace-Receipt",
  "Server",
]);

/**
 * The fixed `Server` value. Overwrites whatever the upstream sent, so a
 * response never advertises which origin actually answered — passing
 * `Server: nginx/1.23` through would make the proxy a fingerprinting oracle
 * for the upstream fleet.
 */
export const PROXY_SERVER_HEADER_VALUE = "cloister/credential-isolation/v1";

/**
 * The response the wire carries for what a call came to
 * (`leyline-schema-spec/credential-isolation/v1/wire/error-responses.md`).
 * The route owns the wire contract. The vault's Durable Object writes
 * bodies for direct callers (`{error: "not_found", service: ...}`), which
 * would name the substrate and the registry's members on the wire (Oracle
 * O1 + O4, 2026-05-18 cycle), so its refusals are collapsed here.
 *
 * - `answered`: the upstream's answer, unchanged, with the proxy's `Server`
 *   ("All other upstream response headers MUST pass through unchanged",
 *   `proxy-envelope.md`). Its own 401, 404 or 429 is its authored error and
 *   reaches the caller whole. Its 502 or 503 is written as Shape U, the one
 *   upstream status the spec has the proxy collapse.
 * - `refused`: the vault's own response in the shape of its class. 401,
 *   403, 404 and 429 are Shape R, byte-equal so a caller cannot tell which
 *   gate refused it; 502 and 503 are Shape U. Any other status, such as the
 *   400 of a request the injection refuses, is the vault's own body.
 * - `unreached` and `unknown`: Shape U's 502.
 *
 * A collapsed response keeps its status, and Shape R its `Retry-After`
 * (`collapsed`). Every response carries the reserved headers
 * (`stampReservedHeaders`).
 */
export async function wireResponse(outcome: VaultOutcome): Promise<Response> {
  switch (outcome.kind) {
    case "answered":
      return stampReservedHeaders(isUpstreamFailure(outcome.response.status)
        ? await collapsed(outcome.response)
        : outcome.response);
    case "refused":
      return stampReservedHeaders(await collapsed(outcome.response));
    case "unreached":
    case "unknown":
      return stampReservedHeaders(errorResponse(502, SHAPE_U_ERROR_BODY));
  }
}

/** The access class: a gate refused the caller (Shape R). */
function isAccessFailure(status: number): boolean {
  return status === 401 || status === 403 || status === 404 || status === 429;
}

/** The upstream class: no upstream could answer (Shape U). */
function isUpstreamFailure(status: number): boolean {
  return status === 502 || status === 503;
}

/**
 * A response in the canonical shape of its class, or the response itself when
 * its status is in neither class. The body it replaces is cancelled, never
 * read. Shape R keeps the status and `Retry-After`, which the spec keeps on a
 * 429. Shape U keeps the status alone: it is written for the vault's own
 * failures and the upstream's 502 and 503 alike, and only a caller the gates
 * admitted reaches the upstream, so a header the upstream wrote, its
 * `Retry-After` among them, would vary with the caller's authorization, which
 * no header on an error path may do (error-responses.md, "Header invariants
 * on error paths").
 */
async function collapsed(res: Response): Promise<Response> {
  const status = res.status;
  if (isAccessFailure(status)) {
    await res.body?.cancel();
    const retryAfter = res.headers.get("retry-after");
    return errorResponse(status, CONSTANT_TIME_ERROR_BODY, retryAfter === null ? {} : { "retry-after": retryAfter });
  }
  if (isUpstreamFailure(status)) {
    await res.body?.cancel();
    return errorResponse(status, SHAPE_U_ERROR_BODY);
  }
  return res;
}

/**
 * Set the proxy-controlled response headers, overwriting anything upstream
 * sent under the same names. Every other header the caller receives passes
 * through untouched: what it receives of the upstream's is
 * `returnedResponse`'s to say (vault/src/inject.ts).
 *
 * Applied to error responses too. The vector's cases are success-shaped, but
 * `Server` identifies the proxy on every response it emits; a FIXED value
 * cannot leak anything through the constant-time error path, while omitting it
 * there would turn the header into a success-only signal.
 */
function stampReservedHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("Server", PROXY_SERVER_HEADER_VALUE);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * Required headers on every error-emission site across the
 * cloister/credential-isolation/v1 surface. Per
 * `wire/error-responses.md` § "Header invariants on error paths":
 *
 * - `content-type: application/json` — all error bodies are JSON
 * - `cache-control: no-store` — MUST. Prevents intermediary caches
 *   from amortizing oracle-shaped responses across many probers
 *   (closes cloister-aa9376 § 9.4.b at the header layer; was the
 *   convergence cluster across DoS F4 / Oracle O5 / Bundle F5 in
 *   the 2026-05-18 adversarial cycle synthesis as part of X-2)
 * - `x-content-type-options: nosniff` — SHOULD. Prevents
 *   browsers from MIME-sniffing error bodies into different types
 *
 * Use `errorResponse(status, body)` (below) at every error-emission
 * site so the header policy stays in one place.
 */
export const REQUIRED_ERROR_HEADERS = {
  "content-type":            "application/json",
  "cache-control":           "no-store",
  "x-content-type-options":  "nosniff",
} as const;

/**
 * Canonical error-Response builder. Sets `REQUIRED_ERROR_HEADERS`
 * plus any caller-supplied extras (e.g. `retry-after` on 429s).
 * `body` is the already-serialized JSON string (callers already
 * have JSON.stringify in their hot path).
 */
export function errorResponse(
  status: number,
  body: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: { ...REQUIRED_ERROR_HEADERS, ...extraHeaders },
  });
}

/**
 * The receipt commitment shape. Per
 * leyline-schema-spec/credential-isolation/v1/wire/receipt-commitment.md
 * (which lands in Phase 5).
 *
 * MUST NOT include the credential value, request body, response body,
 * query string, or allowedSubs list.
 */
export interface ProxyCallReceipt {
  capability: "cloister/credential-isolation/v1";
  peerFp: string;
  service: string;
  upstreamStatus: number;
  upstreamUrlPath: string;
  requestSizeBytes: number;
  responseSizeBytes: number;
  wallClockMs: number;
  tsMs: number;
  nonceHex: string;
}
