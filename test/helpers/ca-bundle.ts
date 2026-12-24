// A CA bundle as notme serves one, signed by a root key a test makes. A test
// gives the gateway the root's public key as INTERLACE_ROOT_PUBKEY and the
// bundle through a stand-in for NOTME, and the gateway reads it as it reads
// notme's (`resolveCABundle`): held to the root, which is its active key and
// its signer (interlace-spec 0.1.0 §1.3), and refused once older than
// BUNDLE_MAX_AGE_MS, so it is issued at the clock. A test of a bundle that is
// not the spec's writes what differs before the root signs it.
// The gateway keeps the newest bundle each root has signed
// (`admitAuthorityBundle`), so each test makes a root of its own.

import { bundleCanonical } from "../../src/storage/bundle-canonical.ts";
import type { CABundle } from "../../src/storage/ca-bundle-cache.ts";
import { base64Encode } from "../../src/wire/base64.ts";

/** A cluster's master key, which signs its CA bundle: an Ed25519 key made when a test runs. */
export interface RootKey {
  readonly privateKey: CryptoKey;
  /** The public key's 32 bytes, as `getCABundle` takes the root it pins. */
  readonly publicKey: Uint8Array;
  /** The public key in standard base64, as a bundle's `keys` and INTERLACE_ROOT_PUBKEY write it. */
  readonly publicKeyB64: string;
}

export async function makeRootKey(): Promise<RootKey> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return { privateKey: pair.privateKey, publicKey, publicKeyB64: base64Encode(publicKey) };
}

/** What a root signs: a bundle but for its signature. */
export type UnsignedBundle = Omit<CABundle, "signature">;

/** The bundle `root` signs, issued at the clock with the root as its active key, and `over` written over that. */
export async function signedBundle(root: RootKey, over: Partial<UnsignedBundle> = {}): Promise<CABundle> {
  const unsigned: UnsignedBundle = {
    epoch:    7,
    seqno:    1,
    keys:     { active: root.publicKeyB64 },
    keyId:    "active",
    issuedAt: Math.floor(Date.now() / 1000),
    ...over,
  };
  const signature = (await crypto.subtle.sign(
    "Ed25519", root.privateKey, bundleCanonical({ ...unsigned, signature: "" }) as BufferSource,
  )) as ArrayBuffer;
  return { ...unsigned, signature: base64Encode(new Uint8Array(signature)) };
}
