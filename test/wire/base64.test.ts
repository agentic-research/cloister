// The gateway's one base64 codec (src/wire/base64.ts). The writers are held to
// RFC 4648 §10's vectors; the readers to what `atob` reads, in one alphabet and
// in either. Both are held to the language's own codec, the module's exit,
// which workerd has and TypeScript 5.9 does not declare, as far as it goes: it
// reads one alphabet a call.

import { describe, expect, it } from "vitest";
import {
  base64Decode,
  base64Encode,
  base64ToBase64Url,
  base64UrlDecode,
  base64UrlEncode,
  canonicalBase64UrlBytes,
} from "../../src/wire/base64.ts";

const text = (s: string) => new TextEncoder().encode(s);

type Alphabet = { alphabet?: "base64" | "base64url" };

/** The language's own codec, which the TypeScript the gate checks with does not declare. */
const native = {
  toBase64: (bytes: Uint8Array, options?: Alphabet & { omitPadding?: boolean }): string =>
    (bytes as Uint8Array & { toBase64(options?: Alphabet & { omitPadding?: boolean }): string }).toBase64(options),
  fromBase64: (encoded: string, options?: Alphabet): Uint8Array =>
    (Uint8Array as typeof Uint8Array & { fromBase64(text: string, options?: Alphabet): Uint8Array }).fromBase64(encoded, options),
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

  it("skips ASCII whitespace in either alphabet, however much there is and wherever it is", () => {
    for (const bytes of [[0xfb], [0xfb, 0xff], [0xfb, 0xff, 0xbf]].map((values) => new Uint8Array(values))) {
      for (const encoded of [base64Encode(bytes), base64UrlEncode(bytes)]) {
        for (const space of ["\n", "\r\n", "\t\f ", "    ", "     "]) {
          for (const written of [`${encoded}${space}`, `${space}${encoded}`, `${encoded[0]}${space}${encoded.slice(1)}`]) {
            expect(base64UrlDecode(written), JSON.stringify(written)).toEqual(bytes);
          }
        }
      }
    }
  });

  it("refuses text in neither alphabet, a length no bytes have, and padding that is neither whole nor left out", () => {
    for (const refused of ["Zm9vY", "Zm9v!", "Zm9v%", "Zg=", "Zm8==", "Zm9v="]) {
      expect((thrownBy(() => base64UrlDecode(refused)) as DOMException)?.name, refused).toBe("InvalidCharacterError");
    }
  });
});

describe("canonicalBase64UrlBytes reads only the one url text of its bytes", () => {
  it("reads RFC 4648 §10's vectors as base64url writes them, with no padding", () => {
    for (const [plain, encoded] of VECTORS) {
      expect(canonicalBase64UrlBytes(encoded.replace(/=+$/, ""))).toEqual(text(plain));
    }
    expect(canonicalBase64UrlBytes("-_8")).toEqual(new Uint8Array([0xfb, 0xff]));
  });

  it("refuses each other text of the same bytes, which base64UrlDecode reads", () => {
    for (const other of ["Zm8=", " Zm8", "Zm8\n", "Z m8", "Zm9", "+/8", "+/8="]) {
      expect(base64UrlDecode(other)).toEqual(other.includes("/") ? new Uint8Array([0xfb, 0xff]) : text("fo"));
      expect(canonicalBase64UrlBytes(other), JSON.stringify(other)).toBeNull();
    }
  });

  it("refuses text in neither alphabet, and a length no bytes have, without throwing", () => {
    // A character in neither alphabet, at lengths that write bytes, where
    // atob throws, and at lengths that write none.
    for (const refused of ["Zm9!", "Zm.", "Z%", "Zm9v!A", "Zm9vY", "Zm9v!", "Zm8==", "A", "AAAAA"]) {
      expect(canonicalBase64UrlBytes(refused), refused).toBeNull();
    }
  });

  it("reads what base64UrlEncode writes, and no text with a stray bit, at every length up to 64", () => {
    for (let length = 0; length <= 64; length++) {
      const bytes = crypto.getRandomValues(new Uint8Array(length));
      const encoded = base64UrlEncode(bytes);
      expect(canonicalBase64UrlBytes(encoded)).toEqual(bytes);
      // A length that is not a multiple of three leaves bits unused in the
      // last character; one set there writes the same bytes another way.
      if (length % 3 === 0) continue;
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      const stray = encoded.slice(0, -1) + alphabet[alphabet.indexOf(encoded.at(-1)!) ^ 1];
      expect(base64UrlDecode(stray)).toEqual(bytes);
      expect(canonicalBase64UrlBytes(stray)).toBeNull();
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

describe("the language's own codec, the module's exit", () => {
  // The writer makes its text a run of 4096 bytes at a time, so each length
  // about a multiple of a run is held to the language's codec, with every
  // byte value at every place in a base64 group.
  it("writes what the writers write about each run boundary, and for megabytes", () => {
    const patterned = (length: number) => Uint8Array.from({ length }, (_, at) => (at * 31 + 7) & 0xff);
    for (const length of [4095, 4096, 4097, 8191, 8192, 8193, 12288, 3 * 4096 + 1, 4 * 1024 * 1024 + 100]) {
      const bytes = patterned(length);
      const written = base64Encode(bytes);
      expect(written === native.toBase64(bytes), `base64 of ${length} bytes`).toBe(true);
      expect(base64UrlEncode(bytes) === native.toBase64(bytes, { alphabet: "base64url", omitPadding: true }), `base64url of ${length} bytes`).toBe(true);
      const read = base64Decode(written);
      expect(read.length).toBe(length);
      expect(read.every((byte, at) => byte === bytes[at]), `the bytes read back, ${length} of them`).toBe(true);
    }
  });

  it("writes a view's own bytes, wherever it starts in its buffer", () => {
    const buffer = Uint8Array.from({ length: 3 * 4096 }, (_, at) => at & 0xff);
    const view = buffer.subarray(5, 5 + 4096 + 7);
    expect(base64Encode(view)).toBe(native.toBase64(view));
    expect(base64Encode(new Uint8Array(0))).toBe("");
  });

  it("writes what the writers write, at every length up to 64", () => {
    for (let length = 0; length <= 64; length++) {
      const bytes = crypto.getRandomValues(new Uint8Array(length));
      expect(native.toBase64(bytes)).toBe(base64Encode(bytes));
      expect(native.toBase64(bytes, { alphabet: "base64url", omitPadding: true })).toBe(base64UrlEncode(bytes));
    }
  });

  it("reads what base64Decode reads, and refuses what it refuses", () => {
    for (const [plain, encoded] of VECTORS) {
      expect(native.fromBase64(encoded)).toEqual(text(plain));
      expect(native.fromBase64(encoded.replace(/=+$/, ""))).toEqual(text(plain));
    }
    expect(native.fromBase64(" Zm8=\n")).toEqual(text("fo"));
    for (const refused of ["-_8", "Zm9vY", "Zm9v!"]) {
      expect(thrownBy(() => native.fromBase64(refused))).toBeInstanceOf(SyntaxError);
    }
  });

  it("reads one alphabet a call, where base64UrlDecode reads either", () => {
    expect(native.fromBase64("-_8", { alphabet: "base64url" })).toEqual(new Uint8Array([0xfb, 0xff]));
    expect(thrownBy(() => native.fromBase64("+/8=", { alphabet: "base64url" }))).toBeInstanceOf(SyntaxError);
    expect(base64UrlDecode("+/8=")).toEqual(new Uint8Array([0xfb, 0xff]));
  });
});
