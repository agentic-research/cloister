// The one reader of an Ed25519 public key's text (src/wire/public-key.ts):
// what it reads, and what it says of text that writes no key.

import { describe, expect, it } from "vitest";
import { base64Encode, base64UrlEncode } from "../../src/wire/base64.ts";
import { ed25519PublicKeyBytes } from "../../src/wire/public-key.ts";

/** 32 bytes whose base64 holds `+` and `/`, so the two alphabets write them differently. */
const KEY = new Uint8Array(32).fill(0xfb);

describe("ed25519PublicKeyBytes", () => {
  it("reads the key's 32 bytes from base64 or base64url, padded or not, whitespace and all", () => {
    const standard = base64Encode(KEY);
    const url = base64UrlEncode(KEY);
    const texts = [standard, standard.replace(/=+$/, () => ""), url, `${url}=`];
    expect(new Set(texts).size).toBe(4);
    for (const text of texts) {
      for (const written of [text, `${text}\n`, `  ${text}`, `${text.slice(0, 9)}\r\n\t${text.slice(9)}`]) {
        expect(ed25519PublicKeyBytes(written, "the key"), JSON.stringify(written)).toEqual(KEY);
      }
    }
  });

  it("throws, saying why of the key as it is called and never its text, on text that writes no key", () => {
    const notBase64 = "is not base64 (RFC 4648 §4 or §5)";
    const ofLength = (n: number) => `is ${n} bytes, and an Ed25519 public key is 32`;
    const cases: Array<[string, string]> = [
      ["not!base64", notBase64],
      ["ed25519:AAAA", notBase64],
      [`${base64Encode(KEY)}=`, notBase64],
      ["", ofLength(0)],
      [base64Encode(KEY.subarray(0, 31)), ofLength(31)],
      [base64Encode(new Uint8Array(33)), ofLength(33)],
      ["ab".repeat(32), ofLength(48)], // the key in hex
    ];
    for (const name of ["SOME_SETTING", "the key signet answers with"]) {
      for (const [text, why] of cases) {
        expect(() => ed25519PublicKeyBytes(text, name), text).toThrow(new RangeError(`${name} ${why}`));
      }
    }
  });
});
