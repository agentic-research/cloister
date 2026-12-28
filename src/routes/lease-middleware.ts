// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Lease middleware (cloister-bd7770).
//
// Every lease-gated route asks `gateAndVerify` of a request. While the gate
// enforces, it takes these steps, in this order:
//
//   1. Header parsing      — Authorization: Signet <cert>, X-Signet-Sig,
//                            X-Signet-Ts, X-Signet-Nonce.
//   2. Cert chain verify   — the cert is, byte for byte, one the cluster
//                            master signed (active key, falling back to
//                            prev key during a rotation window per the CA
//                            bundle), and wasm32 leyline-sign reads its
//                            claims.
//   3. Claims required     — Interlace certs MUST carry epoch + peer_fp +
//                            scope, and the scope MUST be one the scope
//                            grammar reads (`readScope`, lease-scope.ts);
//                            a cert that fails either is refused.
//   4. Epoch check         — `cert.epoch` ∈ {bundle.epoch, bundle.epoch-1
//                            during rotation}; older = revoked.
//   5. Validity window     — server clock ∈ [not_before, not_after], and
//                            the cert's lifetime, not_after − not_before,
//                            no longer than the gateway's declared maximum
//                            (`LeasePolicy`).
//   6. The body            — read, up to the route's bound. No byte a
//                            request sends after its head is held before the
//                            steps above admit its certificate (ADR-0053,
//                            amended 2026-12-28).
//   7. Request signature   — Ed25519(claims.ephemeral_pubkey, sig,
//                            canonical-bytes(method,url,ts,nonce,body)).
//   8. Need                — what the route says the request needs, of its
//                            path or of the body the caller signed: a valid
//                            lease alone, or a scope the cert's scope covers
//                            (`meets`; interlace-spec 0.2.0-draft SCOPES.md).
//   9. Replay + chain      — TrustStore.verifyLeaseAndAdvanceChain
//                            (cloister-ee51b8): single RPC, atomic
//                            seen_nonces INSERT-OR-FAIL, by the key that
//                            signed the request and its nonce, + lease
//                            counter UPSERT inside one transactionSync.
//                            Replaces the legacy two-RPC pair (e1d54e +
//                            c5c846).
//
// Per ADR-0007: NO INTERLACE_DEV_BYPASS escape hatch. Always-on auth.

import type { Env } from "../types.ts";
import { errResponse, type JsonRpcId } from "../types.ts";
import { bundleKey, previousKeyId } from "../storage/bundle-canonical.ts";
import { CaUnavailableError, isCertEpochCurrent, type CABundle } from "../storage/ca-bundle-cache.ts";
import { resolveCABundle } from "../storage/ca-bundle-source.ts";
import { leaseEnforced } from "./lease-gate.ts";
import { logEvent } from "../obs/log.ts";
import { verifyCertChain, type CertClaims } from "../wire/signet-verify.ts";
import { base64Decode, base64UrlEncode, canonicalBase64UrlBytes } from "../wire/base64.ts";
import { boundedBody, readPast, type BoundedBody } from "../wire/bounded-body.ts";
import { MAX_CLOCK_SKEW_MS, canonicalRequestBytes, leaseNonce, leaseTs } from "../wire/lease-envelope.ts";
import { hexEncode } from "../wire/hex.ts";
import { caBundleLedger, trustStoreStub } from "../trust-store.ts";
import { meets, needText, readScope, type LeaseNeed, type Scope } from "./lease-scope.ts";
import { UNNAMED_PAGE, unnamedPage, type UnnamedPage } from "./web-page.ts";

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
  /** The nonce's raw bytes, read by `leaseNonce`: at least `MIN_NONCE_BYTES`. */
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

  const nonce = leaseNonce(req.headers.get("X-Signet-Nonce")!);
  if (nonce === null) return { kind: "malformed_nonce" };

  const tsText = req.headers.get("X-Signet-Ts")!;
  const ts = leaseTs(tsText);
  if (ts === null) return { kind: "malformed_ts" };

  const sig = canonicalBase64UrlBytes(req.headers.get("X-Signet-Sig")!);
  if (sig === null || sig.length !== SIGNATURE_BYTES) return { kind: "malformed_sig" };

  const authorization = req.headers.get("Authorization")!;
  const certDer = authorization.startsWith(SIGNET_SCHEME)
    ? canonicalBase64UrlBytes(authorization.slice(SIGNET_SCHEME.length))
    : null;
  if (certDer === null || certDer.length === 0) return { kind: "malformed_cert" };

  return { certDer, sig, tsText, ts, nonce };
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
  // 403 for a scope, 503 where the gateway cannot check, 401 for the rest.
  const httpStatus =
    code === ERR_SCOPE_DENIED                                  ? 403 :
    code === ERR_CA_UNAVAILABLE || code === ERR_EPOCH_MISMATCH ? 503 :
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

/**
 * What the lease check applies of the gateway's declared policy
 * (`[gateway.policy]`, the policy `/.well-known/interlace/index.json`
 * publishes). The declaration's checks refuse the rest of a policy the
 * gateway cannot apply (`checkGateway`, src/manifest/check.ts), so this is
 * all a request is checked against.
 */
export interface LeasePolicy {
  /**
   * The longest a certificate the gateway accepts may be valid for, in
   * seconds: one whose notAfter − notBefore exceeds it is refused, whatever
   * the time. notme and signet hold a task certificate to its criteria's
   * limit by the same span.
   */
  readonly maxCertLifetimeSeconds: number;
}

export interface VerifiedLease {
  /** Peer fingerprint claimed by the cert. */
  peerFp: string;
  /** Cert's scope claim, as it is written: a scope the grammar reads (`readScope`), in its one spelling. */
  scope:  string;
  /** Cert's epoch (matches CA bundle). */
  epoch:  number;
  /**
   * The cert's notAfter, in Unix seconds: the last second the lease check
   * accepts it (step 5). What is issued on the lease's authority ends by it
   * (`/oauth/token`, src/routes/well-known-identity.ts).
   */
  notAfter: number;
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
 * key first; if the bundle names a previous key (`previousKeyId`) we may need
 * to retry the verify with it (rotation window). Caller does the retry.
 */
function bundleMasterPubkeys(bundle: CABundle): { active: Uint8Array; prev?: Uint8Array } {
  // notme writes the bundle's keys in base64 (RFC 4648 §4), as Go's
  // encoding/json writes bytes (notme:worker/src/revocation.ts).
  const active = base64Decode(bundleKey(bundle, bundle.keyId) ?? "");
  const prevKeyId = previousKeyId(bundle);
  const prev = prevKeyId === undefined ? undefined : bundleKey(bundle, prevKeyId);
  return prev === undefined ? { active } : { active, prev: base64Decode(prev) };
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

// ── A request at the gate ────────────────────────────────────────────────

/** What a request asks of the gateway, as its route says it. */
export interface Asked {
  /** What the refusal log names the request by: a JSON-RPC method, or the route's operation. */
  readonly method: string;
  /**
   * What the request needs of a lease (interlace-spec 0.2.0-draft SCOPES.md
   * §4): a valid lease alone, or a scope the cert's scope must cover. The gate
   * reads nothing of a message: what a route acts on is the route's to say.
   */
  readonly need: LeaseNeed;
}

/**
 * A request at the gate, and what its route says of it. The gate reads its
 * body, so a route never reads one no lease admits. Where the request's path
 * says what it asks, the route says that (`asks`). Where its body does, the
 * route reads that body's bytes (`read`), which it is given once the caller's
 * signature over them verifies, and it may answer a request it does not take.
 */
export type GatedRequest<A extends Asked = Asked> = {
  readonly req: Request;
  /** The most bytes of a body the route takes. */
  readonly maxBytes: number;
  /** What the gateway declares of the certificates it accepts. */
  readonly policy: LeasePolicy;
} & (
  | { readonly asks: A }
  | { readonly read: (body: Uint8Array) => A | Response }
);

/** What `gated` asks, where its path says it. */
function askedByPath<A extends Asked>(gated: GatedRequest<A>): A | undefined {
  return "asks" in gated ? gated.asks : undefined;
}

/** What `gated`, whose body is `body`, asks, or its route's answer to it. */
function askedOf<A extends Asked>(gated: GatedRequest<A>, body: Uint8Array): A | Response {
  return "asks" in gated ? gated.asks : gated.read(body);
}

/**
 * The body a lease signs, which its route acts on: the request's bytes as they
 * arrived (interlace-spec 0.1.0 §3.2), up to the route's bound. A GET or a
 * HEAD signs an empty one, so what either brings is not read.
 */
async function signedBody(gated: GatedRequest): Promise<BoundedBody> {
  const { method } = gated.req;
  if (method === "GET" || method === "HEAD") return { kind: "read", bytes: new Uint8Array(0) };
  return boundedBody(gated.req, gated.maxBytes);
}

/** What the check of a request's lease came to. */
export type LeaseVerdict<A extends Asked = Asked> =
  | { readonly kind: "pass"; readonly lease: VerifiedLease; readonly body: Uint8Array; readonly asked: A }
  | LeaseRefusal<A>
  /** The body holds more than the route takes. */
  | { readonly kind: "tooLarge" }
  /** The route answered what the body says. */
  | { readonly kind: "answered"; readonly response: Response };

/** A refused lease, and what its request asks, where the gate had read that. */
interface LeaseRefusal<A extends Asked> extends VerifyError {
  readonly kind: "reject";
  readonly asked: A | undefined;
}

/** A certificate the gate admits: the headers it came in, and what it says. */
interface AdmittedCertificate {
  readonly headers: ParsedAuthHeaders;
  readonly claims:  CertClaims & { readonly epoch: number; readonly peerFp: string; readonly scope: string };
  /** `claims.scope`, read by the scope grammar. */
  readonly scope:   Scope;
}

/**
 * Whether the gateway admits the certificate `req` brings (steps 1 to 5),
 * which its head alone says: nothing here reads the body. Always fails closed.
 *
 *   - `bundle` — current CA bundle (caller fetches via the cache module
 *     so the cache lifecycle is centralized; we're given the bundle
 *     ready-to-use). Master pubkey is `bundle.keys[bundle.keyId]`.
 *   - `nowMs` — server clock at verify time, for validity-window check.
 *   - `policy` — what the gateway declares of the certificates it accepts.
 */
async function admittedCertificate(args: {
  readonly req:    Request;
  readonly bundle: CABundle;
  readonly nowMs:  number;
  readonly policy: LeasePolicy;
}): Promise<AdmittedCertificate | VerifyError> {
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
  let chain = await verifyCertChain(headers.certDer, active);
  if (!chain.ok && prev !== undefined) {
    chain = await verifyCertChain(headers.certDer, prev);
  }
  if (!chain.ok) {
    return {
      code: ERR_UNAUTHENTICATED,
      message: `cert chain verify failed: ${chain.reason}`,
    };
  }
  const claims: CertClaims = chain.claims;

  // 3. Required Interlace claims. Phase 1 mandates all three; admin /
  // bootstrap certs that elide them are out of scope. A scope the grammar
  // does not read grants nothing, so the cert is refused as one that names
  // none (SCOPES.md §2).
  if (claims.epoch === undefined || claims.peerFp === undefined || claims.scope === undefined) {
    return {
      code: ERR_UNAUTHENTICATED,
      message: "cert missing required Interlace claims (epoch, peer_fp, scope)",
    };
  }
  const certScope = readScope(claims.scope);
  if (!certScope.ok) {
    return {
      code: ERR_UNAUTHENTICATED,
      message: `cert scope is not a scope: ${certScope.refusal}`,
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
  // Its lifetime: the span its window states, in whole seconds, held to the
  // maximum the gateway declares, as notme and signet hold a task
  // certificate to its criteria's limit.
  const lifetime = claims.notAfter - claims.notBefore;
  if (lifetime > args.policy.maxCertLifetimeSeconds) {
    return {
      code: ERR_UNAUTHENTICATED,
      message: `cert lifetime ${lifetime}s exceeds the gateway's maximum (${args.policy.maxCertLifetimeSeconds}s)`,
    };
  }

  return {
    headers,
    claims: { ...claims, epoch: claims.epoch, peerFp: claims.peerFp, scope: claims.scope },
    scope: certScope.scope,
  };
}

/**
 * Run the full lease verification pipeline on a request, against `bundle`.
 * Always fails closed.
 *
 * The order is what a caller can make the gateway do. The head's checks come
 * first, so a body is held for a caller with a certificate the cluster's
 * master signed; the signature comes next, so a route reads no message its
 * sender did not sign; and the ledger is last, so a request the route does
 * not take, or one its scope does not cover, spends no nonce and moves no
 * counter.
 */
export async function verifyAndUpsertLease<A extends Asked>(
  args: GatedRequest<A> & { readonly env: Env; readonly bundle: CABundle; readonly nowMs: number },
): Promise<LeaseVerdict<A>> {
  const byPath = askedByPath(args);

  // 1 to 5. The certificate.
  const certificate = await admittedCertificate(args);
  if ("code" in certificate) return { kind: "reject", ...certificate, asked: byPath };
  const { headers, claims } = certificate;

  // 6. The body, once.
  const read = await signedBody(args);
  if (read.kind === "tooLarge") return read;
  const body = read.bytes;

  // 7. Request signature. Caller signed the canonical bytes with the
  // cert's ephemeral private key; verify against the SPKI we just
  // extracted from the cert.
  const canonical = canonicalRequestBytes(
    args.req.method,
    args.req.url,
    headers.tsText,
    headers.nonce,
    body,
  );
  const sigCheck = await verifyRequestSignature(claims.ephemeralPubkey, headers.sig, canonical);
  if (!sigCheck.ok) {
    return {
      kind: "reject",
      code: ERR_BAD_REQUEST_SIG,
      message: sigCheck.reason ? `request signature invalid: ${sigCheck.reason}` : "request signature invalid",
      asked: byPath,
    };
  }

  // 8. Need. The cert says what its holder may do; the route says what the
  // request needs: a valid lease alone, or a scope the cert's must cover
  // (SCOPES.md §3, §4).
  const asked = askedOf(args, body);
  if (asked instanceof Response) return { kind: "answered", response: asked };
  if (!meets(certificate.scope, asked.need)) {
    return {
      kind: "reject",
      code: ERR_SCOPE_DENIED,
      message: `cert scope '${claims.scope}' does not cover '${needText(asked.need)}'`,
      asked,
    };
  }

  // 9. Replay defense + lease counter, in ONE cross-DO RPC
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
  // Semantics preserved: a duplicate short-circuits to ERR_REPLAY BEFORE
  // the counter advances (the chain never records replay attempts as
  // legitimate calls). A request is known by the key it verified under in
  // step 7 and its nonce, whatever certificate it comes with (ADR-0007,
  // amended 2026-12-26). Per cloister-c5c846 / threat-model §6.2.3 +
  // §6.2.8.
  const certFp = await certFingerprint(headers.certDer);
  const nonceB64 = base64UrlEncode(headers.nonce);
  const trustStore = trustStoreStub(args.env);

  // The chain folds the X-Signet-Ts the caller signed, so the peer can
  // reconstruct it; the row's updated_at and the ledger take the gateway's
  // clock (ADR-0007, amendment 2026-12-22).
  const result = await trustStore.verifyLeaseAndAdvanceChain({
    peerFp:          claims.peerFp,
    certFp,
    ephemeralPubkey: base64UrlEncode(claims.ephemeralPubkey),
    nonce:           nonceB64,
    signedTs:        headers.ts,
    nowMs:           args.nowMs,
  });
  if (result.replayed) {
    return {
      kind: "reject",
      code: ERR_REPLAY,
      message: "request envelope replayed: its key has signed a request with this nonce before",
      asked,
    };
  }

  const lease: VerifiedLease = {
    peerFp:   claims.peerFp,
    scope:    claims.scope,
    epoch:    claims.epoch,
    notAfter: claims.notAfter,
    certFp,
    nonce:    headers.nonce,
    requestCanon: canonical,
    certDer:  headers.certDer,
    sig:      headers.sig,
    confinementDigest: claims.confinementDigest,
  };
  return { kind: "pass", lease, body, asked };
}

// ── Gate + verify flow (ADR-0053 / cloister-220c9d) ──────────────────────

/**
 * A lease-gate verdict — the typed result of `gateAndVerify`. Routes map it to
 * their own response shape (JSON-RPC error, OCI DENIED, 401/503, or the
 * disclosure constant-time 404), but never re-implement the flow producing it.
 * A route serves a request on `off` and `pass` alone, which carry the body the
 * gate read of it and what it asks.
 */
export type GateVerdict<A extends Asked = Asked> =
  | { readonly kind: "off"; readonly body: Uint8Array; readonly asked: A } // gate off — pass-through routes proceed with no lease
  | LeaseVerdict<A>;                                                       // enforced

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
 * proceed on `{ kind: "off" }`, which an off gate gives a program, and a web
 * page the operator names (`unnamedPage`; ADR-0053, amended 2026-12-26). Any
 * other page's request is one with no lease, refused as it is when the gate
 * enforces.
 *
 * Every reject is recorded here, once (ADR-0085): this is the one door every
 * lease-gated route uses, so no refusal goes unrecorded and none is recorded
 * twice. The verdict, and so the caller's constant-shape response, is
 * unchanged.
 *
 * What a request refused before its body was read still sends is read past,
 * and none of it held, so that its sender reads the refusal (`readPast`).
 */
export async function gateAndVerify<A extends Asked>(
  env:   Env,
  nowMs: number,
  gated: GatedRequest<A>,
  opts: { denyWhenOff?: boolean } = {},
): Promise<GateVerdict<A>> {
  const reject = async (refusal: LeaseRefusal<A>, more?: RefusalDetail): Promise<LeaseRefusal<A>> => {
    recordRefusal(gated.req, refusal, more);
    await readPast(gated.req);
    return refusal;
  };
  const refuse = (code: LeaseErrorCode, message: string, more?: RefusalDetail) =>
    reject({ kind: "reject", code, message, asked: askedByPath(gated) }, more);

  if (!leaseEnforced(env)) {
    if (opts.denyWhenOff) return refuse(ERR_UNAUTHENTICATED, "authentication required");
    const page = unnamedPage(gated.req, env);
    if (page !== undefined) return refuse(ERR_UNAUTHENTICATED, UNNAMED_PAGE, page);
    const read = await signedBody(gated);
    if (read.kind === "tooLarge") {
      await readPast(gated.req);
      return read;
    }
    const asked = askedOf(gated, read.bytes);
    return asked instanceof Response ? { kind: "answered", response: asked } : { kind: "off", body: read.bytes, asked };
  }

  let bundle: CABundle;
  try {
    bundle = await resolveCABundle(env, nowMs, caBundleLedger(env));
  } catch (err) {
    if (err instanceof CaUnavailableError) return refuse(ERR_CA_UNAVAILABLE, "CA bundle unavailable", { err });
    throw err;
  }

  const verdict = await verifyAndUpsertLease({ ...gated, env, bundle, nowMs });
  if (verdict.kind === "reject") return reject(verdict);
  if (verdict.kind === "tooLarge") await readPast(gated.req);
  return verdict;
}

/** What a refusal's record says beside its reason: the error caught, or the web page that asked. */
type RefusalDetail = { readonly err: unknown } | UnnamedPage;

/**
 * One structured event per lease refusal (ADR-0085), for the operator: the
 * route, the method, the scope the request needs (null when it needs a valid
 * lease alone, SCOPES.md §4), the JSON-RPC code, and the reason
 * the verifier gave. The method and the scope are left out where the request's
 * body says them and the gate refused it before its signature over that body
 * verified. The reasons name what was checked (the header's shape,
 * clock skew, the certificate's epoch, validity window and scope, the request
 * signature, a replay); none carries the certificate, signature, nonce,
 * timestamp header or body, and none is a credential. A refusal for want of a
 * CA bundle also carries what made it unavailable, the `CaUnavailableError`,
 * as `err` (ADR-0085, amended 2026-12-21): it names the anchor's binding, or
 * why notme's bundle was refused, with what a fetch threw as its cause. One
 * for a web page carries the page's origin.
 */
function recordRefusal(req: Request, refusal: LeaseRefusal<Asked>, more?: RefusalDetail): void {
  const { code, message, asked } = refusal;
  logEvent("warn", {
    target:  "lease_gate",
    op:      "verify",
    outcome: "refused",
    code,
    reason:  message,
    route:   new URL(req.url).pathname,
    ...(asked === undefined ? {} : { method: asked.method, scope: needText(asked.need) }),
    ...more,
  });
}
