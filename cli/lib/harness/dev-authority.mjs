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
//
// The run's authority signs its gateway's receipts too, as notme signs a
// deployed gateway's (RECEIPTS.md §2.1; ADR-0042, amended 2026-12-23): the
// commitment the gateway builds for each answer, which it sends the run's
// receipt signer (./receipt-signer.mjs). The authority signs bytes only when
// they are a commitment the gateway's reader reads, and makes the checks
// notme's signer makes first (`validateCommitment`,
// `notme:worker/src/receipts/commitment.ts`), each refusal named by notme's
// code, so a commitment it signs states this authority's facts and a time on
// its clock. A certificate it signs is a DER SEQUENCE, whose first byte is
// 0x30, and a commitment it signs a CBOR map of eight or nine keys (0xa8,
// 0xa9), so neither signature is ever over the other's bytes.

import { Buffer } from "node:buffer";
import { base64Encode, base64UrlDecode, base64UrlEncode } from "../../../src/wire/base64.ts";
import { blake3With } from "../../../src/wire/cas-wasm.ts";
import { hexEncode } from "../../../src/wire/hex.ts";
import { MAX_CLOCK_SKEW_MS } from "../../../src/wire/lease-envelope.ts";
import { decodeCommitment, encodeCommitment } from "../../../src/wire/receipts.ts";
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
 * What the authority answers a commitment it is asked to sign, as notme's
 * `signReceipt` answers one: the signature and the epoch it signed at, or the
 * refusal's code and why.
 *
 * @typedef {{ok: true, signature: Uint8Array, epoch: number} | {ok: false, code: string, message: string}} ReceiptSignature
 */

/**
 * A run's authority.
 *
 * @typedef {object} DevAuthority
 * @property {string} masterPubB64Std  the master's public key in standard base64, as DEV_CA_MASTER carries it
 * @property {string} peerFp  the peer fingerprint every certificate claims, `sha256:` and the hex of the first 12 bytes of the master key's SHA-256
 * @property {number} epoch  RUN_EPOCH
 * @property {number} issuedAtMs  when the authority was made, in Unix milliseconds, which its gateway publishes as its epoch's issue time (`DEV_CA_ISSUED_AT_MS`)
 * @property {number} lifetimeSeconds  how long each certificate is valid, the gateway's declared maximum
 * @property {Uint8Array} actorFp  the SHA-256 of the master's public key, which a receipt's `actor_fp` carries (RECEIPTS.md §2.1)
 * @property {() => Promise<RunCertificate>} issue  a certificate valid from now, naming a key pair of its own
 * @property {(commitment: Uint8Array) => Promise<ReceiptSignature>} signReceipt  the master's signature over a commitment's bytes, or why it will not sign them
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
  const issuedAtMs = now();
  let issued = 0;
  return {
    masterPubB64Std: base64Encode(masterPub),
    peerFp,
    epoch: RUN_EPOCH,
    issuedAtMs,
    lifetimeSeconds,
    get actorFp() {
      return masterDigest.slice();
    },
    async signReceipt(commitment) {
      // A copy, so the bytes checked are the bytes signed whatever the caller
      // does with its own.
      const bytes = Uint8Array.from(commitment);
      const refusal = commitmentRefusal(bytes, masterDigest, now());
      if (refusal !== null) return { ok: false, ...refusal };
      const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", master.privateKey, bytes));
      return { ok: true, signature, epoch: RUN_EPOCH };
    },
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
 * Why a run's authority does not sign `bytes` as a receipt's commitment, or
 * null when it does. The checks are notme's (`validateCommitment`), in its
 * order, with its codes. Where notme names the step of its reading that
 * refused bytes (`NOT_CBOR`, `WRONG_KEY_COUNT`, `FIELD_WRONG_LENGTH`, …),
 * this reading is the gateway's own (`decodeCommitment`), and its refusal is
 * `NOT_A_COMMITMENT`, with the reader's reason. The gateway acts on one code,
 * `EPOCH_MISMATCH`, which it reads the facts again for. A commitment names
 * no `delegation`, since the run's authority derives none from the
 * certificates it issues, and the time it carries is within the lease's skew
 * bound of the authority's clock (`MAX_CLOCK_SKEW_MS`), the bound RECEIPTS.md
 * §2.2.1 step 12 holds a receipt's time to.
 *
 * @param {Uint8Array} bytes
 * @param {Uint8Array} actorFp  the SHA-256 of the authority's master public key
 * @param {number} nowMs  the authority's clock, in Unix milliseconds
 * @returns {{code: string, message: string} | null}
 */
function commitmentRefusal(bytes, actorFp, nowMs) {
  const decoded = decodeCommitment(bytes);
  if (!decoded.ok) return { code: "NOT_A_COMMITMENT", message: decoded.reason };
  const commitment = decoded.value;
  if (commitment.status < 200 || commitment.status > 299) {
    return { code: "STATUS_NOT_2XX", message: `"status" must be 200..299, not ${commitment.status}` };
  }
  if (Math.abs(commitment.timestampMs - nowMs) > MAX_CLOCK_SKEW_MS) {
    return {
      code: "TIMESTAMP_OUT_OF_RANGE",
      message: `"timestamp_ms" is ${commitment.timestampMs}, more than ${MAX_CLOCK_SKEW_MS} ms from the authority's clock`,
    };
  }
  if (Buffer.compare(commitment.actorFp, actorFp) !== 0) {
    return { code: "ACTOR_FP_MISMATCH", message: `"actor_fp" is not the SHA-256 of this authority's master public key` };
  }
  if (commitment.epoch !== RUN_EPOCH) {
    return { code: "EPOCH_MISMATCH", message: `"epoch" is ${commitment.epoch}, and this authority's epoch is ${RUN_EPOCH}` };
  }
  if (commitment.delegation !== undefined) {
    return { code: "DELEGATION_MISMATCH", message: `the commitment names a "delegation", and this authority derives none` };
  }
  // The bytes a verifier's encoder writes for the commitment checked are the
  // bytes signed (RFC 8949 §4.2), so no byte of them says what the reading
  // did not check.
  if (Buffer.compare(encodeCommitment(commitment), bytes) !== 0) {
    return { code: "NOT_CANONICAL", message: "the commitment checked does not encode to the bytes given" };
  }
  return null;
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
