// The gateway's one hex codec (src/wire/hex.ts). The writer is held to RFC 4648
// §10's base16 vectors, in lower case, and both directions to the language's
// own codec, the module's exit, which workerd has and TypeScript 5.9 does not
// declare.

import { describe, expect, it } from "vitest";
import { hexDecode, hexEncode } from "../../src/wire/hex.ts";

const text = (s: string) => new TextEncoder().encode(s);

/** The language's own codec, which the TypeScript the gate checks with does not declare. */
const native = {
  toHex: (bytes: Uint8Array): string => (bytes as Uint8Array & { toHex(): string }).toHex(),
  fromHex: (hex: string): Uint8Array =>
    (Uint8Array as typeof Uint8Array & { fromHex(text: string): Uint8Array }).fromHex(hex),
};

/** What `f` throws, or undefined when it returns. */
function thrownBy(f: () => unknown): unknown {
  try {
    f();
  } catch (error) {
    return error;
  }
  return undefined;
}

// RFC 4648 §10, which writes base16 in upper case.
const VECTORS: readonly (readonly [string, string])[] = [
  ["", ""],
  ["f", "66"],
  ["fo", "666F"],
  ["foo", "666F6F"],
  ["foob", "666F6F62"],
  ["fooba", "666F6F6261"],
  ["foobar", "666F6F626172"],
];

describe("hexEncode", () => {
  it("writes RFC 4648 §10's vectors in lower case", () => {
    for (const [plain, encoded] of VECTORS) expect(hexEncode(text(plain))).toBe(encoded.toLowerCase());
  });

  it("writes two digits for every byte", () => {
    const every = Uint8Array.from({ length: 256 }, (_, i) => i);
    const hex = hexEncode(every);
    expect(hex).toHaveLength(512);
    expect(hex.slice(0, 6)).toBe("000102");
    expect(hex.slice(-4)).toBe("feff");
  });
});

describe("hexDecode", () => {
  it("reads RFC 4648 §10's vectors in either case", () => {
    for (const [plain, encoded] of VECTORS) {
      expect(hexDecode(encoded)).toEqual(text(plain));
      expect(hexDecode(encoded.toLowerCase())).toEqual(text(plain));
    }
  });

  it("refuses text of odd length, and a character that is not a hex digit, as a SyntaxError that leaves the text out", () => {
    for (const refused of ["6", "666", "6g", "0x66", "66 6f", " 66", "66\n", "+6"]) {
      const error = thrownBy(() => hexDecode(refused));
      expect(error).toBeInstanceOf(SyntaxError);
      expect((error as SyntaxError).message).not.toContain(refused);
    }
  });
});

describe("the language's own codec, the module's exit", () => {
  it("writes what hexEncode writes, at every length up to 64 and for every byte", () => {
    const every = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(native.toHex(every)).toBe(hexEncode(every));
    for (let length = 0; length <= 64; length++) {
      const bytes = crypto.getRandomValues(new Uint8Array(length));
      expect(native.toHex(bytes)).toBe(hexEncode(bytes));
    }
  });

  it("reads what hexDecode reads, and refuses what it refuses", () => {
    for (const [, encoded] of VECTORS) {
      expect(native.fromHex(encoded)).toEqual(hexDecode(encoded));
      expect(native.fromHex(encoded.toLowerCase())).toEqual(hexDecode(encoded.toLowerCase()));
    }
    for (const refused of ["6", "666", "6g", "0x66", "66 6f", " 66", "66\n", "+6"]) {
      expect(thrownBy(() => native.fromHex(refused))).toBeInstanceOf(SyntaxError);
    }
  });
});

it("hexDecode gives back the bytes hexEncode wrote, at every length up to 64", () => {
  for (let length = 0; length <= 64; length++) {
    const bytes = crypto.getRandomValues(new Uint8Array(length));
    expect(hexDecode(hexEncode(bytes))).toEqual(bytes);
  }
});
