// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Interlace 0.2.0 signed receipts (RECEIPTS.md §2.1).
//
// Receipts close the §13.2 non-repudiation gap by binding A's 2xx
// response bytes to A's master Ed25519 signing key. A receipt commits to
// one request and the whole of its answer, and is emitted in the
// `Interlace-Receipt` HTTP response header on every authenticated 2xx
// (§2.1, §2.6). The edge answers each request with one body, so this is
// every receipt it writes: RECEIPTS.md §2.4's stream chain is for an actor
// that streams, and the edge writes no stream (ADR-0015, amended
// 2026-12-23).
//
// This module owns the canonical-byte construction + signing + verifying
// primitives. Receipt-emit wiring lives in `src/routes/receipt-emitter.ts`,
// and the checks a verifier runs on a receipt (§2.2) in
// `src/wire/receipt-verify.ts`.
//
// ## Key surface
//
// Signing requires Cloister's MASTER private key. Two paths:
//
//   1. `RECEIPT_SIGNING_KEY` env binding — base64-standard 64-byte
//      Ed25519 keypair (seed || pub). When set, Cloister signs locally
//      via Web Crypto. Interim only — it binds a master PRIVATE key
//      into cloister's env, which ADR-0010 rules out (vault slices are
//      the binding substrate) and which makes a second copy of a trust
//      root whose whole property is that it never leaves notme.
//
//   2. Notme RPC delegation — the target shape, and the one the emitter
//      prefers when it answers: notme's `ReceiptSigner` entrypoint,
//      through `NOTME_RECEIPTS` (`src/wire/receipt-delegated-signer.ts`,
//      which says how it is called; cloister-35ccf7). NOT a fetch to
//      `/internal/sign-receipt`: notme declined to build that, because
//      a `/internal/` path prefix is publicly routable and a prefix is
//      not an access control. It is a second binding to notme, since
//      `NOTME` carries the `/identity/*` proxy to notme's default handler,
//      and it is bound on the wrangler path alone, as `lint:binding-parity`
//      declares: raw workerd (`task serve:local`) falls back to path 1.
//
// Verification (always cloister-local) uses the master pubkey from the
// CA bundle's epoch index. See §2.2 of RECEIPTS.md.

import { canonicalCbor, decodeCanonicalCbor, type ReceiptCborMap, type ReceiptCborValue } from "./receipts-cbor.ts";
import { base64UrlDecode, base64UrlEncode } from "./base64.ts";

// ── Spec constants ────────────────────────────────────────────────────────

/**
 * HTTP response header carrying the receipt envelope. RFC 6648
 * non-`X-` form per RECEIPTS.md §3.2.
 */
export const INTERLACE_RECEIPT_HEADER = "Interlace-Receipt";

/**
 * Allowlist of response headers committed by the receipt's
 * `headers_hash` per RECEIPTS.md §2.1. Sorted bytewise-lex.
 *
 * Adding a header here is a SPEC change — extensions require a SEP
 * amendment, not a deploy-time edit. The list is intentionally
 * defined-by-the-spec to keep canonical receipt bytes stable across the
 * ecosystem.
 */
export const HEADER_ALLOWLIST: readonly string[] = Object.freeze([
  "access-control-allow-credentials",
  "access-control-allow-origin",
  "access-control-expose-headers",
  "cache-control",
  "content-encoding",
  "content-language",
  "content-length",
  "content-type",
  "docker-content-digest",
  "docker-distribution-api-version",
  "etag",
  "last-modified",
  "link",
  "location",
  "mcp-protocol-version",
  "mcp-session-id",
  "retry-after",
  "www-authenticate",
]);

/**
 * Tolerance window for `timestamp_ms` clock-skew per §2.2.1 step 12.
 * Matches the 0.1.0 lease-envelope MAX_CLOCK_SKEW_MS (60s) extended to
 * RECEIPTS.md's stated ±300s (the receipt construction lives later in
 * the response pipeline, so a wider tolerance covers asymmetric
 * forward latency).
 */
export const RECEIPT_CLOCK_SKEW_MS = 300_000;

/**
 * Maximum age of a commitment cloister BUILDS, as opposed to one it accepts.
 *
 * Deliberately tighter than `RECEIPT_CLOCK_SKEW_MS`, and the asymmetry is the
 * point. That constant is the VERIFY tolerance — the spec's ±300s, applied to
 * receipts cloister receives — and narrowing it would start rejecting valid
 * receipts from conformant peers.
 *
 * This one governs emission. When cloister delegates signing to notme, both
 * sides enforce ±300s independently, so a commitment stamped at the very edge
 * of cloister's window can be outside notme's by the time the RPC lands. The
 * result is a remote TIMESTAMP_OUT_OF_RANGE — a non-retryable rejection caused
 * by round-trip latency rather than by anything wrong with the receipt.
 *
 * 240s leaves ~60s of headroom for that trip. Raised by notme during the
 * ADR-014 integration review (cloister-35ccf7); an equal window on both sides
 * looks symmetric and is the one arrangement guaranteed to fail at the edge.
 */
export const RECEIPT_EMIT_MAX_AGE_MS = 240_000;

// ── Schema types ──────────────────────────────────────────────────────────

/**
 * Per-request receipt commitment fields (RECEIPTS.md §2.1).
 */
export interface ReceiptCommitment {
  /** Request nonce from P's lease envelope; ≥16 bytes. */
  nonce:        Uint8Array;
  /** SHA-256(request_canon) per URL-CANONICALIZATION.md §3.2. */
  requestHash:  Uint8Array;
  /** HTTP status code, 200..299. */
  status:       number;
  /** SHA-256(response_body_bytes); SHA-256("") if empty. */
  bodyHash:     Uint8Array;
  /** SHA-256(canonical_cbor(allowlisted headers map)). */
  headersHash:  Uint8Array;
  /** Unix milliseconds at admission. */
  timestampMs:  number;
  /** SHA-256(A.master_pubkey). */
  actorFp:      Uint8Array;
  /**
   * SHA-256 of the canonical origin set for this response's content
   * (ADR-0065 phase 2b), or undefined when the response makes no provenance
   * claim.
   *
   * The DIGEST, not the set — §21.3: a receipt rides a response header, and
   * source URIs there would publish an agent's read history to anyone who sees
   * the response. The set is disclosed under scope from the attestation row.
   *
   * OPTIONAL on the wire. Omitted when absent, so a receipt with no origins
   * encodes byte-identically to a pre-ADR-0065 one and existing verifiers are
   * unaffected — which is also what stops absent reading as vouched.
   */
  originsHash?: Uint8Array;
  /** A's current key epoch. */
  epoch:        number;
}

/** Per-request receipt envelope. */
export interface ReceiptEnvelope {
  commitment: ReceiptCommitment;
  /** Ed25519(master_sk, canonical_cbor(commitment)). */
  signature:  Uint8Array;
}

// ── canonical-bytes mapping ───────────────────────────────────────────────

/**
 * Build the canonical-CBOR map for a `ReceiptCommitment` per §2.1.
 * Map keys are the exact text labels named in the spec.
 */
export function commitmentCborMap(c: ReceiptCommitment): ReceiptCborMap {
  return {
    actor_fp:     c.actorFp,
    body_hash:    c.bodyHash,
    epoch:        c.epoch,
    headers_hash: c.headersHash,
    nonce:        c.nonce,
    request_hash: c.requestHash,
    status:       c.status,
    timestamp_ms: c.timestampMs,
    // Conditional, and safe to place here because `canonicalCbor` sorts keys
    // bytewise-lex itself (RFC 8949 §4.2) rather than trusting literal order.
    // Omitting rather than emitting null keeps the no-origins encoding
    // byte-identical to the pre-ADR-0065 receipt.
    ...(c.originsHash ? { origins_hash: c.originsHash } : {}),
  };
}

/** Canonical CBOR bytes for a per-request commitment. */
export function encodeCommitment(c: ReceiptCommitment): Uint8Array {
  return canonicalCbor(commitmentCborMap(c));
}

// ── Receipt envelope encoding (transport bytes) ───────────────────────────

/**
 * Encode a per-request receipt envelope for header emission.
 * Per §2.1: `canonical_cbor({"commitment": commitment_cbor, "signature": sig})`.
 *
 * Important: the OUTER envelope's "commitment" field stores the CBOR
 * MAP value (decodable as canonical structure), not the encoded-byte
 * blob.
 */
export function encodeReceiptEnvelope(env: ReceiptEnvelope): Uint8Array {
  return canonicalCbor({
    commitment: commitmentCborMap(env.commitment),
    signature:  env.signature,
  });
}

// ── Decoding ──────────────────────────────────────────────────────────────

/**
 * Decode a base64url-encoded `Interlace-Receipt` header value into the
 * typed envelope. Strict — rejects non-canonical CBOR + structural
 * mismatches per §2.2.1 step 2.
 *
 * Returns `{ ok: false, reason }` on any structural failure. Successful
 * decode does NOT verify the signature; caller does that against the
 * resolved master pubkey.
 */
export function decodeReceiptHeader(headerValue: string): DecodeResult<ReceiptEnvelope> {
  let bytes: Uint8Array;
  try {
    bytes = base64UrlDecode(headerValue);
  } catch (err) {
    return { ok: false, reason: `base64url decode failed: ${(err as Error).message}` };
  }
  return decodeReceiptBytes(bytes);
}

/**
 * Decode a per-request receipt from canonical-CBOR bytes (lower-level
 * sibling of `decodeReceiptHeader` for callers that already have raw
 * bytes — e.g. archival store reads).
 */
export function decodeReceiptBytes(bytes: Uint8Array): DecodeResult<ReceiptEnvelope> {
  let outer: ReceiptCborValue;
  try {
    outer = decodeCanonicalCbor(bytes);
  } catch (err) {
    return { ok: false, reason: `canonical CBOR decode failed: ${(err as Error).message}` };
  }
  if (!isPlainMap(outer)) return { ok: false, reason: "receipt envelope is not a map" };

  const keys = Object.keys(outer).sort();
  if (keys.length !== 2 || keys[0] !== "commitment" || keys[1] !== "signature") {
    return { ok: false, reason: `receipt envelope has unexpected keys: ${JSON.stringify(keys)}` };
  }

  const commitment = outer["commitment"];
  const signature  = outer["signature"];
  if (!isPlainMap(commitment)) return { ok: false, reason: "commitment is not a map" };
  if (!(signature instanceof Uint8Array)) return { ok: false, reason: "signature is not bytes" };
  if (signature.length !== 64)            return { ok: false, reason: `signature wrong length (${signature.length})` };

  const c = parseCommitmentMap(commitment);
  if (!c.ok) return c;
  return { ok: true, value: { commitment: c.value, signature } };
}

// ── Map → typed-struct parsers ────────────────────────────────────────────

type DecodeResult<T> = { ok: true; value: T } | { ok: false; reason: string };

function parseCommitmentMap(m: ReceiptCborMap): DecodeResult<ReceiptCommitment> {
  const required = ["actor_fp", "body_hash", "epoch", "headers_hash", "nonce", "request_hash", "status", "timestamp_ms"];
  for (const r of required) {
    if (!(r in m)) return { ok: false, reason: `commitment missing required key '${r}'` };
  }
  // Known-but-optional. The strict unexpected-key check is deliberate — an
  // unrecognised clause in a signed commitment must not be silently ignored —
  // so a new field has to be admitted here explicitly rather than by loosening
  // the check. `origins_hash` is ADR-0065 phase 2b; absent means the response
  // makes no provenance claim, which is what every pre-0065 receipt is.
  const optional = ["origins_hash"];
  const extraKeys = Object.keys(m).filter((k) => !required.includes(k) && !optional.includes(k));
  if (extraKeys.length > 0) {
    return { ok: false, reason: `commitment has unexpected keys: ${JSON.stringify(extraKeys)}` };
  }
  const originsHash = m["origins_hash"];
  if (originsHash !== undefined
      && (!(originsHash instanceof Uint8Array) || originsHash.length !== 32)) {
    return { ok: false, reason: "origins_hash" };
  }
  if (!(m["actor_fp"]     instanceof Uint8Array) || m["actor_fp"].length !== 32)     return { ok: false, reason: "actor_fp" };
  if (!(m["body_hash"]    instanceof Uint8Array) || m["body_hash"].length !== 32)    return { ok: false, reason: "body_hash" };
  if (typeof m["epoch"]   !== "number")                                              return { ok: false, reason: "epoch" };
  if (!(m["headers_hash"] instanceof Uint8Array) || m["headers_hash"].length !== 32) return { ok: false, reason: "headers_hash" };
  if (!(m["nonce"]        instanceof Uint8Array) || m["nonce"].length < 16)          return { ok: false, reason: "nonce" };
  if (!(m["request_hash"] instanceof Uint8Array) || m["request_hash"].length !== 32) return { ok: false, reason: "request_hash" };
  if (typeof m["status"]  !== "number")                                              return { ok: false, reason: "status" };
  const ts = m["timestamp_ms"];
  if (typeof ts !== "number" && typeof ts !== "bigint")                              return { ok: false, reason: "timestamp_ms" };

  return {
    ok: true,
    value: {
      actorFp:     m["actor_fp"]     as Uint8Array,
      bodyHash:    m["body_hash"]    as Uint8Array,
      epoch:       m["epoch"]        as number,
      headersHash: m["headers_hash"] as Uint8Array,
      nonce:       m["nonce"]        as Uint8Array,
      requestHash: m["request_hash"] as Uint8Array,
      status:      m["status"]       as number,
      timestampMs: typeof ts === "bigint" ? Number(ts) : ts,
      // Spread rather than `originsHash: … as Uint8Array | undefined`, so an
      // absent field stays ABSENT on the struct instead of becoming an explicit
      // `undefined`. Re-encoding a decoded commitment must reproduce the same
      // bytes, and `{originsHash: undefined}` would still be omitted by
      // `commitmentCborMap`'s truthiness check — but the struct would no longer
      // deep-equal one built without the key, which round-trip tests compare.
      ...(originsHash !== undefined ? { originsHash: originsHash as Uint8Array } : {}),
    },
  };
}

function isPlainMap(v: unknown): v is ReceiptCborMap {
  return typeof v === "object" && v !== null && !(v instanceof Uint8Array) && !Array.isArray(v);
}

// ── Signing primitives ────────────────────────────────────────────────────

/**
 * Ed25519 keypair holder for receipt signing. The keypair is the 64-byte
 * concatenation: seed (32 bytes) || pubkey (32 bytes). Web Crypto's
 * pkcs8 form is different; we wrap it for ergonomics here.
 *
 * `pubkey` is the 32-byte raw Ed25519 public key. Test fixtures and
 * `RECEIPT_SIGNING_KEY` env binding parse to this shape.
 */
export interface ReceiptSigner {
  /**
   * Sign canonical commitment bytes with the master Ed25519 private key.
   * Returns the 64-byte signature.
   */
  sign(canonical: Uint8Array): Promise<Uint8Array>;
  /** The 32-byte raw Ed25519 public key paired with this signer. */
  pubkey: Uint8Array;
}

/**
 * Build a `ReceiptSigner` from a 64-byte keypair: a raw 32-byte Ed25519 seed,
 * the same source format notme stores and Signet uses for ephemeral key
 * material, and then that seed's 32-byte public key. Throws when the keypair
 * is another length, or when its second half is not its seed's public key: a
 * signer would then commit receipts to the fingerprint of a key that did not
 * sign them, and no verifier would accept one.
 *
 * Web Crypto reads the seed as a PKCS#8 key and writes that key's public key
 * as the `x` of its JWK (RFC 8037 §2), which the second half is compared
 * with. The key that signs is imported again, not extractable.
 *
 * Use case: tests + local dev where the master keypair is provided as a
 * 64-byte (seed||pub) blob in the `RECEIPT_SIGNING_KEY` env binding.
 */
export async function makeReceiptSignerFromKeypair(keypair64: Uint8Array): Promise<ReceiptSigner> {
  if (keypair64.length !== 64) {
    throw new Error(`receipt signing keypair must be 64 bytes (seed||pub); got ${keypair64.length}`);
  }
  const seed = keypair64.slice(0, 32);
  const pubkey = keypair64.slice(32, 64);

  // Wrap the raw 32-byte seed in a minimal PKCS#8 OneAsymmetricKey
  // structure so Web Crypto's importKey accepts it.
  // PKCS#8 PrivateKeyInfo for Ed25519:
  //   30 2e               SEQUENCE (46 bytes)
  //     02 01 00          INTEGER 0 (version)
  //     30 05             SEQUENCE (5 bytes)
  //       06 03 2b 65 70  OID 1.3.101.112 (Ed25519)
  //     04 22             OCTET STRING (34 bytes)
  //       04 20           OCTET STRING (32 bytes)
  //         <seed bytes>
  const pkcs8 = new Uint8Array([
    0x30, 0x2e,
    0x02, 0x01, 0x00,
    0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70,
    0x04, 0x22, 0x04, 0x20,
    ...seed,
  ]);

  const derivation = await crypto.subtle.importKey("pkcs8", pkcs8 as BufferSource, { name: "Ed25519" }, true, ["sign"]);
  const { x } = (await crypto.subtle.exportKey("jwk", derivation)) as JsonWebKey;
  if (x === undefined) throw new Error("Web Crypto wrote the seed's key with no public key (RFC 8037 §2 writes it as x)");
  const derived = base64UrlDecode(x);
  if (derived.length !== pubkey.length || derived.some((byte, i) => byte !== pubkey[i])) {
    throw new Error("receipt signing keypair's second half is not its seed's public key");
  }

  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8 as BufferSource,
    { name: "Ed25519" },
    false,
    ["sign"],
  );

  return {
    pubkey,
    async sign(canonical: Uint8Array): Promise<Uint8Array> {
      const sig = await crypto.subtle.sign("Ed25519", cryptoKey, canonical as BufferSource);
      return new Uint8Array(sig);
    },
  };
}

/**
 * Verify Ed25519(`pubkey`, `signature`, `canonical`).
 * Returns true iff the signature is valid. Errors collapse to false.
 */
export async function verifyEd25519(
  pubkey: Uint8Array,
  signature: Uint8Array,
  canonical: Uint8Array,
): Promise<boolean> {
  if (pubkey.length !== 32 || signature.length !== 64) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      pubkey as BufferSource,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify("Ed25519", key, signature as BufferSource, canonical as BufferSource);
  } catch {
    // lint-allow-silent: verify predicate — false = receipt signature does not verify
    return false;
  }
}

/** Compute SHA-256 over the bytes. */
export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return new Uint8Array(digest);
}

// ── headers_hash construction ─────────────────────────────────────────────

/**
 * Build the canonical CBOR bytes for the `headers_hash` input per §2.1.
 * Restricts to `HEADER_ALLOWLIST`; values are CBOR byte strings (major
 * type 2). Header names are lower-cased before lookup.
 *
 * Map keys are the lowercase header names; values are the byte content
 * of each header as encoded UTF-8 of the header value (HTTP RFC 9110
 * §5.5 says header values are byte sequences, but Headers.get() returns
 * the value as a JS string; we encode UTF-8 of that string as the
 * byte representation — sufficient for ASCII headers, and the spec
 * doesn't require non-UTF-8 header bytes today).
 */
export function buildHeadersCommittedBytes(headers: Headers): Uint8Array {
  const map: Record<string, Uint8Array> = {};
  const enc = new TextEncoder();
  for (const name of HEADER_ALLOWLIST) {
    const v = headers.get(name);
    if (v !== null) {
      map[name] = enc.encode(v);
    }
  }
  return canonicalCbor(map);
}

// ── High-level sign + assemble ────────────────────────────────────────────

/**
 * Sign a per-request commitment and assemble the base64url-encoded
 * `Interlace-Receipt` header value. Pure utility wrapping the canonical
 * encode + sign + envelope-encode + base64url steps.
 */
export async function signCommitmentToHeader(
  c: ReceiptCommitment,
  signer: ReceiptSigner,
): Promise<{ headerValue: string; envelopeBytes: Uint8Array; signature: Uint8Array }> {
  const canon = encodeCommitment(c);
  const signature = await signer.sign(canon);
  const envelopeBytes = encodeReceiptEnvelope({ commitment: c, signature });
  return {
    headerValue: base64UrlEncode(envelopeBytes),
    envelopeBytes,
    signature,
  };
}
