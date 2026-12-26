/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// An Ed25519 certificate's bytes (src/wire/certificate.ts): one function
// writes a certificate from its two parts, and a certificate is taken apart
// only where that function, given the parts, writes the same bytes. LLO's
// golden certificate is one of them: test/helpers/lease-cert.test.ts holds
// the parts to it, and test/wire/signet-verify.test.ts the verifier.

import { assert, describe, expect, it } from "vitest";
import { certificate, certificateParts, der } from "../../src/wire/certificate.ts";

/** What follows a certificate's signed part: the algorithm and the BIT STRING's first three octets, then the signature. */
const BETWEEN = 10;
const SIGNATURE = 64;

const bytes = (length: number, first = 0) => Uint8Array.from({ length }, (_, at) => (first + at) & 0xff);

describe("der", () => {
  // X.690 §8.1.3 and §10.1: a length below 128 in its one octet, and any
  // other after an octet that counts the octets it takes, never more than it
  // needs.
  it.each([
    [0, [0x00]],
    [1, [0x01]],
    [127, [0x7f]],
    [128, [0x81, 0x80]],
    [255, [0x81, 0xff]],
    [256, [0x82, 0x01, 0x00]],
    [65_535, [0x82, 0xff, 0xff]],
    [65_536, [0x83, 0x01, 0x00, 0x00]],
  ])("writes contents of %i octets after their tag and a length in the fewest octets", (length, octets) => {
    const contents = bytes(length);
    expect(der(0x30, contents)).toEqual(Uint8Array.of(0x30, ...octets, ...contents));
  });

  it("writes the contents it is given one after another", () => {
    expect(der(0x04, bytes(2, 1), new Uint8Array(0), bytes(3, 7))).toEqual(Uint8Array.of(0x04, 5, 1, 2, 7, 8, 9));
  });
});

describe("certificateParts", () => {
  // The lengths on either side of each one that takes an octet more to write.
  it.each([53, 54, 181, 182, 65_461, 65_462])("gives back what a certificate was made of, its signed part %i bytes", (length) => {
    const [signed, signature] = [bytes(length, 3), bytes(SIGNATURE, 100)];
    expect(certificateParts(certificate(signed, signature))).toEqual({ signed, signature });
  });

  it("refuses a certificate with any bit changed outside its two parts, and reads one inside them as that part", () => {
    const made = certificate(bytes(180, 3), bytes(SIGNATURE, 100));
    const header = made.length - (180 + BETWEEN + SIGNATURE);
    for (let at = 0; at < made.length; at++) {
      const inside = (at >= header && at < header + 180) || at >= made.length - SIGNATURE;
      for (let bit = 0; bit < 8; bit++) {
        const changed = made.slice();
        changed[at]! ^= 1 << bit;
        const parts = certificateParts(changed);
        if (inside) {
          assert(parts !== undefined, `bit ${bit} of byte ${at} is a part's`);
          expect(certificate(parts.signed, parts.signature)).toEqual(changed);
        } else {
          expect(parts, `bit ${bit} of byte ${at}`).toBeUndefined();
        }
      }
    }
  });

  it("refuses a certificate cut short at any length, and one with a byte after it", () => {
    const made = certificate(bytes(180, 3), bytes(SIGNATURE, 100));
    for (let length = 0; length < made.length; length++) {
      expect(certificateParts(made.subarray(0, length)), `its first ${length} bytes`).toBeUndefined();
    }
    expect(certificateParts(Uint8Array.of(...made, 0))).toBeUndefined();
  });

  it("refuses a certificate whose signature is not 64 bytes", () => {
    for (const length of [0, 63, 65, 128]) {
      expect(certificateParts(certificate(bytes(180), bytes(length))), `${length} bytes`).toBeUndefined();
    }
  });
});
