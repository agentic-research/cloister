// The gateway's one base64 codec (src/wire/base64.ts). The writers are held to
// RFC 4648 §10's vectors; the readers to what the readers they replaced read,
// which is what `atob` reads under each.

import { describe, expect, it } from "vitest";
import {
  base64Decode,
  base64Encode,
  base64ToBase64Url,
  base64UrlDecode,
  base64UrlEncode,
} from "../../src/wire/base64.ts";

const text = (s: string) => new TextEncoder().encode(s);

/** What `f` throws, or undefined when it returns. */
function thrownBy(f: () => unknown): unknown {
  try {
    f();
  } catch (error) {
    return error;
  }
  return undefined;
}

// RFC 4648 §10.
const VECTORS: readonly (readonly [string, string])[] = [
  ["", ""],
  ["f", "Zg=="],
  ["fo", "Zm8="],
  ["foo", "Zm9v"],
  ["foob", "Zm9vYg=="],
  ["fooba", "Zm9vYmE="],
  ["foobar", "Zm9vYmFy"],
];

describe("the writers", () => {
  it("write RFC 4648 §10's vectors, base64 padded and base64url without its padding", () => {
    for (const [plain, encoded] of VECTORS) {
      expect(base64Encode(text(plain))).toBe(encoded);
      expect(base64UrlEncode(text(plain))).toBe(encoded.replace(/=+$/, ""));
    }
  });

  it("write the two characters the alphabets differ in", () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0xbf]);
    expect(base64Encode(bytes)).toBe("+/+/");
    expect(base64UrlEncode(bytes)).toBe("-_-_");
    expect(base64UrlEncode(new Uint8Array([0xfb, 0xff]))).toBe("-_8");
  });

  it("base64ToBase64Url writes base64 text in the url alphabet and drops its padding, reading nothing", () => {
    expect(base64ToBase64Url("+/8=")).toBe("-_8");
    expect(base64ToBase64Url("Zg==")).toBe("Zg");
    expect(base64ToBase64Url("not base64!")).toBe("not base64!");
  });
});

describe("base64Decode reads what atob reads", () => {
  it("reads RFC 4648 §10's vectors, with their padding or without it", () => {
    for (const [plain, encoded] of VECTORS) {
      expect(base64Decode(encoded)).toEqual(text(plain));
      expect(base64Decode(encoded.replace(/=+$/, ""))).toEqual(text(plain));
    }
  });

  it("skips ASCII whitespace", () => {
    expect(base64Decode(" Zm8=\n")).toEqual(text("fo"));
  });

  it("refuses the url alphabet, and a length no bytes have", () => {
    for (const refused of ["-_8", "Zm9vY", "Zm9v!"]) {
      expect((thrownBy(() => base64Decode(refused)) as DOMException).name).toBe("InvalidCharacterError");
    }
  });
});

describe("base64UrlDecode reads either alphabet, padded or not", () => {
  it("reads RFC 4648 §10's vectors in both alphabets", () => {
    for (const [plain, encoded] of VECTORS) {
      expect(base64UrlDecode(encoded)).toEqual(text(plain));
      expect(base64UrlDecode(base64ToBase64Url(encoded))).toEqual(text(plain));
    }
  });

  it("reads the two characters the alphabets differ in from either", () => {
    for (const encoded of ["-_8", "+/8=", "-_8=", "+/8"]) {
      expect(base64UrlDecode(encoded)).toEqual(new Uint8Array([0xfb, 0xff]));
    }
  });

  it("refuses text in neither alphabet, and a length no bytes have", () => {
    for (const refused of ["Zm9vY", "Zm9v!", "Zm9v%"]) {
      expect((thrownBy(() => base64UrlDecode(refused)) as DOMException).name).toBe("InvalidCharacterError");
    }
  });
});

it("each reader gives back the bytes its writer wrote, at every length up to 64", () => {
  for (let length = 0; length <= 64; length++) {
    const bytes = crypto.getRandomValues(new Uint8Array(length));
    expect(base64Decode(base64Encode(bytes))).toEqual(bytes);
    expect(base64UrlDecode(base64UrlEncode(bytes))).toEqual(bytes);
    expect(base64UrlEncode(bytes)).toBe(base64ToBase64Url(base64Encode(bytes)));
  }
});
