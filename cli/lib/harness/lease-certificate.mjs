// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An Interlace lease certificate, written in DER (X.690) in the shape LLO's
// minter writes one (`mint_test_cert`,
// ley-line-open:rs/ll-open/sign/src/cert_chain.rs) and the gateway's
// verifier reads (`verifyCertChain`, src/wire/signet-verify.ts): an X.509 v3
// certificate (RFC 5280 §4.1) with an Ed25519 subject key and signature
// (RFC 8410), an empty issuer and subject, and the Interlace extensions,
// none critical (interlace-spec/0.1.0/wire/cert-extensions.md; the
// confinement digest, OID …1.7, is confinement/v1 §8's).
//
// A run's authority writes its certificates with it (./dev-authority.mjs),
// and the worker tests' authority theirs (test/helpers/lease-cert.ts), which
// test/helpers/lease-cert.test.ts holds to LLO's golden certificate, byte
// for byte.

/**
 * What a lease certificate states.
 *
 * @typedef {object} LeaseCertificateFields
 * @property {number} serial  positive; unique among the certificates its master signs (RFC 5280 §4.1.2.2)
 * @property {number} notBefore  Unix seconds, the first second the certificate is valid
 * @property {number} notAfter  Unix seconds, the last second it is valid (RFC 5280 §4.1.2.5)
 * @property {number} epoch  the authority's epoch, an unsigned 32-bit integer
 * @property {string} peerFp  the peer fingerprint claim
 * @property {string} scope  the scope claim, written as given
 * @property {Uint8Array | null} confinementDigest  32 bytes, or null for a certificate that commits to no confinement
 * @property {Uint8Array} subjectPublicKey  the 32 bytes of the Ed25519 key the certificate names
 */

const ED25519 = "1.3.101.112";
const EPOCH_OID = "1.3.6.1.4.1.99999.1.4";
const PEER_FP_OID = "1.3.6.1.4.1.99999.1.5";
const SCOPE_OID = "1.3.6.1.4.1.99999.1.6";
const CONFINEMENT_DIGEST_OID = "1.3.6.1.4.1.99999.1.7";

const INTEGER = 0x02;
const BIT_STRING = 0x03;
const OCTET_STRING = 0x04;
const OBJECT_ID = 0x06;
const UTF8_STRING = 0x0c;
const UTC_TIME = 0x17;
const GENERALIZED_TIME = 0x18;
const SEQUENCE = 0x30;
const EXPLICIT_0 = 0xa0;
const EXPLICIT_3 = 0xa3;

/** The last second GeneralizedTime writes with a four-digit year: 9999-12-31T23:59:59Z. */
const LAST_SECOND = 253402300799;

/**
 * The TBSCertificate (RFC 5280 §4.1.1.1) for `fields`: version 3, the
 * serial, Ed25519, an empty issuer and subject, the validity window, the
 * subject key, and the Interlace extensions in LLO's order: epoch, peer
 * fingerprint, scope, then the confinement digest when there is one.
 *
 * @param {LeaseCertificateFields} fields
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function tbsCertificate(fields) {
  if (!Number.isSafeInteger(fields.serial) || fields.serial < 1) {
    throw new RangeError(`a certificate's serial is a positive integer, not ${fields.serial}`);
  }
  if (!Number.isInteger(fields.epoch) || fields.epoch < 0 || fields.epoch > 0xffffffff) {
    throw new RangeError(`a certificate's epoch is an unsigned 32-bit integer, not ${fields.epoch}`);
  }
  if (fields.notAfter < fields.notBefore) {
    throw new RangeError(`a certificate's validity ends at ${fields.notAfter}, before it starts at ${fields.notBefore}`);
  }
  if (fields.subjectPublicKey.length !== 32) {
    throw new RangeError(`an Ed25519 public key is 32 bytes, not ${fields.subjectPublicKey.length}`);
  }
  const extensions = [
    extension(EPOCH_OID, integer(fields.epoch)),
    extension(PEER_FP_OID, der(UTF8_STRING, utf8(fields.peerFp))),
    extension(SCOPE_OID, der(UTF8_STRING, utf8(fields.scope))),
  ];
  if (fields.confinementDigest !== null) {
    if (fields.confinementDigest.length !== 32) {
      throw new RangeError(`a confinement digest is 32 bytes (BLAKE3-256), not ${fields.confinementDigest.length}`);
    }
    extensions.push(extension(CONFINEMENT_DIGEST_OID, der(OCTET_STRING, fields.confinementDigest)));
  }
  return der(SEQUENCE,
    der(EXPLICIT_0, integer(2)),
    integer(fields.serial),
    der(SEQUENCE, oid(ED25519)),
    der(SEQUENCE),
    der(SEQUENCE, time(fields.notBefore), time(fields.notAfter)),
    der(SEQUENCE),
    der(SEQUENCE, der(SEQUENCE, oid(ED25519)), der(BIT_STRING, new Uint8Array([0]), fields.subjectPublicKey)),
    der(EXPLICIT_3, der(SEQUENCE, ...extensions)),
  );
}

/**
 * The certificate (RFC 5280 §4.1): the TBSCertificate, the algorithm it was
 * signed with, and the master's Ed25519 signature over its bytes.
 *
 * @param {Uint8Array} tbs  what `tbsCertificate` wrote
 * @param {Uint8Array} signature  the master's signature over `tbs`, 64 bytes
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function leaseCertificate(tbs, signature) {
  if (signature.length !== 64) {
    throw new RangeError(`an Ed25519 signature is 64 bytes, not ${signature.length}`);
  }
  return der(SEQUENCE, tbs, der(SEQUENCE, oid(ED25519)), der(BIT_STRING, new Uint8Array([0]), signature));
}

/**
 * A validity time (RFC 5280 §4.1.2.5): UTCTime through 2049, GeneralizedTime
 * from 2050, in UTC, to the second.
 *
 * @param {number} seconds  Unix seconds
 */
function time(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > LAST_SECOND) {
    throw new RangeError(`a certificate's time is a whole Unix second from 0 to ${LAST_SECOND}, not ${seconds}`);
  }
  // toISOString writes YYYY-MM-DDTHH:MM:SS.sssZ for every year this admits.
  const iso = new Date(seconds * 1000).toISOString();
  const year = Number(iso.slice(0, 4));
  const rest = `${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return year < 2050
    ? der(UTC_TIME, utf8(`${iso.slice(2, 4)}${rest}`))
    : der(GENERALIZED_TIME, utf8(`${iso.slice(0, 4)}${rest}`));
}

/**
 * @param {string} id
 * @param {Uint8Array} value
 */
function extension(id, value) {
  return der(SEQUENCE, oid(id), der(OCTET_STRING, value));
}

/**
 * A DER element (X.690 §8.1): its tag, its length in the definite form, and
 * its contents.
 *
 * @param {number} tag
 * @param {...Uint8Array} contents
 * @returns {Uint8Array<ArrayBuffer>}
 */
function der(tag, ...contents) {
  const body = concat(contents);
  return concat([new Uint8Array([tag]), length(body.length), body]);
}

/**
 * A definite length (X.690 §8.1.3): one octet below 128, else the long form.
 *
 * @param {number} n
 */
function length(n) {
  if (n < 0x80) return new Uint8Array([n]);
  /** @type {number[]} */
  const octets = [];
  for (let rest = n; rest > 0; rest = Math.floor(rest / 256)) octets.unshift(rest % 256);
  return new Uint8Array([0x80 | octets.length, ...octets]);
}

/**
 * A nonnegative INTEGER in its fewest octets (X.690 §8.3), with a leading 0
 * where the top bit is set.
 *
 * @param {number} n
 */
function integer(n) {
  /** @type {number[]} */
  const octets = [];
  for (let rest = n; rest > 0; rest = Math.floor(rest / 256)) octets.unshift(rest % 256);
  if (octets.length === 0 || ((octets[0] ?? 0) & 0x80) !== 0) octets.unshift(0);
  return der(INTEGER, new Uint8Array(octets));
}

/**
 * An OBJECT IDENTIFIER (X.690 §8.19): the first two arcs in one octet, each
 * other in base 128.
 *
 * @param {string} text
 */
function oid(text) {
  const [first = 0, second = 0, ...rest] = text.split(".").map(Number);
  /** @type {number[]} */
  const octets = [];
  for (const arc of [first * 40 + second, ...rest]) {
    const digits = [arc % 128];
    for (let high = Math.floor(arc / 128); high > 0; high = Math.floor(high / 128)) digits.unshift(0x80 | (high % 128));
    octets.push(...digits);
  }
  return der(OBJECT_ID, new Uint8Array(octets));
}

/** @param {string} text */
function utf8(text) {
  return new TextEncoder().encode(text);
}

/**
 * @param {readonly Uint8Array[]} parts
 * @returns {Uint8Array<ArrayBuffer>}
 */
function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
