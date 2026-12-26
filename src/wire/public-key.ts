// SPDX-License-Identifier: AGPL-3.0-or-later
//
// public-key — the one reader of an Ed25519 public key written as text: the
// lease gate's settings (`src/storage/ca-bundle-source.ts`), the pin a
// harness shim and an auditor of its log hold receipts to
// (`src/harness-shim/receipt-pin.ts`), the actor's key and its token
// signer's (`src/routes/published-actor.ts`, `well-known-identity.ts`), the
// key `cloister dev bootstrap` takes a fingerprint of, and a certificate's
// claims (`signet-verify.ts`).

import { base64UrlDecode } from "./base64.ts";

/** The length of an Ed25519 public key, in bytes (RFC 8032 §5.1.5). */
const ED25519_PUBLIC_KEY_BYTES = 32;

/**
 * The raw bytes of the Ed25519 public key `text` writes, in base64 or
 * base64url (`base64UrlDecode`). Text that writes none throws a RangeError,
 * which says why of the key as `name` calls it, and never says the text.
 */
export function ed25519PublicKeyBytes(text: string, name: string): Uint8Array {
  let key: Uint8Array;
  try {
    key = base64UrlDecode(text);
  } catch (error) {
    // `atob` refuses text that is no base64 with a DOMException.
    if (error instanceof DOMException) throw new RangeError(`${name} is not base64 (RFC 4648 §4 or §5)`);
    throw error;
  }
  if (key.length !== ED25519_PUBLIC_KEY_BYTES) {
    throw new RangeError(`${name} is ${key.length} bytes, and an Ed25519 public key is ${ED25519_PUBLIC_KEY_BYTES}`);
  }
  return key;
}
