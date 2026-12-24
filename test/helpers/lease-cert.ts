// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Test helper: a certificate authority made when a test runs, which mints
// Interlace lease certificates for the scopes a test names.
//
// The golden certificates in `test/wire/fixtures/cert-chain.ts` are LLO's
// vectors, and their master's private key is in no fixture, so a test that
// needs a certificate for a scope the fixture does not carry mints one here.
// The master is an Ed25519 key generated with Web Crypto for each authority;
// no key is committed. A minted certificate is written by the function a
// run's authority writes its certificates with
// (cli/lib/harness/lease-certificate.mjs), which writes one as LLO's fixture
// generator writes the golden ones (held to CERT_FULL's bytes by
// lease-cert.test.ts), with the same validity window unless a test names
// another, and its subject key is the fixture's ephemeral key, so
// `signedRequest` and `signedMcpRequest` sign for it as they sign for the
// golden ones. A gateway accepts a certificate no longer than its declared
// maximum (`[gateway.policy].maxCertLifetimeSeconds`), so a test of a gateway
// as it is declared mints one for a window that fits it (`windowAt`).

import { leaseCertificate, tbsCertificate as leaseTbsCertificate } from "../../cli/lib/harness/lease-certificate.mjs";
import { base64Encode, base64UrlDecode, base64UrlEncode } from "../../src/wire/base64.ts";
import { EPHEMERAL_PUBKEY_B64, NOT_AFTER, NOT_BEFORE } from "../wire/fixtures/cert-chain.ts";
import { signedBundle } from "./ca-bundle.ts";

/** The claims a minted certificate carries in its Interlace extensions. */
export interface LeaseClaims {
  /** The scope claim's text, written as given: a test may mint one the grammar refuses. */
  scope:   string;
  /** The epoch claim; 7, as the golden certificates carry, when unset. */
  epoch?:  number;
  /** The peer fingerprint claim; the golden certificates' when unset. */
  peerFp?: string;
}

/** A certificate's validity window, in Unix seconds, both ends included (RFC 5280 §4.1.2.5). */
export interface ValidityWindow {
  readonly notBefore: number;
  readonly notAfter:  number;
}

/** The golden certificates' window (LLO's cert-chain fixtures). */
export const GOLDEN_WINDOW: ValidityWindow = { notBefore: NOT_BEFORE, notAfter: NOT_AFTER };

/** The window that opens at `nowMs`, in whole seconds, and spans `lifetimeSeconds`. */
export function windowAt(nowMs: number, lifetimeSeconds: number): ValidityWindow {
  const notBefore = Math.floor(nowMs / 1000);
  return { notBefore, notAfter: notBefore + lifetimeSeconds };
}

/** An authority a test made: the master key a CA bundle names, a minter of certificates it signs, and its bundle. */
export interface TestAuthority {
  /** The master's public key in standard base64 (RFC 4648 §4), as a CA bundle's `keys` write it. */
  readonly masterPubkeyB64Std: string;
  /**
   * A certificate for `claims`, valid for `window` (the golden certificates'
   * when left out), as `Authorization: Signet <cert>` carries it (base64url,
   * no padding).
   */
  mint(claims: LeaseClaims, window?: ValidityWindow): Promise<string>;
  /**
   * The authority's CA bundle, issued at the clock: its master is the active
   * key and signs the bundle, as interlace-spec 0.1.0 §1.2 has a cluster's
   * and notme writes its own. A gateway that pins the master as its root
   * (`INTERLACE_ROOT_PUBKEY`) reads it, and names that key in a disclosure
   * page's header.
   */
  caBundle(): ReturnType<typeof signedBundle>;
}

/** An authority with a master key of its own, generated now. */
export async function testAuthority(): Promise<TestAuthority> {
  const master = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const masterPub = new Uint8Array((await crypto.subtle.exportKey("raw", master.publicKey)) as ArrayBuffer);
  const subjectPub = base64UrlDecode(EPHEMERAL_PUBKEY_B64);
  return {
    masterPubkeyB64Std: base64Encode(masterPub),
    async mint(claims, window = GOLDEN_WINDOW) {
      const tbs = tbsCertificate(claims, subjectPub, window);
      const signature = new Uint8Array(
        (await crypto.subtle.sign("Ed25519", master.privateKey, tbs)) as ArrayBuffer,
      );
      return base64UrlEncode(leaseCertificate(tbs, signature));
    },
    caBundle: () => signedBundle(master.privateKey, base64Encode(masterPub)),
  };
}

/**
 * The TBSCertificate (RFC 5280 §4.1) of a lease certificate for `claims` and
 * the subject key `subjectPub`, written as a run's authority writes one
 * (`tbsCertificate`, cli/lib/harness/lease-certificate.mjs): serial 1,
 * `window` (the golden certificates' when left out), and the three Interlace
 * extensions (epoch, peer fingerprint, scope), none critical.
 */
export function tbsCertificate(
  claims: LeaseClaims, subjectPub: Uint8Array, window: ValidityWindow = GOLDEN_WINDOW,
): Uint8Array<ArrayBuffer> {
  return leaseTbsCertificate({
    serial: 1,
    notBefore: window.notBefore,
    notAfter: window.notAfter,
    epoch: claims.epoch ?? 7,
    peerFp: claims.peerFp ?? "sha256:abc123def456",
    scope: claims.scope,
    confinementDigest: null,
    subjectPublicKey: subjectPub,
  });
}
