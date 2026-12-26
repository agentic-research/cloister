// SPDX-License-Identifier: AGPL-3.0-or-later
//
// certificate — an X.509 certificate signed with Ed25519, as bytes: the part
// its authority signs, the algorithm, and the signature (RFC 5280 §4.1, RFC
// 8410 §3).
//
// DER writes a value one way (X.690 §10), so the two parts make one
// certificate, the one `certificate` writes. A run's authority writes its
// certificates with it (cli/lib/harness/lease-certificate.mjs), and the
// gateway's verifier takes a certificate apart by it (`certificateParts`), so
// one it admits is, byte for byte, the one its authority made (ADR-0007,
// amended 2026-12-26).

const BIT_STRING = 0x03;
const SEQUENCE = 0x30;

/** Ed25519's AlgorithmIdentifier: 1.3.101.112, and no parameters (RFC 8410 §3). */
export const ED25519_ALGORITHM: Uint8Array = Uint8Array.of(0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70);

/** The length of an Ed25519 signature, in bytes (RFC 8032 §5.1.6). */
const SIGNATURE_BYTES = 64;

/** What follows the signed part: the algorithm, and a BIT STRING's tag, length and count of unused bits before the signature. */
const AFTER_SIGNED = ED25519_ALGORITHM.length + 3 + SIGNATURE_BYTES;

/** A DER element (X.690 §8.1): its tag, its length in the fewest octets (§10.1), and its contents. */
export function der(tag: number, ...contents: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const length = contents.reduce((sum, each) => sum + each.length, 0);
  const octets: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 0x100)) octets.unshift(rest % 0x100);
  const header = length < 0x80 ? [tag, length] : [tag, 0x80 | octets.length, ...octets];

  const element = new Uint8Array(header.length + length);
  element.set(header);
  let at = header.length;
  for (const each of contents) {
    element.set(each, at);
    at += each.length;
  }
  return element;
}

/** The certificate of `signed`, the TBSCertificate its authority signed, and that signature. */
export function certificate(signed: Uint8Array, signature: Uint8Array): Uint8Array<ArrayBuffer> {
  return der(SEQUENCE, signed, ED25519_ALGORITHM, der(BIT_STRING, Uint8Array.of(0), signature));
}

/**
 * What the authority of the certificate `bytes` signed, and its signature,
 * each as it stands there. Undefined where `bytes` is anything but the
 * certificate those two make.
 */
export function certificateParts(bytes: Uint8Array): { signed: Uint8Array; signature: Uint8Array } | undefined {
  // A length below 128 is its one octet, and a longer one's first octet says
  // how many follow (X.690 §8.1.3). Whether it is DER's, the comparison says.
  const first = bytes[1] ?? 0;
  const start = first < 0x80 ? 2 : 2 + (first & 0x7f);
  const signed = bytes.subarray(start, -AFTER_SIGNED);
  const signature = bytes.subarray(-SIGNATURE_BYTES);

  const made = certificate(signed, signature);
  return bytes.length === made.length && bytes.every((byte, at) => byte === made[at])
    ? { signed, signature }
    : undefined;
}
