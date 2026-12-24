// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Multi-format identity discovery bridge (cloister-c9922f).
//
// First non-MCP tenant of the cloister edge router (ADR-0002). Publishes
// the cluster's existing Interlace identity (master pubkey + manifest-
// declared capabilities) under three additional standard wire formats,
// plus a minimal OAuth2 token endpoint so cloister is a working OIDC
// IdP — not just discoverable.
//
//   GET  /.well-known/openid-configuration   OIDC discovery (RFC 8414 +
//                                            OIDC core 1.0)
//   GET  /.well-known/jwks.json              JWK Set (RFC 7517 + RFC 8037
//                                            for EdDSA / Ed25519)
//   GET  /.well-known/webfinger              JRD (RFC 7033) keyed off
//                                            ?resource=acct:cluster@host
//   GET  /.well-known/nostr.json             NIP-05 names+relays mapping
//   POST /oauth/token                        client_credentials grant:
//                                            a caller holding a lease gets
//                                            a JWT in its own name, for one
//                                            scope its lease covers
//                                            (ADR-0086), in an answer that
//                                            carries its receipt
//                                            (RECEIPTS.md §2.6)
//
// All five concrete paths share one EdgeRoute because they all project
// the same underlying identity surface: `manifest.actor.fingerprint`,
// the master pubkey at `env[actor.pubkeyBinding]`, and the capabilities
// aggregated across the manifest's mcp routes. Splitting into five
// EdgeRoute classes would multiply boilerplate (constructor, match,
// readEnv, JSON envelope) with no semantic gain.
//
// ## What this is NOT
//
//   - No login UI / authorization-code flow. client_credentials only;
//     adding interactive auth needs its own ADR + bead.
//   - No ActivityPub inbox/outbox. WebFinger only handles identity
//     discovery, not message delivery.
//   - No relay implementation. NIP-05 is just identity mapping.
//   - No placeholder identity. The fingerprint, pubkey, and capabilities
//     all derive from the manifest's real `actor` block + the master
//     pubkey bytes pinned at deploy time. If `actor.fingerprint` is
//     empty (Interlace discovery disabled), the bridge returns 404
//     across all formats — symmetric with WellKnownInterlaceRoute.
//
// ## Token signing
//
// Cloister holds no signing private key. Signing is delegated to notme
// over the `NOTME_JWT` RPC entrypoint (notme ADR-015 / PR #62), on a
// key that is DELEGATED rather than the Interlace/CA master.
//
// Both halves of that sentence are corrections to what this file used to
// say, and both came from notme refusing what cloister asked for:
//
//   TRANSPORT. This forwarded to `POST /internal/sign-jwt`. notme replaced
//   that with a 404, for the reason it had already given when declining
//   `/internal/sign-receipt`: an `/internal/` prefix is publicly routable,
//   so it is not an access control. Second instance, same refusal — see
//   src/types.ts on RECEIPT_SIGNING_KEY for the first.
//
//   KEY. This asked notme to sign with the cluster master. notme's own
//   access tokens are signed with that key and its issuer check is optional
//   by default, so a general-purpose "sign these bytes" oracle over it is an
//   AUTHENTICATION BYPASS — it emits a credential that already verifies.
//   ADR-014's receipt fix does not transfer: receipts are safe on a shared
//   key because the Interlace spec pins their eight fields, so validate →
//   re-encode → compare closes the signable set. A JWT payload has no
//   schema; arbitrary claims ARE the useful surface. Key separation is the
//   only control that holds, and it holds even if every claim check is
//   deleted.
//
// LOCAL DEV REACHES THIS. `task dev` + `wrangler dev` in ../notme/worker/ is
// enough — the dev registry wires `notme-bot#JwtSigner`. Only `task
// serve:local` (raw workerd) cannot: there notme is an external service the
// gateway reaches over HTTP (ADR-0075 §14), and an RPC entrypoint binds only
// to a Worker in the same process. Two further things gate a working local
// token, and both are config rather than code: `actor.fingerprint` must be
// non-empty (an empty one disables the whole identity bridge, so all five
// paths 404 before signing is reached), and notme's `DELEGATED_JWT_ISSUERS`
// must list cloister's issuer.
//
// WHICH KEY JWKS PUBLISHES. With `NOTME_JWT` bound, /.well-known/jwks.json
// asks notme for the delegated key (`JwtSigner.issuerPublicKey(issuer)`) and
// publishes that, so it always names the key tokens are signed with; it fails
// closed (503) rather than fall back when the signer refuses or is
// unreachable. `manifest.actor.pubkeyBinding` is published only when no
// signer is bound, and then no token can be signed either.
//
// WHO GETS A TOKEN (ADR-0086). Only a caller holding a lease, checked by the
// lease gate for the one scope it asks for, even with the gate off. The
// token's subject is that caller, never the cluster.

import type { EdgeRoute } from "../router.ts";
import type { Env } from "../types.ts";
import { bindingText } from "../core-env.ts";
import type { Backend, Gateway, Route } from "../manifest/types.ts";
import { backendTools } from "../manifest/spec.ts";
import { resolveActorFingerprint } from "./actor-fingerprint.ts";
import { ERR_CA_UNAVAILABLE, gateAndVerify } from "./lease-middleware.ts";
import { receiptedAnswer } from "./receipt-emitter.ts";
import { receiptKeyLedger } from "../trust-store.ts";
import { readScope } from "./lease-scope.ts";
import { logEvent } from "../obs/log.ts";
import { base64Decode, base64ToBase64Url, base64UrlEncode } from "../wire/base64.ts";
import { bodyText } from "../wire/body-text.ts";
import { boundedBody } from "../wire/bounded-body.ts";
import { hexEncode } from "../wire/hex.ts";
import { hasMediaType } from "../wire/media-type.ts";

/** The lease gate, injectable for tests. Production uses `gateAndVerify`. */
export type TokenGate = typeof gateAndVerify;

// ── Path constants ────────────────────────────────────────────────────────

export const PATH_OIDC_DISCOVERY = "/.well-known/openid-configuration";
export const PATH_JWKS           = "/.well-known/jwks.json";
export const PATH_WEBFINGER      = "/.well-known/webfinger";
export const PATH_NOSTR_NIP05    = "/.well-known/nostr.json";
export const PATH_OAUTH_TOKEN    = "/oauth/token";

/**
 * The most bytes of a token request's form the endpoint reads: the bound the
 * MCP TypeScript SDK's token endpoint holds a form to. It parses the form with
 * `express.urlencoded`, which, given no limit, takes body-parser's default of
 * 100 KiB (102400 bytes, `lib/utils.js`). The endpoint reads the form before
 * the lease is checked, since the lease signs it.
 */
export const MAX_TOKEN_REQUEST_BYTES = 100 * 1024;

/**
 * RETIRED. notme replaced `POST /internal/sign-jwt` with a 404 whose body
 * names the replacement, for the reason it had already given when declining
 * `/internal/sign-receipt`: an `/internal/` prefix is publicly routable and is
 * therefore not an access control (notme ADR-015 / PR #62). Signing is now the
 * `NOTME_JWT` RPC entrypoint, on a DELEGATED key rather than the CA master.
 *
 * Kept as a name so the retired path stays greppable — this was the second
 * `/internal/` signing path notme refused, and the one cloister had not
 * migrated. Nothing may fetch it.
 */
export const RETIRED_NOTME_SIGN_JWT_PATH = "/internal/sign-jwt";

const ALL_PATHS = new Set<string>([
  PATH_OIDC_DISCOVERY,
  PATH_JWKS,
  PATH_WEBFINGER,
  PATH_NOSTR_NIP05,
  PATH_OAUTH_TOKEN,
]);

// ── Route ────────────────────────────────────────────────────────────────

export class WellKnownIdentityBridgeRoute implements EdgeRoute {
  private readonly manifest: Gateway;
  private readonly gate:     TokenGate;

  constructor(manifest: Gateway, gate: TokenGate = gateAndVerify) {
    this.manifest = manifest;
    this.gate     = gate;
  }

  match(request: Request): boolean {
    const url = new URL(request.url);
    if (!ALL_PATHS.has(url.pathname)) return false;
    // /oauth/token is POST per RFC 6749 §4.4; the four discovery
    // endpoints are GET. Reject other methods with 404 at the router
    // level so the response is indistinguishable from "no such route."
    if (url.pathname === PATH_OAUTH_TOKEN) return request.method === "POST";
    return request.method === "GET";
  }

  async handle(request: Request, env: Env): Promise<Response> {
    // Identity bridge is opt-in via the same lever as the native
    // One resolver, shared with the discovery doc: manifest value, else the
    // INTERLACE_ACTOR_FP binding, else genuinely disabled. Before this, an
    // operator with a live identity who had not restated its digest in the
    // manifest got the same bare 404 as one who had opted out.
    const fingerprint = resolveActorFingerprint(this.manifest.actor.fingerprint, env);
    if (!fingerprint) {
      return new Response("identity bridge disabled", { status: 404 });
    }

    const url = new URL(request.url);
    switch (url.pathname) {
      case PATH_OIDC_DISCOVERY: return this.handleOidcDiscovery(request, env);
      case PATH_JWKS:           return this.handleJwks(request, env);
      case PATH_WEBFINGER:      return this.handleWebFinger(request, env);
      case PATH_NOSTR_NIP05:    return this.handleNostrNip05(request, env);
      case PATH_OAUTH_TOKEN:    return this.handleOauthToken(request, env);
    }
    // Unreachable — match() filters to the five paths above.
    return new Response("not found", { status: 404 });
  }

  // ── /.well-known/openid-configuration ───────────────────────────────────

  private handleOidcDiscovery(request: Request, _env: Env): Response {
    const base = baseUrl(request);
    const doc = {
      issuer:                                base,
      jwks_uri:                              `${base}${PATH_JWKS}`,
      token_endpoint:                        `${base}${PATH_OAUTH_TOKEN}`,
      // The cluster master is Ed25519. RFC 8037 registers `EdDSA` as the
      // JWS `alg` value for Ed25519/Ed448 signatures.
      id_token_signing_alg_values_supported: ["EdDSA"],
      subject_types_supported:               ["public"],
      // Phase 1 has no authorization-code flow; clients receive an
      // id_token directly via client_credentials. Adding `code` is its
      // own ADR + bead.
      response_types_supported:              ["id_token"],
      grant_types_supported:                 ["client_credentials"],
    };
    return jsonResponse(doc);
  }

  // ── /.well-known/jwks.json ─────────────────────────────────────────────

  private async handleJwks(request: Request, env: Env): Promise<Response> {
    // Resolved, not raw: when the fallback supplied the fingerprint the raw
    // manifest value is "", and a JWK published under an empty `kid` matches
    // nothing a verifier looks up.
    const fingerprint = resolveActorFingerprint(this.manifest.actor.fingerprint, env) ?? "";

    // ── Ask the signer for its own key ───────────────────────────────────
    //
    // The key published here MUST be the key /oauth/token is signed with, or
    // every token this IdP issues fails verification. Those are two different
    // values in two different repos, and the previous arrangement kept them
    // aligned by asking an operator to copy one into the other by hand —
    // notme's migration note says "point pubkeyBinding at the delegated key".
    //
    // A hand-copied derived value is the drift class this whole surface exists
    // to remove. It is also unnecessary: notme SERVES the key, and its own
    // design doc observes that cloister "is already indifferent to which key it
    // publishes" because `kid` comes from the manifest rather than the key. The
    // indifference that made copying safe is exactly what makes asking safe.
    //
    // FAIL CLOSED rather than falling back. If the binding exists but the call
    // fails, publishing `pubkeyBinding` would publish the MASTER while notme
    // signs with the delegated key — the precise mismatch this removes, and it
    // would look healthy. A 503 says "not operational", which is true.
    const signer = env.NOTME_JWT;
    if (signer && typeof signer.issuerPublicKey === "function") {
      const issuer = baseUrl(request);
      let delegated;
      try {
        delegated = await signer.issuerPublicKey(issuer);
      } catch (error) {
        logEvent("warn", {
          target: "jwks", op: "issuer_public_key", outcome: "signer_unreachable",
          err: error,
        });
        return new Response("jwks: signer unreachable", { status: 503 });
      }
      if (!delegated?.ok) {
        logEvent("warn", {
          target: "jwks", op: "issuer_public_key", outcome: "signer_refused",
          code: delegated?.code ?? "unknown", issuer,
        });
        return new Response("jwks: issuer not delegated", { status: 503 });
      }
      return jsonResponse({ keys: [jwkFor(delegated.publicRawB64, fingerprint)] });
    }

    // No delegated signer bound — the pre-delegation path, where cloister
    // publishes whatever key the manifest names.
    const masterB64 = bindingText(env, this.manifest.actor.pubkeyBinding);
    if (!masterB64) {
      // The pubkey binding is unset — without it we can't publish a
      // verification key, so the IdP isn't operational. 503 matches the
      // ca-bundle-cache `CaUnavailableError` convention.
      return new Response("jwks: master pubkey binding unset", { status: 503 });
    }
    return jsonResponse({ keys: [jwkFor(masterB64, fingerprint)] });
  }

  // ── /.well-known/webfinger ─────────────────────────────────────────────

  private handleWebFinger(request: Request, _env: Env): Response {
    const url = new URL(request.url);
    const resource = url.searchParams.get("resource");
    if (!resource) {
      // RFC 7033 §4.2 — server MUST return 400 if `resource` is missing.
      return new Response("webfinger: missing resource parameter", { status: 400 });
    }
    // The cluster's WebFinger account is `acct:cluster@<host>`. We
    // accept any host matching the request — the cluster doesn't
    // mediate identity for other hosts, and refusing to lookup other
    // identities is the safe default per RFC 7033 §4.4.
    const expected = `acct:cluster@${url.host}`;
    if (resource !== expected) {
      // RFC 7033 §4.4 — 404 for an unknown account.
      return new Response("webfinger: unknown account", { status: 404 });
    }
    const base = baseUrl(request);
    const jrd = {
      subject: expected,
      links: [
        {
          // OIDC discovery link relation, RFC + OpenID Connect Discovery
          // 1.0 §2. Mastodon-flavored verification typically uses
          // `http://webfinger.net/rel/profile-page`, which isn't
          // applicable for a cluster; we surface the OIDC issuer
          // instead so clients can chain to /.well-known/openid-
          // configuration.
          rel:  "http://openid.net/specs/connect/1.0/issuer",
          href: base,
        },
        {
          // Self-link per RFC 7033 §8.4.
          rel:  "self",
          type: "application/jrd+json",
          href: `${base}${PATH_WEBFINGER}?resource=${encodeURIComponent(expected)}`,
        },
      ],
    };
    // RFC 7033 §4.2 — content-type MUST be `application/jrd+json`.
    return new Response(JSON.stringify(jrd, null, 2), {
      status: 200,
      headers: {
        "content-type":                "application/jrd+json; charset=utf-8",
        // RFC 7033 §5 — cross-origin access. WebFinger queries from
        // browsers (e.g. Mastodon's federation UI) require CORS.
        "access-control-allow-origin": "*",
        "cache-control":               "public, max-age=300, must-revalidate",
      },
    });
  }

  // ── /.well-known/nostr.json ────────────────────────────────────────────

  private handleNostrNip05(request: Request, env: Env): Response {
    // NIP-05 takes an optional `?name=<local>` query. The spec allows a
    // server to ignore unknown names; clients query for a specific name
    // before treating the response as a binding. We expose a single
    // identity — `cluster` — keyed off the same actor surface as the
    // other formats.
    const url = new URL(request.url);
    const requestedName = url.searchParams.get("name");
    const masterB64 = bindingText(env, this.manifest.actor.pubkeyBinding);
    if (!masterB64) {
      return new Response("nostr: master pubkey binding unset", { status: 503 });
    }
    // NIP-05 maps `name → pubkey-hex` (raw 32-byte Ed25519/secp256k1 key
    // encoded as 64 lowercase hex chars). The published surface here
    // uses the Ed25519 master pubkey — Nostr canonically uses
    // secp256k1, but the spec doesn't constrain the curve, only the
    // encoding. Consumers that strictly require secp256k1 will reject
    // this entry; that's fine — they fall back to other discovery.
    const pubHex = base64StdToHex(masterB64);
    const names = requestedName === null || requestedName === "cluster"
      ? { cluster: pubHex }
      : {};  // unknown name → empty mapping (NIP-05 §"Showing just the public key")
    const body = { names, relays: {} as Record<string, string[]> };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        // NIP-05 §"Allowing access from JavaScript apps" — wildcard
        // CORS is REQUIRED so browser-based clients can discover the
        // mapping.
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300, must-revalidate",
      },
    });
  }

  // ── /oauth/token ───────────────────────────────────────────────────────

  private async handleOauthToken(request: Request, env: Env): Promise<Response> {
    // RFC 6749 §4.4.2 — client_credentials request body is
    // application/x-www-form-urlencoded: the media type the request's
    // Content-Type names, read by the MIME grammar (`hasMediaType`), so a
    // parameter is the type's own and a longer type that starts the same is
    // another.
    if (!hasMediaType(request.headers, "application/x-www-form-urlencoded")) {
      return oauthError("invalid_request", "content-type must be application/x-www-form-urlencoded", 400);
    }
    // Kept as read: the lease gate verifies the caller's signature over these
    // bytes as they arrived (interlace-spec 0.1.0 §3.2), and the form is
    // their text, as `request.text()` reads it (`bodyText`). They are read
    // before the gate, and no more of them than MAX_TOKEN_REQUEST_BYTES.
    const read = await boundedBody(request, MAX_TOKEN_REQUEST_BYTES);
    if (read.kind === "tooLarge") {
      // RFC 9110 §15.5.14: the content is larger than the server will process.
      return oauthError(
        "invalid_request",
        `request body must not exceed ${MAX_TOKEN_REQUEST_BYTES} bytes`,
        413,
      );
    }
    const requestBody = read.bytes;
    // Reading a string as a form never fails: the URL Standard's
    // application/x-www-form-urlencoded parser decodes what it cannot read
    // as U+FFFD.
    const form = new URLSearchParams(bodyText(requestBody));
    const grantType = form.get("grant_type");
    if (grantType !== "client_credentials") {
      // RFC 6749 §5.2 — `unsupported_grant_type` is the canonical code.
      return oauthError("unsupported_grant_type", `grant_type "${grantType ?? ""}" not supported`, 400);
    }
    // ONE scope per token (ADR-0086). RFC 6749 §3.3 lets a server refuse a
    // request without one, and one scope is what the lease gate can check:
    // the token may only carry authority the caller's lease already covers.
    // The parameter is read as it is written, by the lease scope grammar
    // (interlace-spec 0.2.0-draft SCOPES.md §2), whose scopes are each an
    // RFC 6749 scope-token: no space, so no list, is one.
    const scopeParameter = form.get("scope") ?? "";
    if (scopeParameter === "") {
      return oauthError("invalid_scope", "request exactly one scope: the request names none", 400);
    }
    const asked = readScope(scopeParameter);
    if (!asked.ok) {
      return oauthError("invalid_scope", `request exactly one scope: ${asked.refusal}`, 400);
    }
    const requestedScope = asked.scope.text;

    // Client authentication is the caller's lease (ADR-0086): a notme-issued
    // certificate and a signature over this request, checked by the same gate
    // as every lease-gated route (ADR-0053), for the scope asked for. RFC 6749
    // §4.4 requires the client credentials grant to authenticate its client.
    // `denyWhenOff`: the token names its caller, so even the dev opt-out
    // (gate off, no lease) is refused rather than minting a nameless token.
    // One clock reading for the check and the token, so the token's life
    // starts at the time its lease was checked at.
    const nowMs = Date.now();
    const verdict = await this.gate(env, nowMs, {
      req: request, body: requestBody, method: "oauth-token", need: asked.scope, policy: this.manifest.policy,
    }, { denyWhenOff: true });
    if (verdict.kind === "reject" && verdict.code === ERR_CA_UNAVAILABLE) {
      return oauthError("temporarily_unavailable", "token issuance unavailable", 503);
    }
    if (verdict.kind !== "pass") {
      // RFC 6749 §5.2: invalid_client is 401, with the scheme the client used.
      return oauthError("invalid_client", "client authentication failed", 401, { "www-authenticate": "Signet" });
    }
    const lease = verdict.lease;

    // `audience` is an OIDC core extension; default to the issuer if unset.
    const base = baseUrl(request);
    const audience = form.get("audience") ?? base;

    // Build JWT header + payload. JWS compact (RFC 7515 §3.1) is
    // `b64url(header).b64url(payload).b64url(sig)`.
    //
    // The token lives no longer than the gateway's declared maximum
    // (`[gateway.policy].maxCertLifetimeSeconds`), and ends with the
    // certificate whose lease authorized it, as signet ends a certificate
    // with the token it was issued for. The lease check accepts a certificate
    // through its notAfter (RFC 5280 §4.1.2.5: the period is inclusive), and
    // a JWT is refused from its exp on (RFC 7519 §4.1.4), so the token's exp
    // is at most the second after the certificate's last.
    const nowSec = Math.floor(nowMs / 1000);
    const expSec = Math.min(nowSec + this.manifest.policy.maxCertLifetimeSeconds, lease.notAfter + 1);
    // Same resolver as the gate above; `handle()` already refused the request
    // if this is null, so the ?? "" is unreachable rather than a default.
    const fingerprint = resolveActorFingerprint(this.manifest.actor.fingerprint, env) ?? "";
    const header = {
      alg: "EdDSA",
      typ: "JWT",
      kid: fingerprint,
    };
    // The subject is the caller, never the cluster (ADR-0086): a token in the
    // cluster's own name would let any lease holder speak as the cluster.
    // `kid` stays the cluster's fingerprint, because it names the issuer's key.
    const payload: Record<string, unknown> = {
      iss:   base,
      aud:   audience,
      sub:   lease.peerFp,
      iat:   nowSec,
      exp:   expSec,
      scope: requestedScope,
    };

    const headerB64u   = base64UrlEncode(new TextEncoder().encode(JSON.stringify(header)));
    const payloadB64u  = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
    const signingInput = `${headerB64u}.${payloadB64u}`;

    // Delegate the Ed25519 sign to notme over the `NOTME_JWT` RPC entrypoint
    // (notme ADR-015 / PR #62). cloister assembles the JWS compact form
    // locally; the private key is born in CF and never leaves notme.
    //
    // The key is DELEGATED, NOT the CA master. notme refused the master-key
    // version of this because its own access tokens (typ "at+jwt", iss
    // "https://auth.notme.bot") are signed with the master and
    // `verifyAccessToken`'s issuer check is optional by default — so signing
    // arbitrary `header.payload` bytes with it is an AUTHENTICATION BYPASS,
    // not merely a forgery oracle. It hands back a credential that already
    // verifies, rather than one someone still has to get accepted.
    //
    // `issuer` is the `iss` claim, and is what notme's DELEGATED_JWT_ISSUERS
    // allowlist is keyed on. Passing the two segments separately rather than
    // the joined `signingInput` is notme's contract: the signer re-derives
    // what it signs from the parts it was given, so cloister cannot hand it a
    // joined string whose halves differ from what cloister built.
    const signature = await fetchJwtSignature(env, {
      issuer:     base,
      headerB64:  headerB64u,
      payloadB64: payloadB64u,
    });
    if (signature === null) {
      // Notme unreachable, returned non-200, or returned a malformed
      // response. 503 with `temporarily_unavailable` per RFC 6749 §5.2.
      return oauthError(
        "temporarily_unavailable",
        "token signing service unavailable",
        503,
      );
    }

    const jwt = `${signingInput}.${signature}`;
    const body = {
      access_token: jwt,
      token_type:   "Bearer",
      expires_in:   expSec - nowSec,
      scope:        requestedScope,
    };
    const answer = new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        "content-type":  "application/json; charset=utf-8",
        // RFC 6749 §5.1 — token responses MUST NOT be cached.
        "cache-control": "no-store",
        "pragma":        "no-cache",
      },
    });
    // The caller's lease admitted the request, so the answer carries its
    // receipt (RECEIPTS.md §2.6), signed as every lease-gated route's is,
    // over its status, its bytes and the request the lease signed
    // (ADR-0007, amended 2026-12-23). The receipt commits to the body's
    // hash, so it holds no token. A refusal above carries none.
    return receiptedAnswer(answer, env, receiptKeyLedger(env), lease, "oauth_token");
  }
}

// ── Capability synthesis (currently unused publicly but kept for parity) ──

/**
 * Aggregate capability names across the manifest's mcp routes. Mirrors
 * the projection in `src/routes/well-known.ts:synthesize` so the
 * identity bridge can expose the same set if/when an OIDC `scope_values`
 * field needs to be advertised; not surfaced today.
 */
export function capabilityNames(manifest: Gateway): readonly string[] {
  return manifest.routes.flatMap(routeCapabilityNames);
}

function routeCapabilityNames(route: Route): readonly string[] {
  if (!("mcp" in route.kind)) return [];
  return route.kind.mcp.backends.flatMap(backendCapabilityNames);
}

function backendCapabilityNames(backend: Backend): readonly string[] {
  return backendTools(backend).map((t) => t.name);
}

// ── Notme delegation ─────────────────────────────────────────────────────

/**
 * Ask notme's `NOTME_JWT` RPC entrypoint to sign the token's two segments,
 * and return the base64url signature. Returns `null` on any failure; the
 * caller maps null → 503 so the OAuth error stays out of the failure
 * detail (no signing-key oracle).
 *
 * Exported for testability: a test binds `NOTME_JWT` to a stand-in, and
 * can assert the contract independently.
 */
export async function fetchJwtSignature(
  env: Env,
  params: { issuer: string; headerB64: string; payloadB64: string },
): Promise<string | null> {
  const signer = env.NOTME_JWT;
  // Absent binding is the `task serve:local` case, not an error: under raw
  // workerd notme is an external service, outside the gateway's process, and
  // an RPC entrypoint binds only to a Worker in the same process.
  // Returning null yields the same 503 the caller already produced.
  if (!signer || typeof signer.signJwt !== "function") {
    logEvent("warn", {
      target: "oauth_token", op: "sign_jwt",
      outcome: "no_signer_binding",
    });
    return null;
  }

  try {
    const result = await signer.signJwt(params);
    if (!result?.ok) {
      // The RESPONSE stays a constant 503 — telling a caller apart "notme is
      // down" from "your issuer is not delegated" would leak operator
      // configuration. The OPERATOR is a different audience, and withholding
      // the reason from them buys nothing: without this line, the single most
      // likely local-dev failure (notme's DELEGATED_JWT_ISSUERS not listing
      // cloister's issuer, which is unset by default) presents as a bare 503
      // with no way to tell it from an unreachable notme.
      logEvent("warn", {
        target: "oauth_token", op: "sign_jwt",
        outcome: "signer_refused",
        code: result?.code ?? "unknown",
        issuer: params.issuer,
      });
      return null;
    }

    const sig = result.signature;
    // Ed25519 is 64 bytes (RFC 8032 §5.1.6). Checking the length rather than
    // trusting the shape keeps a truncated or wrong-curve signature from being
    // assembled into a JWS that then fails verification somewhere less
    // diagnosable than here.
    if (!(sig instanceof Uint8Array) || sig.length !== 64) return null;

    return base64UrlEncode(sig);
  } catch (error) {
    // Surfaced to the operator, constant to the caller — see the note above.
    logEvent("warn", {
      target: "oauth_token", op: "sign_jwt",
      outcome: "signer_unreachable",
      err: error,
    });
    return null;
  }
}

// ── helpers ──────────────────────────────────────────────────────────────

function baseUrl(request: Request): string {
  // Compute the issuer URL from the inbound Request — workerd /
  // Cloudflare Workers populate request.url with the public-facing
  // origin, so this is the canonical issuer for the deployment.
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status: 200,
    headers: {
      "content-type":  "application/json; charset=utf-8",
      "cache-control": "public, max-age=300, must-revalidate",
    },
  });
}

function oauthError(
  code:        string,
  description: string,
  status:      number,
  extra:       Record<string, string> = {},
): Response {
  // RFC 6749 §5.2 — error response is a JSON object with `error` (and
  // optional `error_description`). Status is 400/401/413/503 depending on
  // case; `temporarily_unavailable` is 503.
  return new Response(
    JSON.stringify({ error: code, error_description: description }),
    {
      status,
      headers: {
        "content-type":  "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...extra,
      },
    },
  );
}

/**
 * RFC 8037 §2 EdDSA JWK. `x` is base64url-no-pad over the raw public key; the
 * stored/served value may be base64-standard (mirroring CABundle.keys per
 * cloister-c614ae), so it is converted here.
 *
 * `kid` is the cluster's actor fingerprint, NOT derived from the key — which is
 * what lets the published key change (master → delegated) without every
 * verifier's pinned identifier moving.
 */
function jwkFor(pubkeyB64: string, kid: string) {
  return {
    kty: "OKP",
    crv: "Ed25519",
    x: base64ToBase64Url(pubkeyB64),
    kid,
    alg: "EdDSA",
    use: "sig",
  };
}

/** base64-standard → lowercase hex. */
function base64StdToHex(s: string): string {
  return hexEncode(base64Decode(s));
}
