// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A CA bundle's canonical encoding, its keys, and the check that it is the
// pinned root's (cloister-c614ae).
//
// Lifted from notme/worker/src/revocation.ts (Apache-2.0 origin, re-licensed
// AGPL-3.0-or-later — the same crate-level license bump as ll-open's leyline-
// sign lift). Must stay byte-equal with notme's encoder so a bundle signed
// by signet's Go-side `pkg/revocation/checker.go` verifies correctly here.
//
// Wire format split per signet ADR-002 §2.3:
//   - Transport / KV / API:  JSON (CABundle struct as written by notme)
//   - Signing canonical:     CBOR canonical (this module)
//
// CABundle is NOT serialized as CBOR on the wire. CBOR is used only as the
// byte representation that goes into crypto.subtle.sign / verify.
//
// The threat-model finding §5 cloister-c614ae required this: cloister was
// caching whatever JSON it fetched without checking the signature, so a
// MITM that broke notme's TLS could swap in a malicious bundle. Now every
// bundle is held to `INTERLACE_ROOT_PUBKEY` before caching (`bundleRootProblem`).

import type { CABundle } from "./ca-bundle-cache.ts";
import { base64Decode, base64Encode } from "../wire/base64.ts";
import { joined } from "../wire/bytes.ts";
import { hexEncode } from "../wire/hex.ts";
import { canonicalCbor } from "../wire/receipts-cbor.ts";
import { verifyEd25519 } from "../wire/receipts.ts";

/**
 * Produce canonical signing bytes for a CABundle. Must match
 * signet/pkg/revocation/checker.go:168-188 byte-for-byte:
 *
 *   message := map[int]interface{}{
 *     1: bundle.Epoch,     // uint64
 *     2: bundle.Seqno,     // uint64
 *     3: bundle.Keys,      // map[string][]byte
 *     4: bundle.KeyID,     // string
 *     5: bundle.PrevKeyID, // string
 *     6: bundle.IssuedAt,  // int64
 *   }
 *
 * A key is its raw bytes in the signed form, as signet's map[string][]byte has
 * it, and base64 text in the bundle's JSON. The text keys of `keys` stand in
 * the order RFC 8949 §4.2 gives them, whichever order the JSON has.
 *
 * Every number of a bundle must be one the form writes (`numberProblem`).
 */
export function bundleCanonical(bundle: CABundle): Uint8Array {
  const values = [
    bundle.epoch,
    bundle.seqno,
    Object.fromEntries(Object.entries(bundle.keys).map(([kid, b64]) => [kid, base64Decode(b64)])),
    bundle.keyId,
    bundle.prevKeyId ?? "",
    bundle.issuedAt,
  ];
  // The head of a map this small, and each key of 1 to 6, is one byte (RFC 8949 §3).
  return joined([
    Uint8Array.of(0xa0 | values.length),
    ...values.flatMap((value, i) => [Uint8Array.of(i + 1), canonicalCbor(value)]),
  ]);
}

/**
 * Why a number of `bundle` is none its signed form writes, or null when each is
 * one. signet writes them as 64-bit integers, of which JSON and the language
 * carry exactly those up to `Number.MAX_SAFE_INTEGER`, and none of a bundle's
 * is below zero.
 */
function numberProblem(bundle: CABundle): string | null {
  for (const name of ["epoch", "seqno", "issuedAt"] as const) {
    const value = bundle[name];
    if (!Number.isSafeInteger(value) || value < 0) {
      return `its ${name}, ${String(value)}, is no whole number from 0 to ${Number.MAX_SAFE_INTEGER}`;
    }
  }
  return null;
}

/**
 * The text of the key `kid` names in `bundle`, or undefined when it lists none
 * by that id. A JSON object answers for names it does not hold
 * ("constructor"), so its own keys alone are read.
 */
export function bundleKey(bundle: CABundle, kid: string): string | undefined {
  return Object.hasOwn(bundle.keys, kid) ? bundle.keys[kid] : undefined;
}

/**
 * The id of the key before the active one, or undefined when no rotation is in
 * flight. An empty `prevKeyId` is an absent one (interlace-spec 0.1.0 §1.2):
 * the signed form writes both as the empty text, so a signature does not tell
 * them apart (ADR-0007, amended 2026-12-24).
 */
export function previousKeyId(bundle: CABundle): string | undefined {
  return bundle.prevKeyId === "" ? undefined : bundle.prevKeyId;
}

/**
 * The name of the root key `root`, as the gateway keeps what it has accepted
 * from that root under it (`BundleLedger`, `ca-bundle-cache.ts`):
 * `root-spki-sha256:` and the hex of the SHA-256 of the key's
 * SubjectPublicKeyInfo (RFC 8410 §4), as signet names a pinned root's
 * rollback state (`anchorStateID`, signet `cmd/signet/verify_revocation.go`).
 * A new root starts with nothing accepted.
 */
export async function rootAnchor(root: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    root as BufferSource,
    { name: "Ed25519" },
    true,
    ["verify"],
  );
  const spki = (await crypto.subtle.exportKey("spki", key)) as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", spki);
  return `root-spki-sha256:${hexEncode(new Uint8Array(digest))}`;
}

/**
 * Why `bundle` is not the bundle of the master key `root`, or null when it is
 * (interlace-spec 0.1.0 §1.3): its active key is `root`, compared as bytes, and
 * its signature verifies under that key. So one key signs a bundle and verifies
 * the certificates it admits. A bundle whose active key is another is refused
 * whoever signed it, as it is after the authority rotates its master key, until
 * the gateway pins the new one (ADR-0007, amended 2026-12-24). One with a number
 * its signed form does not write (`numberProblem`) has no form to check.
 *
 * The reason names each key by the first characters of its text, which is
 * public: the two tell an operator which key the gateway was given and which
 * the authority now signs with (cloister-3ad090).
 */
export async function bundleRootProblem(bundle: CABundle, root: Uint8Array): Promise<string | null> {
  const written = bundleKey(bundle, bundle.keyId);
  if (written === undefined) return "it lists no key by its keyId, so it names no active key";
  const notWhole = numberProblem(bundle);
  if (notWhole !== null) return notWhole;
  let active: string, signature: Uint8Array, signed: Uint8Array;
  try {
    active = base64Encode(base64Decode(written));
    signature = base64Decode(bundle.signature);
    signed = bundleCanonical(bundle);
  } catch (error) {
    // `atob` refuses text that is no base64 with a DOMException.
    if (error instanceof DOMException) return "a key it lists, or its signature, is not base64 (RFC 4648 §4)";
    throw error;
  }
  const pinned = base64Encode(root);
  if (active !== pinned) {
    return `its active key, ${active.slice(0, 12)}…, is not the root key the gateway pins, ${pinned.slice(0, 12)}…: ` +
      "INTERLACE_ROOT_PUBKEY must be the authority's current master key";
  }
  return (await verifyEd25519(root, signature, signed))
    ? null
    : "its signature does not verify under its active key, the root key the gateway pins";
}
