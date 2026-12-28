// SPDX-License-Identifier: AGPL-3.0-or-later
//
// signet-verify.ts — whether the authority signed a certificate, and what the
// certificate says. The lease middleware asks it of each certificate it is
// sent. Web Crypto checks the signature, and LLO's leyline-sign reads the
// certificate, in its wasm32 build.
//
// The name "signet" is historical — leyline-sign originated in the Go
// signet repo (agentic-research/signet, 2026-03-23) and was lifted
// through ley-line into cloister as `rs/crates/sign/`. On 2026-07-09
// the crate was consolidated back upstream into LLO
// (`rs/ll-open/sign/`) via LLO PR #160 / bead ley-line-open-7226e3;
// cloister's fork was deleted in cloister-8f4d3f (see ADR-0045
// Follow-up). This wrapper has no dependency on the Go signet; it
// calls LLO's `leyline-sign` wasm, a release asset that
// schema-bridge.lock.json pins by digest (`cloister dev wasm`).
//
// ## Architecture
//
// The wasm module is bundled into the Worker via the
// `[[rules]] type = "CompiledWasm"` rule in wrangler.toml. Instantiated
// synchronously via `new WebAssembly.Instance(module)` (workerd supports
// this for CompiledWasm imports). A call into the wasm never yields
// between its first allocation and its last free, the same principle as
// cas-hash.ts: `verifyCertChain` waits on Web Crypto before its call.
// Linear memory is shared across requests, so a leak would last as long as
// the isolate: `pathClaims`, the one function that calls the wasm, frees all
// it allocates, via try/finally.
//
// ## Threat model boundary
//
// Verification is offline (no network). The Worker must hold the master
// public key from somewhere before this layer runs — typically a pinned
// env binding or a fetched-and-cached CA bundle (per cloister-e195ea).
// This wrapper ONLY says whether the key signed the certificate and what the
// certificate claims; epoch checks, scope checks, and TTL checks are the
// caller's responsibility (the lease middleware in cloister-bd7770).
//
// ## Calling convention with wasm
//
// The wasm crate exposes a flat C-FFI: pointers are 32-bit indices into
// linear memory; outputs are written into a caller-allocated buffer; the
// return value is bytes-written or -1 on error. We allocate input and
// output buffers via lsign_alloc, copy bytes via Uint8Array views over
// the wasm memory, call the function, copy outputs back, free.

import wasmModule from "../../rs/target/llo-wasm/leyline_sign.wasm";
import { base64UrlDecode } from "./base64.ts";
import { certificateParts } from "./certificate.ts";
import { ed25519PublicKeyBytes } from "./public-key.ts";
import { verifyEd25519 } from "./receipts.ts";

// ── wasm exports — must match rs/ll-open/sign/src/ffi.rs (LLO) ────────

export interface SignetWasmExports {
  /** WebAssembly linear memory the wasm operates on. */
  memory: WebAssembly.Memory;

  /** Allocate `size` bytes in wasm linear memory; returns pointer (offset). */
  lsign_alloc: (size: number) => number;

  /** Free a buffer previously returned by lsign_alloc. Must pair every alloc. */
  lsign_free: (ptr: number, size: number) => void;

  // The module's CMS/PKCS#7 functions, `leyline_sign_data` and
  // `leyline_verify`, are DELIBERATELY NOT DECLARED (cloister-d51165).
  //
  // The wasm module exports them — LLO owns the CMS/PKCS#7 + Ed25519 primitive
  // (rs/ll-open/sign/src/cms.rs) — but cloister does not reach it from
  // TypeScript, for two reasons:
  //
  //   1. Nothing needs it. APAS's attestation envelope is an in-toto Statement
  //      v1 wrapped in DSSE, Ed25519-signed (signet
  //      docs/apas/agent-provenance-standard.md, Normative References + §2 L2).
  //      CMS appears there as the shared SIGNING IMPLEMENTATION consumers may
  //      consolidate onto, not as the envelope. Cloister already signs receipts
  //      with non-extractable Web Crypto Ed25519 (src/wire/receipts.ts), which
  //      is the primitive APAS asks for.
  //   2. Signing takes `private_key_ptr` — raw key bytes in wasm linear
  //      memory inside the isolate. Declaring it invites a caller, and the one
  //      caller it would attract is a signing path with a private key in the
  //      V8 heap. Web Crypto's non-extractable CryptoKey is strictly better.
  //
  // Each WAS declared once, and only tests called it, so cloister advertised
  // what it did not do. Leaving them out removes the invitation; the primitive
  // remains available to whoever legitimately needs it (notme mints, LLO
  // signs).
  //
  // If a CMS envelope is ever required here, prove the primitive from
  // TypeScript FIRST — sign real bytes and verify them — before anything
  // depends on it.

  /**
   * Verify a leaf through zero or more concatenated DER intermediates up to
   * the Ed25519 anchor, and require the path's certificate profile
   * (LLO v0.21, rs/ll-open/sign/src/ffi.rs). With `intermediates_len == 0`
   * the pointer is not read and the anchor's own signature over the leaf is
   * the path. On success it writes the parsed claims as compact JSON into
   * `claims_out_buf` and returns their byte length; -1 on any failure, a
   * buffer too small for them included.
   *
   * JSON shape (see rs/ll-open/sign/src/cert_chain.rs (LLO)::claims_to_json):
   *   {"epk":"<base64url>","nb":<i64>,"na":<i64>,"ep":<u32>,"pf":"...",
   *    "sc":"...","cd":"<base64url>"}
   * `ep`, `pf`, `sc`, `cd` are optional (omitted when cert lacks the matching
   * Interlace extension). `cd` is the confinementDigest (32-byte BLAKE3-256
   * of the §7-canonical ConfinementManifest) from OID 1.3.6.1.4.1.99999.1.7,
   * added in LLO v0.7.6 (ley-line-open-c79ea8).
   *
   * `expected_profile`: 0 either, 1 Interlace, 2 Signet; any other value fails.
   */
  leyline_verify_cert_path: (
    leaf_der_ptr: number, leaf_der_len: number,
    intermediates_ptr: number, intermediates_len: number,
    anchor_pubkey_ptr: number, anchor_pubkey_len: number,
    expected_profile: number,
    claims_out_buf: number, claims_out_len: number,
  ) => number;
}

/**
 * The certificate profile the lease anchor issues (LLO `CertProfile::FFI_INTERLACE`).
 *
 * Two profiles share the `1.3.6.1.4.1.99999.1.*` arc and give `.1.5` / `.1.6`
 * different meanings: Interlace reads them as peer fingerprint and scope, while
 * notme/signet use them for authMethod and a peer binding. Binding the lease
 * anchor to Interlace means a Signet-profile certificate under the same key
 * cannot be read as a lease, so its `.1.6` bytes never become a lease scope.
 */
const EXPECTED_PROFILE_INTERLACE = 1;

// ── Module instance — lazy, synchronous ──────────────────────────────

let _instance: WebAssembly.Instance | null = null;

function signetExports(): SignetWasmExports {
  _instance ??= new WebAssembly.Instance(wasmModule);
  return _instance.exports as unknown as SignetWasmExports;
}

// ── The call into the wasm ────────────────────────────────────────────

/**
 * Allocate `bytes.length` bytes in wasm memory and copy `bytes` in.
 * Returns the pointer (caller must free via `lsign_free(ptr, length)`).
 * Rust's allocator traps when it has no memory left, so a pointer returned
 * is one to that many bytes.
 */
function copyIn(wasm: SignetWasmExports, bytes: Uint8Array): number {
  const ptr = wasm.lsign_alloc(bytes.length);
  // Important: take the view AFTER alloc, since growth could move the
  // backing ArrayBuffer. (For small allocations within Worker memory
  // this is rare, but the pattern is the safe default.)
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

/**
 * The bytes the claims JSON is given. A certificate whose claims need more is
 * refused. A scope may be as long as the other claims leave room for: about
 * 790 bytes beside a peer's whole fingerprint and a confinement digest.
 */
const CLAIMS_OUT_LEN = 1024;

/**
 * The claims of the certificate `leaf`, as the wasm writes them in JSON, or
 * undefined when it refuses the certificate: for its signature, which is to
 * be the key `anchor`'s own, its DER, an extension, its profile, which is to
 * be `profile` (`expected_profile`), or claims longer than there is room for.
 * It doesn't say which. `wasm` is the exports of the instance that is asked.
 */
export function pathClaims(wasm: SignetWasmExports, leaf: Uint8Array, anchor: Uint8Array, profile: number): string | undefined {
  const leafPtr = copyIn(wasm, leaf);
  const anchorPtr = copyIn(wasm, anchor);
  const claimsPtr = wasm.lsign_alloc(CLAIMS_OUT_LEN);
  try {
    // No intermediates: pointer 0, length 0.
    const length = wasm.leyline_verify_cert_path(
      leafPtr, leaf.length,
      0, 0,
      anchorPtr, anchor.length,
      profile,
      claimsPtr, CLAIMS_OUT_LEN,
    );
    return length < 0 ? undefined : new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, claimsPtr, length));
  } finally {
    wasm.lsign_free(leafPtr, leaf.length);
    wasm.lsign_free(anchorPtr, anchor.length);
    wasm.lsign_free(claimsPtr, CLAIMS_OUT_LEN);
  }
}

// ── Cert-chain verification + claims parsing ────────────────────────────

/**
 * Parsed claims extracted from a verified ephemeral cert. Mirrors the
 * Rust `CertClaims` struct in `rs/ll-open/sign/src/cert_chain.rs (LLO)`.
 *
 * `ephemeralPubkey` is the SubjectPublicKeyInfo's raw bytes (32 bytes for
 * Ed25519). `notBefore` / `notAfter` are Unix-seconds. The Interlace-
 * specific fields (`epoch`, `peerFp`, `scope`, `confinementDigest`) are
 * optional — present only when the cert was minted with the matching
 * custom-OID extension.
 *
 * `confinementDigest` is the 32-byte BLAKE3-256 of the §7-canonical
 * `ConfinementManifest` (cloister/confinement/v1 §8), committed into the
 * workload's lane-2 Interlace identity as OID 1.3.6.1.4.1.99999.1.7 and
 * carried inside the signed `tbs_certificate` span (a byte-flip breaks the
 * Ed25519 signature). Present only for certs minted by LLO v0.7.6+
 * (ley-line-open-c79ea8). Per cloister-c80953.
 */
export interface CertClaims {
  ephemeralPubkey:    Uint8Array;
  notBefore:          number;
  notAfter:           number;
  epoch?:             number;
  peerFp?:            string;
  scope?:             string;
  confinementDigest?: Uint8Array;
}

export type CertChainResult =
  | { ok: true;  claims: CertClaims }
  | { ok: false; reason: string };

/**
 * Verify an ephemeral Signet cert is signed by the master public key,
 * and extract its claims (ephemeral pubkey, validity window, optional
 * Interlace extensions).
 *
 * On success: returns `{ ok: true, claims }` with parsed values.
 * On any failure: `{ ok: false, reason }`. Callers branch on `ok`.
 *
 * The master's signature is checked first, over the part of `certDer` it
 * covers as it stands there, and `certDer` holds nothing else (ADR-0007,
 * amended 2026-12-26). So nothing parses a certificate the master did not
 * make, and the digest of one names the one it made. The wasm parses it
 * then: it checks the signature over that part encoded again, as
 * interlace-spec 0.1.0 §2 step 3 has it, and the certificate's profile.
 *
 * The wasm module returns claims as compact JSON; we parse it once
 * into the typed `CertClaims` shape. Callers shouldn't need to touch
 * the JSON form directly.
 */
export async function verifyCertChain(certDer: Uint8Array, masterPubkey: Uint8Array): Promise<CertChainResult> {
  if (masterPubkey.length !== 32) {
    return { ok: false, reason: "master pubkey must be 32 bytes (Ed25519)" };
  }
  const parts = certificateParts(certDer);
  if (parts === undefined) {
    return { ok: false, reason: "not an Ed25519 certificate written in DER" };
  }
  if (!(await verifyEd25519(masterPubkey, parts.signature, parts.signed))) {
    return { ok: false, reason: "the master key did not sign it" };
  }

  // The lease cert is signed directly by the anchor, and is an Interlace one.
  const json = pathClaims(signetExports(), certDer, masterPubkey, EXPECTED_PROFILE_INTERLACE);
  return json === undefined ? { ok: false, reason: "parse, sig, profile, or buffer" } : _parseClaimsJson(json);
}

/**
 * Parse the wasm's compact claims JSON into a typed `CertClaims`.
 * Defensive — bad JSON or missing required fields return
 * `{ ok: false, reason }`.
 *
 * Underscore-prefixed to mark it a test hook, not public API: the wasm is the
 * only production caller (via `verifyCertChain`).
 * Exposed so the optional-claim parsing (notably the `cd` confinementDigest
 * length check, cloister-c80953) can be unit-tested without minting a cert.
 */
export function _parseClaimsJson(json: string): CertChainResult {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(json) as Record<string, unknown>;
  } catch {
    // lint-allow-silent: JSON.parse throws only a SyntaxError, for text that is not JSON, which this reason names.
    return { ok: false, reason: "claims JSON parse failed" };
  }

  const epkRaw = parsed["epk"];
  const nbRaw  = parsed["nb"];
  const naRaw  = parsed["na"];

  if (typeof epkRaw !== "string") return { ok: false, reason: "claims missing epk" };
  if (typeof nbRaw  !== "number") return { ok: false, reason: "claims missing nb" };
  if (typeof naRaw  !== "number") return { ok: false, reason: "claims missing na" };

  let ephemeralPubkey: Uint8Array;
  try {
    // The wasm writes the ephemeral key as base64url without padding.
    ephemeralPubkey = ed25519PublicKeyBytes(epkRaw, "claims epk");
  } catch (error) {
    if (error instanceof RangeError) return { ok: false, reason: error.message };
    throw error;
  }

  const claims: CertClaims = {
    ephemeralPubkey,
    notBefore: nbRaw,
    notAfter:  naRaw,
  };

  // Optional Interlace fields.
  if (typeof parsed["ep"] === "number") claims.epoch  = parsed["ep"] as number;
  if (typeof parsed["pf"] === "string") claims.peerFp = parsed["pf"] as string;
  if (typeof parsed["sc"] === "string") claims.scope  = parsed["sc"] as string;

  // Optional confinementDigest (cloister/confinement/v1 §8, OID …1.7). The wasm
  // already length-checks the DER OctetString to exactly 32 bytes and rejects
  // otherwise; we re-assert here on the base64url form so a mis-sized digest is
  // a hard-reject at the parse boundary rather than a silently-truncated claim
  // (mirrors LLO's fail-closed-on-presence). Per cloister-c80953.
  // Fail-closed ON PRESENCE: absence of `cd` is legacy-compat (undefined
  // confinementDigest), but a `cd` that IS present must be a well-formed 32-byte
  // base64url string. A present-but-non-string `cd` is a malformed claim, not an
  // absent one — reject it rather than silently dropping the commitment.
  if ("cd" in parsed) {
    const cd = parsed["cd"];
    if (typeof cd !== "string") {
      return { ok: false, reason: "claims cd present but not a string" };
    }
    let confinementDigest: Uint8Array;
    try {
      confinementDigest = base64UrlDecode(cd);
    } catch {
      // lint-allow-silent: base64UrlDecode throws only atob's error, for text that is not base64, which this reason names.
      return { ok: false, reason: "claims cd not valid base64url" };
    }
    if (confinementDigest.length !== 32) {
      return { ok: false, reason: "claims cd wrong length (expected 32 bytes BLAKE3-256)" };
    }
    claims.confinementDigest = confinementDigest;
  }

  return { ok: true, claims };
}
