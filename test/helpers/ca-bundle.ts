// A CA bundle as notme serves one, signed by a root key a test makes. A test
// gives the gateway the root's public key as INTERLACE_ROOT_PUBKEY and the
// bundle through a stand-in for NOTME, and the gateway reads it as it reads
// notme's (`resolveCABundle`): its signature checked against the root, and
// refused once older than BUNDLE_MAX_AGE_MS, so it is issued at the clock.
// The gateway keeps the newest bundle each root has signed
// (`admitAuthorityBundle`), so each test makes a root of its own.

import { bundleCanonical } from "../../src/storage/bundle-canonical.ts";
import { base64Encode } from "../../src/wire/base64.ts";
import { MASTER_PUBKEY_B64_STD } from "../wire/fixtures/cert-chain.ts";

/** An Ed25519 root key: its private half signs bundles, and its public half, standard base64, is INTERLACE_ROOT_PUBKEY's value. */
export async function makeRootKey(): Promise<{ privateKey: CryptoKey; publicKeyB64: string }> {
  const kp = (await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  )) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer);
  return { privateKey: kp.privateKey, publicKeyB64: base64Encode(raw) };
}

/**
 * A bundle `root` signs whose active key is `master` (standard base64): the
 * master LLO's fixture certificates are minted with, CERT_ADMIN_B64 among
 * them, unless a test names its own authority's.
 */
export async function signedBundle(root: CryptoKey, master: string = MASTER_PUBKEY_B64_STD) {
  const base = {
    epoch:    7,
    seqno:    1,
    keys:     { active: master },
    keyId:    "active",
    // Issued at the clock, as notme issues one when it is asked.
    issuedAt: Math.floor(Date.now() / 1000),
  };
  const sig = new Uint8Array(
    (await crypto.subtle.sign(
      "Ed25519", root,
      bundleCanonical({ ...base, signature: "" }) as BufferSource,
    )) as ArrayBuffer,
  );
  return { ...base, signature: base64Encode(sig) };
}
