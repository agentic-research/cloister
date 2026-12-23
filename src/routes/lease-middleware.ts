// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Lease middleware (cloister-bd7770).
//
// Wraps `POST /mcp` so every authenticated call passes through:
//
//   1. Header parsing      — Authorization: Signet <cert>, X-Signet-Sig,
//                            X-Signet-Ts, X-Signet-Nonce.
//   2. Cert chain verify   — wasm32 leyline-sign verifies the cert is
//                            signed by the cluster master (active key,
//                            falling back to prev key during a rotation
//                            window per the CA bundle).
//   3. Claims required     — Interlace certs MUST carry epoch + peer_fp +
//                            scope; Phase 1 fails closed if any is missing.
//   4. Epoch check         — `cert.epoch` ∈ {bundle.epoch, bundle.epoch-1
//                            during rotation}; older = revoked.
//   5. Validity window     — server clock ∈ [not_before, not_after].
//   6. Request signature   — Ed25519(claims.ephemeral_pubkey, sig,
//                            canonical-bytes(method,url,ts,nonce,body)).
//   7. Scope check         — cert.scope ⊇ requested-tool scope.
//   8. Replay + chain      — TrustStore.verifyLeaseAndAdvanceChain
//                            (cloister-ee51b8): single RPC, atomic
//                            seen_nonces INSERT-OR-FAIL + lease counter
//                            UPSERT inside one transactionSync. Replaces
//                            the legacy two-RPC pair (e1d54e + c5c846).
//   9. Dispatch            — caller passes through to McpEdgeRoute.
//
// Per ADR-0007: NO INTERLACE_DEV_BYPASS escape hatch. Always-on auth.

import type { Env } from "../types.ts";
import { errResponse, type JsonRpcId } from "../types.ts";
import { CaUnavailableError, isCertEpochCurrent, type CABundle } from "../storage/ca-bundle-cache.ts";
import { resolveCABundle } from "../storage/ca-bundle-source.ts";
import { leaseEnforced } from "./lease-gate.ts";
import { logEvent } from "../obs/log.ts";
import { verifyCertChain, type CertClaims } from "../wire/signet-verify.ts";
import { base64Decode, base64UrlEncode, canonicalBase64UrlBytes } from "../wire/base64.ts";
import { canonicalDecimalValue } from "../wire/decimal.ts";
import { hexEncode } from "../wire/hex.ts";
import { trustStoreStub } from "../trust-store.ts";

// ── Error codes ──────────────────────────────────────────────────────────
//
// Cloister-specific JSON-RPC error codes. Stable for clients to switch on.
//
// Allocation (MCP 2026-07-28 error-code policy): -32000..-32019 is
// implementation-defined — every code below lives there, grandfathered.
// -32020..-32099 is RESERVED for the MCP specification (e.g.
// HeaderMismatchError -32020, emitted by validateMcpHeaders in routes/mcp.ts)
// — never allocate cloister codes in that range. This comment previously
// claimed the codes sat "outside the reserved -32700..-32099 range" while
// defining them inside it; the new policy replaces that framing.
//
// Known cross-revision ambiguity, deliberate: ERR_SCOPE_DENIED is -32002,
// which pre-2026-07-28 MCP used for resource-not-found (since moved to
// -32602). A client on the old revision may read cloister's scope-denied as
// not-found. Renumbering would break existing callers for a transitional
// ambiguity; the message string disambiguates.

export const ERR_UNAUTHENTICATED = -32001;
export const ERR_SCOPE_DENIED    = -32002;
export const ERR_BAD_REQUEST_SIG = -32003;
export const ERR_REPLAY          = -32004;
export const ERR_CA_UNAVAILABLE  = -32005;
export const ERR_EPOCH_MISMATCH  = -32006;
export const ERR_CLOCK_SKEW      = -32008;

export type LeaseErrorCode =
  | typeof ERR_UNAUTHENTICATED
  | typeof ERR_SCOPE_DENIED
  | typeof ERR_BAD_REQUEST_SIG
  | typeof ERR_REPLAY
  | typeof ERR_CA_UNAVAILABLE
  | typeof ERR_EPOCH_MISMATCH
  | typeof ERR_CLOCK_SKEW;

/**
 * Maximum tolerated divergence between caller-claimed `X-Signet-Ts`
 * and server clock. Rejects requests with `ts` more than ±60s from
 * `nowMs` (cloister-c7e3e3 / threat-model §6.2.7).
 *
 * Why 60s: matches notme's typical cert-mint clock-skew tolerance and
 * is well inside the 5-minute cert TTL. Tighter than this risks legitimate
 * NTP skew on dev machines; looser opens a longer replay-window before
 * cert expiry (defense-in-depth — the seen_nonces ledger handles
 * exact replays, this bounds time-shifted replays).
 */
export const MAX_CLOCK_SKEW_MS = 60_000;

// ── Header parsing ───────────────────────────────────────────────────────

/**
 * The four lease headers (interlace-spec 0.1.0 §3.1), in the order a refusal
 * names a missing one: the order of LLO's reference validator
 * (credential-isolation/v1 `validate.py`, `REQUIRED_REQUEST_HEADERS`).
 */
export const LEASE_HEADERS = ["Authorization", "X-Signet-Sig", "X-Signet-Nonce", "X-Signet-Ts"] as const;
export type LeaseHeader = (typeof LEASE_HEADERS)[number];

/** The scheme `Authorization` names, with the one space after it (§3.1, case-sensitive). */
const SIGNET_SCHEME = "Signet ";

/** The fewest raw bytes a nonce holds (§3.1). */
const MIN_NONCE_BYTES = 16;

/** The bytes of an Ed25519 signature (RFC 8032 §5.1.6). */
const SIGNATURE_BYTES = 64;

export interface ParsedAuthHeaders {
  certDer: Uint8Array;
  /** The Ed25519 signature: `SIGNATURE_BYTES` bytes. */
  sig:     Uint8Array;
  /** X-Signet-Ts as sent, the one decimal text of `ts`. The signature takes it as written (§3.2). */
  tsText:  string;
  /** X-Signet-Ts read: Unix milliseconds. */
  ts:      number;
  /** The nonce's raw bytes: at least `MIN_NONCE_BYTES`. */
  nonce:   Uint8Array;
}

/**
 * Why a request's lease headers are refused before anything is verified. The
 * kinds are LLO's (credential-isolation/v1, `adversarial-malformed-envelope.json`
 * and the reference validator), so a conformance vector's expected kind is one
 * of these.
 */
export type AuthHeaderError =
  | { kind: "missing_required_header"; header: LeaseHeader }
  | { kind: "malformed_nonce" }
  | { kind: "malformed_ts" }
  | { kind: "malformed_sig" }
  | { kind: "malformed_cert" };

/**
 * Read the four lease headers off a Request as LLO's reference validator reads
 * them, and in its order: a header that is absent, then the nonce, the
 * timestamp, the signature and the certificate. Each is read only as the one
 * text of its value, base64url with no padding and no stray bits, or a decimal
 * with no leading zero, so no other text of a request a caller signed is taken
 * for that request. It verifies nothing.
 *
 * Wire shape (§3.1):
 *   Authorization:  Signet <base64url certificate DER>
 *   X-Signet-Sig:   <base64url Ed25519 signature, 64 bytes>
 *   X-Signet-Ts:    <unix-ms, decimal>
 *   X-Signet-Nonce: <base64url, at least 16 bytes>
 */
export function parseAuthHeaders(req: Request): ParsedAuthHeaders | AuthHeaderError {
  for (const header of LEASE_HEADERS) {
    if (!req.headers.has(header)) return { kind: "missing_required_header", header };
  }

  const nonce = canonicalBase64UrlBytes(req.headers.get("X-Signet-Nonce")!);
  if (nonce === null || nonce.length < MIN_NONCE_BYTES) return { kind: "malformed_nonce" };

  // The validator reads `[1-9][0-9]*`. A value past Number.MAX_SAFE_INTEGER,
  // which no number holds exactly, is refused here as well; the validator
  // leaves it to the clock bound (§3.4 step 2), which refuses it too.
  const tsText = req.headers.get("X-Signet-Ts")!;
  const ts = canonicalDecimalValue(tsText);
  if (ts === null || ts === 0) return { kind: "malformed_ts" };

  const sig = canonicalBase64UrlBytes(req.headers.get("X-Signet-Sig")!);
  if (sig === null || sig.length !== SIGNATURE_BYTES) return { kind: "malformed_sig" };

  const authorization = req.headers.get("Authorization")!;
  const certDer = authorization.startsWith(SIGNET_SCHEME)
    ? canonicalBase64UrlBytes(authorization.slice(SIGNET_SCHEME.length))
    : null;
  if (certDer === null || certDer.length === 0) return { kind: "malformed_cert" };

  return { certDer, sig, tsText, ts, nonce };
}

// ── Canonical request bytes ──────────────────────────────────────────────

/**
 * Build the canonical bytes the caller should have signed. Deterministic
 * and byte-stable: same inputs → same bytes, on any host. The caller
 * computes these the same way and signs with their ephemeral key; we
 * recompute and verify the signature.
 *
 * Format (newline-separated; LF only, no CRLF):
 *
 *   <method>\n<full-url>\n<unix-ms-ts>\n<nonce-b64-no-padding>\n<body>
 *
 * `ts` is the X-Signet-Ts header's text, which the bytes hold as sent
 * (interlace-spec 0.1.0 §3.2: "identical to the X-Signet-Ts header value").
 *
 * Why this shape: each field has a defined separator and the order is
 * lexicographically obvious.
 *
 * `body` is the request body's bytes as they arrived, appended after the
 * fourth LF as they are (§3.2: "the raw request body"; the reference
 * implementation passes bytes through verbatim). The four fields before it
 * are text, written as UTF-8; the body is not text. It is never decoded and
 * re-encoded: decoding turns each byte UTF-8 does not read into U+FFFD, and
 * the Encoding Standard's UTF-8 decode drops a leading byte order mark too,
 * so a decoded body would give bodies that differ one canonical form, and a
 * body that is not UTF-8 the form of another body (interlace-spec 0.1.0 §3.2
 * and erratum 5). A GET's body is empty.
 *
 * No length prefixes — order + LF separators are sufficient because no
 * field can contain a literal LF except `body`, and the body is the
 * trailing field. (If body legitimately contains LFs, that's still
 * fine: the LFs are at the end, after all the fixed-position fields.)
 */
export function canonicalRequestBytes(
  method: string,
  url:    string,
  ts:     string,
  nonce:  Uint8Array,
  body:   Uint8Array,
): Uint8Array {
  const nonceB64 = base64UrlEncode(nonce);
  const head = new TextEncoder().encode(`${method}\n${url}\n${ts}\n${nonceB64}\n`);
  const bytes = new Uint8Array(head.length + body.length);
  bytes.set(head, 0);
  bytes.set(body, head.length);
  return bytes;
}

// ── Scope grammar + glob match ───────────────────────────────────────────

/**
 * Derive the scope string for a JSON-RPC tools/call. Per ADR-0007:
 *
 *   tools/list                          → "tools:list"
 *   tools/call name=X (no args)         → "X:*"
 *   tools/call name=X args.repo=R       → "X:R"
 *
 * The grammar is intentionally simple. Per-tool scope refinement (e.g.
 * mache_search needing finer granularity) lives in the tool's own
 * implementation, not in the scope grammar.
 */
export function deriveRequestScope(method: string, params: unknown): string {
  if (method === "tools/list") return "tools:list";
  // SEP-2575's discovery method (cloister-dabbe1). An explicit entry so a
  // standard cert profile can grant it — the `unknown:` fallthrough is
  // grantable only to a "*" cert, and server/discover is a spec MUST that
  // clients are expected to call FIRST. Gate posture stays: it is still
  // lease-gated (ADR-0016 private registry; threat model §9 anti-enumeration
  // — the documented deviation from the spec's pre-auth discovery intent).
  // `subscriptions/listen` has no entry: the gateway does not implement it
  // (`SERVER_CAPABILITIES`, src/routes/mcp.ts), so its scope is the one of
  // any method the gateway does not serve.
  if (method === "server/discover") return "server:discover";
  if (method !== "tools/call") return `unknown:${method}`;

  const p = params as { name?: string; arguments?: { repo?: string } } | undefined;
  if (!p?.name) return "tools:call:no_name";
  const repo = p.arguments?.repo;
  return repo ? `${p.name}:${repo}` : `${p.name}:*`;
}

/**
 * Returns true iff the cert's scope grants the requested scope. Glob
 * semantics:
 *
 *   "X:*"  matches ANY "X:something"
 *   "X:R"  matches only "X:R"
 *   "*"    matches anything (admin certs only — should never be
 *          minted in production)
 *
 * No multi-component wildcards (e.g. "X:R/*") in v1; revisit when a
 * use case appears.
 */
export function scopeAllows(certScope: string, requested: string): boolean {
  if (certScope === "*") return true;
  if (certScope === requested) return true;

  // Trailing :* — match prefix before the colon.
  if (certScope.endsWith(":*")) {
    const prefix = certScope.slice(0, -1);  // includes the colon
    return requested.startsWith(prefix);
  }

  return false;
}

// ── JSON-RPC error response builders ─────────────────────────────────────

/**
 * The answer to a request the gate refuses: its JSON-RPC error, at the HTTP
 * status of its class. `id` is the one the route answers with, which the
 * route's revision writes (`answerId`, src/routes/mcp.ts); `undefined` writes
 * none.
 */
export function leaseErrorResponse(
  id: JsonRpcId | undefined,
  code: LeaseErrorCode,
  message: string,
): Response {
  // 401 for cert-related, 403 for scope, 503 for ca_unavailable, etc.
  const httpStatus =
    code === ERR_SCOPE_DENIED                                  ? 403 :
    code === ERR_CA_UNAVAILABLE || code === ERR_EPOCH_MISMATCH ? 503 :
    code === ERR_CLOCK_SKEW                                    ? 401 :
                                                                 401 ;

  return Response.json(errResponse(id, code, message), { status: httpStatus });
}

// ── Lease counter integration with TrustStore ───────────────────────────

/**
 * Compute a fingerprint for a cert (sha256-hex of its DER). Used as the
 * `last_cert_fp` value in the lease counter row, and as the input to
 * the chain hash.
 */
export async function certFingerprint(certDer: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", certDer);
  return hexEncode(new Uint8Array(hash));
}

// ── Verify orchestrator ──────────────────────────────────────────────────

export interface VerifiedLease {
  /** Peer fingerprint claimed by the cert. */
  peerFp: string;
  /** Cert's scope claim. */
  scope:  string;
  /** Cert's epoch (matches CA bundle). */
  epoch:  number;
  /** sha256-hex of the cert DER, used as last_cert_fp. */
  certFp: string;
  /** Nonce from the request (anti-replay). */
  nonce:  Uint8Array;
  /**
   * The canonical request bytes the caller's signature verified over
   * (interlace-spec 0.1.0 §3.2): its method, URL, signed timestamp, nonce
   * and body. A receipt's `request_hash` is their SHA-256, so it commits to
   * the request the caller signed (RECEIPTS.md §5).
   */
  requestCanon: Uint8Array;
  /**
   * Cert DER bytes (raw). Pass-through from `parseAuthHeaders.certDer` so
   * downstream orchestrators (e.g. cross-DO `bead_create`, cloister-492c08)
   * can put the cert in a `peer_attestations` row without re-decoding.
   * Always populated when verify succeeds.
   */
  certDer: Uint8Array;
  /**
   * Ed25519 signature bytes the caller produced over the canonical
   * request bytes. Pass-through from `parseAuthHeaders.sig`. Used by
   * the same downstream orchestrators as `certDer`. Always populated
   * when verify succeeds.
   */
  sig:    Uint8Array;
  /**
   * The 32-byte confinementDigest committed in the cert's Interlace
   * identity (cloister/confinement/v1 §8, OID …1.7), when present. Undefined
   * for certs minted before LLO v0.7.6 or without a confinement commitment.
   * Surfaced here so a future runner (ADR-0044) can cross-check it against
   * the bundle's enforced ConfinementManifest, and so attestation rows can
   * record which confinement identity authorized the call. Per cloister-c80953.
   */
  confinementDigest?: Uint8Array;
}

export type VerifyError = {
  code: LeaseErrorCode;
  message: string;
};

/**
 * Resolve the master pubkey to verify a cert against. Returns the active
 * key first; if `prevKeyId` is set we may need to retry the verify with
 * the previous key (rotation window). Caller does the retry.
 */
function bundleMasterPubkeys(bundle: CABundle): { active: Uint8Array; prev?: Uint8Array } {
  // notme writes the bundle's keys in base64 (RFC 4648 §4), as Go's
  // encoding/json writes bytes (notme:worker/src/revocation.ts).
  const active = base64Decode(bundle.keys[bundle.keyId] ?? "");
  if (bundle.prevKeyId !== undefined) {
    const prev = bundle.keys[bundle.prevKeyId];
    if (prev !== undefined) return { active, prev: base64Decode(prev) };
  }
  return { active };
}

/**
 * Verify the request signature: Ed25519(claims.ephemeralPubkey, sig,
 * canonical-bytes). Uses Web Crypto's raw-key import, which workerd
 * supports for Ed25519. A throw from the crypto layer surfaces as
 * `ok: false` so callers don't have to try/catch.
 */
async function verifyRequestSignature(
  ephemeralPubkey: Uint8Array,
  sig:             Uint8Array,
  canonical:       Uint8Array,
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      ephemeralPubkey as BufferSource,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify(
      "Ed25519",
      key,
      sig as BufferSource,
      canonical as BufferSource,
    );
    return { ok };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : "crypto failed" };
  }
}

/**
 * Run the full lease verification pipeline. Returns a `VerifiedLease` on
 * success or a typed `VerifyError` on any failure. Always fails closed.
 *
 * Inputs the caller must provide:
 *   - `req` — the inbound Request
 *   - `body` — the request body's bytes as they arrived, which the
 *     signature covers (already read; rebuilding from req would consume
 *     it again)
 *   - `method`, `params` — the message's, which the requested scope is
 *     derived from (`deriveRequestScope`). The verifier reads no JSON-RPC
 *     `id`: a notification has none, and a route that speaks no JSON-RPC
 *     has none to give
 *   - `env` — for TrustStore access
 *   - `bundle` — current CA bundle (caller fetches via the cache module
 *     so the cache lifecycle is centralized; we're given the bundle
 *     ready-to-use). Master pubkey is `bundle.keys[bundle.keyId]`.
 *   - `nowMs` — server clock at verify time, for validity-window check.
 */
export async function verifyAndUpsertLease(args: {
  req:    Request;
  body:   Uint8Array;
  method: string;
  params: unknown;
  env:    Env;
  bundle: CABundle;
  nowMs:  number;
  /**
   * Override the scope derived from (method, params) — used by routes
   * whose scope grammar doesn't fit JSON-RPC (e.g. GET /interlace/peers/{fp}
   * needs scope `disclosure:<fp>`, which has no JSON-RPC equivalent).
   * When unset, the orchestrator calls `deriveRequestScope(method, params)`.
   */
  requestedScope?: string;
}): Promise<VerifiedLease | VerifyError> {
  // 1. Header parse.
  const headers = parseAuthHeaders(args.req);
  if ("kind" in headers) {
    return {
      code: ERR_UNAUTHENTICATED,
      message: headers.kind === "missing_required_header"
        ? `lease auth header malformed: ${headers.kind} ${headers.header}`
        : `lease auth header malformed: ${headers.kind}`,
    };
  }

  // 1b. Clock-skew bound. The signature binds the timestamp's text, and so
  // its value, to the canonical bytes, so a tampered ts fails the sig check;
  // this catches a *legitimate* envelope replayed long after the wall-clock
  // moved past the cert TTL gap (defense-in-depth alongside the
  // seen_nonces ledger). Per cloister-c7e3e3 / threat model §6.2.7.
  const skewMs = Math.abs(args.nowMs - headers.ts);
  if (skewMs > MAX_CLOCK_SKEW_MS) {
    return {
      code: ERR_CLOCK_SKEW,
      message: `client timestamp skew ${skewMs}ms exceeds tolerance (±${MAX_CLOCK_SKEW_MS}ms)`,
    };
  }

  // 2. Cert chain verify against the cluster master. Try active first;
  // fall back to prev during a rotation window. The bundle's keyId rolls
  // forward; certs minted just before the roll point are still valid for
  // one window.
  const { active, prev } = bundleMasterPubkeys(args.bundle);
  if (active.length === 0) {
    return { code: ERR_CA_UNAVAILABLE, message: "CA bundle missing active master pubkey" };
  }
  let chain = verifyCertChain(headers.certDer, active);
  if (!chain.ok && prev !== undefined) {
    chain = verifyCertChain(headers.certDer, prev);
  }
  if (!chain.ok) {
    return {
      code: ERR_UNAUTHENTICATED,
      message: `cert chain verify failed: ${chain.reason}`,
    };
  }
  const claims: CertClaims = chain.claims;

  // 3. Required Interlace claims. Phase 1 mandates all three; admin /
  // bootstrap certs that elide them are out of scope.
  if (claims.epoch === undefined || claims.peerFp === undefined || claims.scope === undefined) {
    return {
      code: ERR_UNAUTHENTICATED,
      message: "cert missing required Interlace claims (epoch, peer_fp, scope)",
    };
  }

  // 4. Epoch currency. `isCertEpochCurrent` accepts current + (rotation
  // window) prev. Same window the master-pubkey fallback above honors.
  if (!isCertEpochCurrent(claims.epoch, args.bundle)) {
    return {
      code: ERR_EPOCH_MISMATCH,
      message: `cert.epoch=${claims.epoch} not current (bundle.epoch=${args.bundle.epoch})`,
    };
  }

  // 5. Validity window. Server clock is the truth; client-claimed `ts`
  // is checked against canonical-bytes via the signature, not directly.
  const nowSec = Math.floor(args.nowMs / 1000);
  if (nowSec < claims.notBefore || nowSec > claims.notAfter) {
    return {
      code: ERR_UNAUTHENTICATED,
      message: `cert outside validity window (now=${nowSec}, [${claims.notBefore},${claims.notAfter}])`,
    };
  }

  // 6. Request signature. Caller signed the canonical bytes with the
  // cert's ephemeral private key; verify against the SPKI we just
  // extracted from the cert.
  const canonical = canonicalRequestBytes(
    args.req.method,
    args.req.url,
    headers.tsText,
    headers.nonce,
    args.body,
  );
  const sigCheck = await verifyRequestSignature(claims.ephemeralPubkey, headers.sig, canonical);
  if (!sigCheck.ok) {
    return {
      code: ERR_BAD_REQUEST_SIG,
      message: sigCheck.reason ? `request signature invalid: ${sigCheck.reason}` : "request signature invalid",
    };
  }

  // 7. Scope check. Cert says what the holder may do; request derives
  // what was actually attempted. scopeAllows enforces glob containment.
  // Caller may override the derived scope (GET disclosure routes do this
  // because their scope isn't JSON-RPC-shaped).
  const requestedScope = args.requestedScope ?? deriveRequestScope(args.method, args.params);
  if (!scopeAllows(claims.scope, requestedScope)) {
    return {
      code: ERR_SCOPE_DENIED,
      message: `cert scope '${claims.scope}' does not allow '${requestedScope}'`,
    };
  }

  // 8 + 9. Replay defense + lease counter, in ONE cross-DO RPC
  // (cloister-ee51b8): `verifyLeaseAndAdvanceChain`, the counter's one
  // writer. They were once two sequential RPCs, the ledger's and the
  // counter's:
  //
  //   - Perf: the two RPCs together accounted for ~85% of the lease
  //     pipeline cost. Coalescing halves the cross-DO overhead.
  //   - Atomicity: the previous shape committed `seen_nonces` before
  //     `peer_lease_counters`, with no shared transaction. A crash
  //     between the two left the nonce consumed but the chain
  //     un-advanced — a §13.2 off-by-one signal even though the cluster
  //     did nothing wrong. The new RPC wraps both writes in one
  //     `transactionSync` on the DO so either both land or neither does.
  //
  // Semantics preserved: a duplicate (cert_fp, nonce) short-circuits to
  // ERR_REPLAY BEFORE the counter advances (the chain never records
  // replay attempts as legitimate calls). Per cloister-c5c846 / threat-
  // model §6.2.3 + §6.2.8.
  const certFp = await certFingerprint(headers.certDer);
  const nonceB64 = base64UrlEncode(headers.nonce);
  const trustStore = trustStoreStub(args.env);

  // The chain folds the X-Signet-Ts the caller signed, so the peer can
  // reconstruct it; the row's updated_at and the ledger take the gateway's
  // clock (ADR-0007, amendment 2026-12-22).
  const result = await trustStore.verifyLeaseAndAdvanceChain({
    peerFp:   claims.peerFp,
    certFp,
    nonce:    nonceB64,
    signedTs: headers.ts,
    nowMs:    args.nowMs,
  });
  if (result.replayed) {
    return {
      code: ERR_REPLAY,
      message: "request envelope replayed (cert_fp, nonce) tuple already seen",
    };
  }

  return {
    peerFp:   claims.peerFp,
    scope:    claims.scope,
    epoch:    claims.epoch,
    certFp,
    nonce:    headers.nonce,
    requestCanon: canonical,
    certDer:  headers.certDer,
    sig:      headers.sig,
    confinementDigest: claims.confinementDigest,
  };
}

// Used by isCertEpochCurrent's caller — re-exported for downstream
// middleware routes that want to compute the same check.
export { isCertEpochCurrent };

// ── 0.2.0 URL-canonicalization prototype (cloister-aecd26) ──────────────
//
// SKETCH — not wired into the live verifier path.
//
// This helper demonstrates the path-suffix canonicalization rules defined
// in interlace-spec/0.2.0-draft/URL-CANONICALIZATION.md §3.3 for the
// cross-implementation conformance suite. The PRODUCTION verifier above
// (`verifyAndUpsertLease`) still uses the 0.1.0 full-URL canonical bytes
// (`canonicalRequestBytes`); switching the live path waits for 0.2.0 spec
// ratification + a follow-up bead.
//
// The reference test vectors under
//   interlace-spec/0.2.0-draft/test-vectors/url-canonicalization/*.json
// pin canonical-bytes hex and SHA-256 values that
// `canonicalPathSuffix_0_2_0_prototype` MUST reproduce given the same
// inputs. RECEIPTS.md §2.1 `request_hash` inherits these bytes:
// `SHA-256(canonicalRequestBytesV2(...))`.
//
// DO NOT call this from production code. The receipts spec also pairs
// with this change and lands in the same 0.2.0 cutover (see
// cloister-ae713f).

/**
 * Strip the operator-declared prefix from `path` per
 * URL-CANONICALIZATION.md §3.3.3. Returns the post-strip path, or
 * `undefined` if the path is un-canonicalizable under the prefix
 * (verifier MUST reject as bad_request_sig).
 *
 * Edge cases:
 *   prefix == "" → no-op, return path as-is.
 *   path == prefix → return "/" (root-of-route).
 *   path starts with prefix + "/" → return path[prefix.length:].
 *   otherwise → undefined.
 */
function stripPrefix_0_2_0(path: string, prefix: string): string | undefined {
  if (prefix === "") return path;
  if (path === prefix) return "/";
  if (path.startsWith(prefix + "/")) return path.slice(prefix.length);
  return undefined;
}

/**
 * Normalize a path per URL-CANONICALIZATION.md §3.3.4. Apply rules in
 * the order given by the spec:
 *
 *   1. Empty → "/".
 *   2. Collapse consecutive "/" runs.
 *   3. Resolve "." and ".." segments per RFC 3986 §5.2.4.
 *   4. Strip a single trailing "/" unless path is exactly "/".
 *   5. Uppercase percent-encoded hex; decode RFC 3986 §2.3 unreserved.
 */
function normalizePath_0_2_0(input: string): string {
  // Rule 1.
  if (input === "") return "/";

  // Rule 2: collapse repeated slashes.
  let path = input.replace(/\/+/g, "/");

  // Rule 3: RFC 3986 §5.2.4 dot-segment removal. Implementation per
  // the RFC's pseudocode — operates on a stack of segments.
  const segments = path.split("/");
  const stack: string[] = [];
  for (const seg of segments) {
    if (seg === "" || seg === ".") {
      // Skip empty (preserves leading/trailing slash context) and ".".
      // We re-emit empty for path boundaries below.
      continue;
    }
    if (seg === "..") {
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  // Reassemble with leading slash if input started with "/", and trailing
  // slash if input ended with "/" (rule 4 will strip below).
  const startsWithSlash = path.startsWith("/");
  const endsWithSlash   = path.endsWith("/") && path !== "/";
  path = (startsWithSlash ? "/" : "") + stack.join("/") + (endsWithSlash ? "/" : "");
  if (path === "") path = "/";

  // Rule 4: trim single trailing slash on non-root paths.
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);

  // Rule 5: percent-encoding normalization.
  path = normalizePctEncoding_0_2_0(path);

  return path;
}

/**
 * Normalize percent-encoded triplets per URL-CANONICALIZATION.md
 * §3.3.4 rule 5 and §3.3.5 rule 4. Uppercase hex; decode unreserved.
 */
function normalizePctEncoding_0_2_0(s: string): string {
  return s.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => {
    const upper = hex.toUpperCase();
    const byte = Number.parseInt(upper, 16);
    // RFC 3986 §2.3 unreserved = ALPHA / DIGIT / "-" / "." / "_" / "~"
    const isUnreserved =
      (byte >= 0x41 && byte <= 0x5A) || // A-Z
      (byte >= 0x61 && byte <= 0x7A) || // a-z
      (byte >= 0x30 && byte <= 0x39) || // 0-9
      byte === 0x2D || byte === 0x2E || byte === 0x5F || byte === 0x7E;
    return isUnreserved ? String.fromCharCode(byte) : "%" + upper;
  });
}

/**
 * Normalize a query string per URL-CANONICALIZATION.md §3.3.5.
 * Returns the canonical query (no leading "?"); empty string if no
 * canonical query content.
 */
function normalizeQuery_0_2_0(query: string): string {
  if (query === "") return "";

  // Split on "&"; each pair split on the FIRST "=".
  type Pair = { key: string; value: string; origIndex: number };
  const pairs: Pair[] = query.split("&").map((pair, i) => {
    const eq = pair.indexOf("=");
    if (eq < 0) return { key: pair, value: "", origIndex: i };
    return { key: pair.slice(0, eq), value: pair.slice(eq + 1), origIndex: i };
  });

  // Apply percent-encoding normalization to keys and values.
  for (const p of pairs) {
    p.key   = normalizePctEncoding_0_2_0(p.key);
    p.value = normalizePctEncoding_0_2_0(p.value);
  }

  // Stable sort by bytewise-lex on key, preserving original order
  // within equal keys (§3.3.5 rule 4).
  pairs.sort((a, b) => {
    if (a.key < b.key) return -1;
    if (a.key > b.key) return 1;
    return a.origIndex - b.origIndex;
  });

  return pairs.map((p) => `${p.key}=${p.value}`).join("&");
}

/**
 * Compute the 0.2.0 canonical path-suffix for a request URL per
 * URL-CANONICALIZATION.md §3.3.
 *
 * Returns the path-suffix string on success, or `undefined` if the
 * request is un-canonicalizable under the declared prefix. The verifier
 * MUST reject un-canonicalizable requests as `bad_request_sig` BEFORE
 * attempting signature verification.
 *
 * @param rawUrl       The full request URL (P's outgoing URL or A's
 *                     observed `request.url`).
 * @param prefix       The operator-declared prefix from
 *                     `.well-known/interlace/index.json`. Empty string
 *                     means no prefix.
 *
 * SKETCH ONLY — not wired into the live verifier. See module-level
 * banner above.
 */
export function canonicalPathSuffix_0_2_0_prototype(
  rawUrl: string,
  prefix: string,
): string | undefined {
  let parsed: URL;
  try { parsed = new URL(rawUrl); }
  catch { /* lint-allow-silent: parse guard — undefined = malformed URL */ return undefined; }

  const stripped = stripPrefix_0_2_0(parsed.pathname, prefix);
  if (stripped === undefined) return undefined;

  const path  = normalizePath_0_2_0(stripped);
  const query = normalizeQuery_0_2_0(parsed.search.startsWith("?")
    ? parsed.search.slice(1)
    : parsed.search);

  return query === "" ? path : `${path}?${query}`;
}

/**
 * Compute the 0.2.0 canonical request bytes — same shape as
 * `canonicalRequestBytes` (the 0.1.0 path) but with `path-suffix`
 * substituted for the full URL field. See URL-CANONICALIZATION.md §3.2.
 *
 * Caller is responsible for computing `pathSuffix` from
 * `canonicalPathSuffix_0_2_0_prototype` and rejecting requests where
 * the function returns `undefined`.
 *
 * SKETCH ONLY — `verifyAndUpsertLease` does NOT call this yet.
 */
export function canonicalRequestBytesV2_prototype(
  method:      string,
  pathSuffix:  string,
  ts:          number,
  nonce:       Uint8Array,
  body:        string,
): Uint8Array {
  const nonceB64 = base64UrlEncode(nonce);
  const text = `${method}\n${pathSuffix}\n${ts}\n${nonceB64}\n${body}`;
  return new TextEncoder().encode(text);
}

// ── Gate + verify flow (ADR-0053 / cloister-220c9d) ──────────────────────

/**
 * A lease-gate verdict — the typed result of `gateAndVerify`. Routes map it to
 * their own response shape (JSON-RPC error, OCI DENIED, 401/503, or the
 * disclosure constant-time 404), but never re-implement the flow producing it.
 */
export type GateVerdict =
  | { kind: "off" }                        // gate off — pass-through routes proceed with no lease
  | { kind: "pass"; lease: VerifiedLease } // enforced + verified
  | { kind: "reject"; code: LeaseErrorCode; message: string };

/**
 * The single gate → verify flow for every lease-gated route (ADR-0053). Owns
 * the security-critical ordering so no route re-implements it:
 *   1. resolve the gate (leaseEnforced);
 *   2. when enforcing, resolve the CA bundle — failing CLOSED on
 *      CaUnavailableError (missing anchor / notme unreachable);
 *   3. run verifyAndUpsertLease;
 *   4. return a typed verdict.
 *
 * `denyWhenOff` (default false) turns an off gate into a reject rather than a
 * pass — for routes (e.g. the credential vault) that must deny even under the
 * dev opt-out. Pass-through routes (mcp, oci, disclosure) leave it false and
 * proceed on `{ kind: "off" }`.
 *
 * Every reject is recorded here, once (ADR-0085): this is the one door every
 * lease-gated route uses, so no refusal goes unrecorded and none is recorded
 * twice. The verdict, and so the caller's constant-shape response, is
 * unchanged.
 */
export async function gateAndVerify(
  env:   Env,
  nowMs: number,
  verify: {
    req:             Request;
    body:            Uint8Array;
    method:          string;
    params:          unknown;
    requestedScope?: string;
  },
  opts: { denyWhenOff?: boolean } = {},
): Promise<GateVerdict> {
  const refuse = (code: LeaseErrorCode, message: string, caught?: { readonly err: unknown }): GateVerdict => {
    recordRefusal(verify, code, message, caught);
    return { kind: "reject", code, message };
  };

  if (!leaseEnforced(env)) {
    return opts.denyWhenOff ? refuse(ERR_UNAUTHENTICATED, "authentication required") : { kind: "off" };
  }

  let bundle: CABundle;
  try {
    bundle = await resolveCABundle(env, nowMs);
  } catch (err) {
    if (err instanceof CaUnavailableError) return refuse(ERR_CA_UNAVAILABLE, "CA bundle unavailable", { err });
    throw err;
  }

  const verdict = await verifyAndUpsertLease({ ...verify, env, bundle, nowMs });
  if ("code" in verdict) return refuse(verdict.code, verdict.message);
  return { kind: "pass", lease: verdict };
}

/**
 * One structured event per lease refusal (ADR-0085), for the operator: the
 * route, the method, the scope asked for, the JSON-RPC code, and the reason
 * the verifier gave. The reasons name what was checked (the header's shape,
 * clock skew, the certificate's epoch, validity window and scope, the request
 * signature, a replay); none carries the certificate, signature, nonce,
 * timestamp header or body, and none is a credential. A refusal for want of a
 * CA bundle also carries what made it unavailable, the `CaUnavailableError`,
 * as `err` (ADR-0085, amended 2026-12-21): it names the anchor's binding, or
 * why notme's bundle was refused, with what a fetch threw as its cause.
 */
function recordRefusal(
  verify: { req: Request; method: string; params: unknown; requestedScope?: string },
  code: LeaseErrorCode,
  reason: string,
  caught?: { readonly err: unknown },
): void {
  logEvent("warn", {
    target:  "lease_gate",
    op:      "verify",
    outcome: "refused",
    code,
    reason,
    route:   new URL(verify.req.url).pathname,
    method:  verify.method,
    scope:   verify.requestedScope ?? deriveRequestScope(verify.method, verify.params),
    ...caught,
  });
}
