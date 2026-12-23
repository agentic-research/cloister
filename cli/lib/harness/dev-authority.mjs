// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A run's certificate authority (ADR-0042, amended 2026-12-23). `cloister
// run` makes one for each run: an Ed25519 master made with Web Crypto, whose
// private key cannot be exported, so it never leaves this process. The run's
// gateway trusts its public key as its dev CA (DEV_CA_MASTER, `runVariables`
// in ./launch.mjs), and the run's lease certificates are the ones it issues.
//
// Each certificate names a key pair made when it is issued, and is valid from
// the second it is issued for as long as the gateway's declared maximum,
// `[gateway.policy].maxCertLifetimeSeconds`, and no longer: none is
// back-dated, and none outlives what the gateway publishes. The shim asks for
// the next one when the one it holds could expire before a request it signs
// reaches the gateway (src/harness-shim/index.ts), so a certificate is issued
// when one is needed, by the clock the gateway reads.
//
// A confined run's certificates commit to its confinement manifest
// (confinement/v1 §8): the BLAKE3-256 of the manifest's §7 canonical JSON, the
// bytes `canonicalJson` writes (./confinement-canonical.mjs), hashed by LLO's
// BLAKE3 in the CAS wasm the gateway runs (src/wire/cas-wasm.ts). Every
// certificate a run issues commits to the same manifest.

import { base64Encode, base64UrlDecode, base64UrlEncode } from "../../../src/wire/base64.ts";
import { blake3With } from "../../../src/wire/cas-wasm.ts";
import { hexEncode } from "../../../src/wire/hex.ts";
import { canonicalJson } from "./confinement-canonical.mjs";
import { leaseCertificate, tbsCertificate } from "./lease-certificate.mjs";

/**
 * The epoch of every run's authority. A run's master is made for the run and
 * is never rotated, so its certificates carry one epoch, the one the run gives
 * the gateway (DEV_CA_EPOCH).
 */
export const RUN_EPOCH = 1;

/** The scope a run's certificates carry: the run's harness reaches every route a run serves it. */
const RUN_SCOPE = "*";

/**
 * A certificate a run's authority issued, with the key pair it names.
 *
 * @typedef {object} RunCertificate
 * @property {string} certDerB64Url  the certificate's DER, base64url without padding
 * @property {string} ephemeralPrivSeedB64Url  the 32-byte Ed25519 seed of the key it names (JWK `d`)
 * @property {string} ephemeralPubB64Url  that key's 32-byte public key (JWK `x`)
 * @property {number} notBefore  the first Unix second it is valid
 * @property {number} notAfter  the last Unix second it is valid
 */

/**
 * A run's authority.
 *
 * @typedef {object} DevAuthority
 * @property {string} masterPubB64Std  the master's public key in standard base64, as DEV_CA_MASTER carries it
 * @property {string} peerFp  the peer fingerprint every certificate claims, `sha256:` and the hex of the first 12 bytes of the master key's SHA-256
 * @property {number} epoch  RUN_EPOCH
 * @property {number} lifetimeSeconds  how long each certificate is valid, the gateway's declared maximum
 * @property {() => Promise<RunCertificate>} issue  a certificate valid from now, naming a key pair of its own
 */

/**
 * An authority for one run.
 *
 * @param {{lifetimeSeconds: number, confinementDigest: Uint8Array | null, now?: () => number}} options
 *   `lifetimeSeconds` is the gateway's declared maximum, at least 1;
 *   `confinementDigest` what each certificate commits to, or null for a run
 *   that confines nothing; `now` the clock, in Unix milliseconds
 * @returns {Promise<DevAuthority>}
 */
export async function devAuthority({ lifetimeSeconds, confinementDigest, now = Date.now }) {
  if (!Number.isSafeInteger(lifetimeSeconds) || lifetimeSeconds < 1) {
    throw new RangeError(`a run's certificates live at least a second, not ${lifetimeSeconds}`);
  }
  const master = /** @type {CryptoKeyPair} */ (
    await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign"])
  );
  const masterPub = new Uint8Array(/** @type {ArrayBuffer} */ (await crypto.subtle.exportKey("raw", master.publicKey)));
  const masterDigest = new Uint8Array(await crypto.subtle.digest("SHA-256", masterPub));
  const peerFp = `sha256:${hexEncode(masterDigest.subarray(0, 12))}`;
  let issued = 0;
  return {
    masterPubB64Std: base64Encode(masterPub),
    peerFp,
    epoch: RUN_EPOCH,
    lifetimeSeconds,
    async issue() {
      // Each certificate's serial is its own (RFC 5280 §4.1.2.2).
      issued += 1;
      const serial = issued;
      const pair = /** @type {CryptoKeyPair} */ (
        await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign"])
      );
      const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      if (typeof jwk.d !== "string" || typeof jwk.x !== "string") {
        throw new Error("Web Crypto exported an Ed25519 key with no seed or public key");
      }
      const notBefore = Math.floor(now() / 1000);
      const notAfter = notBefore + lifetimeSeconds;
      const tbs = tbsCertificate({
        serial,
        notBefore,
        notAfter,
        epoch: RUN_EPOCH,
        peerFp,
        scope: RUN_SCOPE,
        confinementDigest,
        subjectPublicKey: base64UrlDecode(jwk.x),
      });
      const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", master.privateKey, tbs));
      return {
        certDerB64Url: base64UrlEncode(leaseCertificate(tbs, signature)),
        ephemeralPrivSeedB64Url: jwk.d,
        ephemeralPubB64Url: jwk.x,
        notBefore,
        notAfter,
      };
    },
  };
}

/**
 * The digest a confined run's certificates commit to (confinement/v1 §8):
 * the BLAKE3-256 of `manifest`'s canonical JSON, hashed by the CAS wasm
 * whose bytes are `casWasm` (`CAS_WASM`, ../dev/worker-artifacts.mjs), the
 * module the gateway hashes with.
 *
 * @param {unknown} manifest
 * @param {Uint8Array<ArrayBuffer>} casWasm
 * @returns {Promise<Uint8Array>}
 */
export async function confinementDigest(manifest, casWasm) {
  const { instance } = await WebAssembly.instantiate(casWasm, {});
  const exports = /** @type {import("../../../src/wire/cas-wasm.ts").CasWasmExports} */ (
    /** @type {unknown} */ (instance.exports)
  );
  return blake3With(exports, new TextEncoder().encode(canonicalJson(manifest)));
}
