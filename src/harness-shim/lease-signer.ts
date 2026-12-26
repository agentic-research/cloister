// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lease-signer — the client half of the Interlace lease protocol.
//
// Given an ephemeral identity (cert + Ed25519 keypair) and the request a
// harness wants to make, produce the four Signet headers cloister's lease
// gate (`src/routes/lease-middleware.ts`) verifies, and the bytes they sign:
//
//   Authorization:  Signet <base64url-cert-DER>
//   X-Signet-Sig:   <base64url Ed25519 sig over canonical bytes>
//   X-Signet-Ts:    <unix-ms>
//   X-Signet-Nonce: <base64url random ≥16 bytes>
//
// The signature is RAW Ed25519 over the canonical bytes — NOT ley-line-sign's
// CMS/PKCS#7 envelope. ley-line-sign verifies the *cert chain* server-side;
// this signs each *request*. The bytes are written by the function the gate
// verifies them with, `canonicalRequestBytes` (`src/wire/lease-envelope.ts`):
//
//   <method>\n<full-url>\n<unix-ms-ts>\n<nonce-b64url-no-pad>\n<body>
//
// Pure Web Crypto (`globalThis.crypto.subtle`) so it runs unchanged in Node
// 20+ (the shim) and in workerd (the vitest proof). No Node built-ins here —
// keep it importable from `test/`. Per cloister-caab2d / ADR-0040.

import { base64UrlEncode } from "../wire/base64.ts";
import { canonicalRequestBytes } from "../wire/lease-envelope.ts";

/**
 * An ephemeral lease identity: the X.509 cert the cluster master minted, plus
 * the Ed25519 keypair whose public half is embedded in that cert. The private
 * seed signs each request; the cert travels in the Authorization header so the
 * server can extract the ephemeral pubkey and verify the signature.
 *
 * All three are base64url (no padding), matching the on-wire encoding the
 * lease middleware expects and the JWK `d`/`x` fields Web Crypto imports.
 */
export interface EphemeralIdentity {
  /** base64url DER of the X.509 lease cert. */
  certB64: string;
  /** base64url 32-byte Ed25519 private seed (JWK `d`). */
  privSeedB64: string;
  /** base64url 32-byte Ed25519 public key (JWK `x`). */
  pubKeyB64: string;
}

/** The names of the four headers a lease is, lowercase. */
export const SIGNET_HEADERS = ["authorization", "x-signet-sig", "x-signet-ts", "x-signet-nonce"] as const;

/**
 * The four headers to attach to the outbound request. Keys are lowercase so
 * they merge cleanly into a `Headers` / a Node header object without case
 * collisions.
 */
export type SignetHeaders = Record<(typeof SIGNET_HEADERS)[number], string>;

/**
 * A request's lease: its four Signet headers, and the request's canonical
 * bytes, which the signature is over. A receipt of the answer commits to the
 * same bytes (RECEIPTS.md §2.1, `request_hash`), so the shim checks one
 * against them (./index.ts).
 */
export interface SignedLease {
  headers: SignetHeaders;
  canonical: Uint8Array;
}

/**
 * Sign one request: its four Signet headers, and the bytes they sign.
 *
 * `url` MUST be the URL the *server* will observe (i.e. the cloister URL the
 * shim forwards to), because the signature binds it — signing the localhost
 * URL and forwarding to cloister would fail verification.
 *
 * `body` is the request body's bytes, as the shim sends them on (empty for
 * GET/HEAD — the server canonicalizes those with an empty body). They are
 * signed as they are, never decoded: the server verifies the bytes that
 * arrive (interlace-spec 0.1.0 §3.2).
 *
 * `tsMs` / `nonce` are injectable for deterministic tests; production omits
 * both (wall clock + a fresh 16-byte random nonce).
 */
export async function signLease(args: {
  method: string;
  url: string;
  body: Uint8Array;
  identity: EphemeralIdentity;
  tsMs?: number;
  nonce?: Uint8Array;
}): Promise<SignedLease> {
  const tsText = String(args.tsMs ?? Date.now());
  const nonce = args.nonce ?? randomNonce();
  const canonical = canonicalRequestBytes(args.method, args.url, tsText, nonce, args.body);

  const key = await signingKey(args.identity);
  const sig = new Uint8Array(
    (await crypto.subtle.sign("Ed25519", key, canonical as BufferSource)) as ArrayBuffer,
  );

  return {
    headers: {
      authorization:    `Signet ${args.identity.certB64}`,
      "x-signet-sig":   base64UrlEncode(sig),
      "x-signet-ts":    tsText,
      "x-signet-nonce": base64UrlEncode(nonce),
    },
    canonical,
  };
}

/**
 * Import the ephemeral Ed25519 private key from its JWK seed. Cached per
 * identity so a long-lived shim doesn't re-import on every request. Web
 * Crypto refuses a seed whose public key is not `pubKeyB64`
 * (`heldIdentity`, ./certificate-source.ts, imports it so before it signs).
 */
const keyCache = new WeakMap<EphemeralIdentity, Promise<CryptoKey>>();

export function signingKey(identity: EphemeralIdentity): Promise<CryptoKey> {
  let cached = keyCache.get(identity);
  if (cached === undefined) {
    const jwk: JsonWebKey = {
      kty: "OKP",
      crv: "Ed25519",
      d:   identity.privSeedB64,
      x:   identity.pubKeyB64,
    };
    cached = crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
    keyCache.set(identity, cached);
  }
  return cached;
}

function randomNonce(): Uint8Array {
  const out = new Uint8Array(16);
  crypto.getRandomValues(out);
  return out;
}
