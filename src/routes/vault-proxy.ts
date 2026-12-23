// src/routes/vault-proxy.ts — `cloister/credential-isolation/v1` route.
//
// What the route writes for a call through the vault: the wire's response
// (`wireResponse`), each call's receipt and metric (`proxiedResponse`), the
// audit passthrough's request (`passthroughToUpstream`), and the path's
// grammar (`parseVaultProxyPath`). Every request a credential is injected
// into is made by the vault's Durable Object (src/vault-store.ts), which
// holds the credential (ADR-0082, amended 2026-12-23).
//
// Spec: leyline-schema-spec/credential-isolation/v1/
// ADR: docs/adr/0024-credential-isolation-capability.md
// Tracking: cloister-8f57f0

import {
  InjectionRefused,
  outboundRequest,
  passthroughRequest,
  returnedResponse,
  type CarriedCredential,
  type Injection,
} from "../../vault/src/inject.ts";
import { buildDenialAuditEntry } from "../../vault/src/handler.ts";
import { findForbiddenReceiptField } from "./receipt-guard.ts";
import { describeError, logEvent } from "../obs/log.ts";
import { hexEncode } from "../wire/hex.ts";
import { VAULT_PROXY_PREFIX } from "../manifest/route-paths.ts";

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
  // Handled at the route level (vault-proxy-route.ts), which makes its
  // request (`passthroughToUpstream`); the vault is never asked.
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
  /**
   * The calls a minute the vault admits from each caller of the service, in
   * a bucket it keeps for each (peerFp, service) (`declaredRate`,
   * vault/src/rate-bucket.ts). 0 = unlimited (NOT recommended).
   */
  rateLimitPerMinute: number;
}

/**
 * How the audit passthrough reaches its upstream (`passthroughToUpstream`).
 * The route's composition root supplies the global `fetch`; tests supply a
 * mock, to pin the exact outbound request shape. The vault's Durable Object
 * makes every other request with its own `fetch`.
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
 * - `stopped`: the request was stopped before an answer, because the gateway
 *   stopped waiting for it: its caller went away (ADR-0082, amended again
 *   2026-12-23).
 * - `unknown`: the vault failed, so whether a request was sent is not known.
 */
export type VaultOutcome =
  | { readonly kind: "refused";   readonly response: Response }
  | { readonly kind: "answered";  readonly response: Response }
  | { readonly kind: "unreached" }
  | { readonly kind: "stopped" }
  | { readonly kind: "unknown" };

/**
 * Make a request to an upstream: what it answered, as the caller receives it
 * (`returnedResponse`, by whose credential the request carried), `stopped`
 * when it failed after its signal was aborted, or `unreached` when it failed
 * before an answer otherwise. Every path that sends one sends it here, the
 * vault's Durable Object's included, so a failed request is one outcome
 * however it was made.
 *
 * A request carries its caller's signal (`outboundRequest`,
 * vault/src/inject.ts), and the vault's carries the one its lifeline aborts
 * (`lifelineSignal`, src/vault-store.ts), so an aborted signal says the
 * caller stopped waiting: whatever the fetch then failed with, the request
 * was stopped, and the path that stopped it records it.
 *
 * Any other failure is logged by its type alone. A fetch error's message can
 * name the URL, and the URL's query can hold the credential (`queryParam`) or
 * the caller's own secrets.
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
    if (request.signal.aborted) return { kind: "stopped" };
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
 * Audit receipts seam. `proxiedResponse` emits exactly one
 * `ProxyCallReceipt` per call that sent a request (success OR upstream
 * error), capturing only non-sensitive metadata: capability + peerFp +
 * service + upstreamStatus + sizes + wall-clock + tsMs + nonceHex. The
 * receipt MUST NOT carry credential bytes, request body, query string,
 * or response bytes: `refuseIfForbidden` checks each before it leaves,
 * and vault-upstream-answer.test.ts holds a call through the vault to it.
 */
export interface ReceiptEmitter {
  emit: (receipt: ProxyCallReceipt) => void;
}

/**
 * Metric emitter seam. `proxiedResponse` emits exactly one
 * `(name, labels)` pair per call that sent a request. Labels are
 * bounded-cardinality non-secret metadata: `service`, `peer_fp` (cert
 * fingerprint, NOT credential), `status`, `injection_kind`. NEVER
 * includes the credential value, request body, query string, or upstream
 * URL fragments: `refuseIfForbidden` checks the labels too.
 */
export interface MetricEmitter {
  emit: (metric: { name: string; labels: Record<string, string | number> }) => void;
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
 * silence is evidence). A request that was `stopped` has no status either,
 * so it is 0 too, though its caller has gone, and with it the route that
 * would write the receipt: the vault's log is its record (ADR-0082, amended
 * again 2026-12-23). A call the vault `refused` sent nothing, so it has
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
    case "stopped":   return 0;
    case "unknown":   return 0;
    case "refused":   return null;
  }
}

/** The receipt and the metric of one call: the one place their fields are written. */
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
      // Path-only, NO query string (the receipt's no-leak invariant) —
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
    // Bounded-cardinality labels only. NEVER include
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
  if (!pathname.startsWith(VAULT_PROXY_PREFIX)) return null;
  const tail = pathname.slice(VAULT_PROXY_PREFIX.length);
  const firstSlash = tail.indexOf("/");
  if (firstSlash === -1) {
    // /vault/proxy/<service> with no upstream path. The canonical service-root
    // upstream path is the EMPTY STRING, not "/", per
    // leyline-schema-spec/credential-isolation/v1 path-parsing vectors
    // (happy_service_root_no_trailing_slash). cloister returned "/" here and
    // pinned it in a test. `upstreamUrl` (vault/src/inject.ts) joins it to the
    // declared base, so `/vault/proxy/svc` reaches the base as declared and
    // `/vault/proxy/svc/` the base and a slash: one URL for a base that is an
    // origin, which a URL parser writes with its `/`, and two for a base with
    // a path. The receipt records which was asked.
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
 * - `unreached`, `stopped` and `unknown`: Shape U's 502.
 *
 * A collapsed response keeps its status, and Shape R its `Retry-After`
 * (`collapsed`). Every response carries the reserved headers
 * (`stampReservedHeaders`).
 *
 * None carries an `Interlace-Receipt` yet, though the route verifies a
 * lease (ADR-0007, amended 2026-12-23): the upstream's answer streams back
 * as it arrives, which a receipt over its body (RECEIPTS.md §2.1) cannot
 * ride in its headers, and credential-isolation/v1 names that header as
 * the audit receipt of its own committed fields and leaves its encoding
 * and signature unspecified. `test/routes/vault-proxy-reserved-headers.test.ts`
 * records it.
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
    case "stopped":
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
 * leyline-schema-spec/credential-isolation/v1/wire/receipt-commitment.md.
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
