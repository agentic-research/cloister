// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `bodyText` (src/wire/body-text.ts) reads a body as workerd's `Body.text()`
// reads it. The lease-gated routes that read a body's text read it from the
// bytes the lease verified, and read the text they read from `request.text()`.

import { describe, expect, it } from "vitest";
import { bodyText } from "../../src/wire/body-text.ts";

const ascii = (text: string) => [...new TextEncoder().encode(text)];

const BODIES: Array<[name: string, bytes: number[]]> = [
  ["an empty body", []],
  ["ASCII", ascii('{"a":1}')],
  ["a leading byte order mark", [0xEF, 0xBB, 0xBF, ...ascii("{}")]],
  ["a byte order mark alone", [0xEF, 0xBB, 0xBF]],
  ["two leading byte order marks", [0xEF, 0xBB, 0xBF, 0xEF, 0xBB, 0xBF]],
  ["a byte order mark after the first character", [0x7B, 0xEF, 0xBB, 0xBF, 0x7D]],
  ["a byte UTF-8 does not read", [0x7B, 0xFF, 0x7D]],
  ["a sequence cut short", [0x7B, 0xE2, 0x82]],
  ["an overlong encoding", [0xC0, 0x80]],
  ["an encoded surrogate", [0xED, 0xA0, 0x80]],
  ["a character of four bytes", [0xF0, 0x9F, 0x98, 0x80]],
  ["a gzip header", [0x1F, 0x8B, 0x08, 0x00, 0xFF, 0xFE]],
];

describe("bodyText", () => {
  for (const [name, bytes] of BODIES) {
    it(`reads ${name} as workerd's Body.text() reads it`, async () => {
      const body = new Uint8Array(bytes);
      const read = await new Request("https://gateway.test/", { method: "POST", body }).text();
      expect(bodyText(body)).toBe(read);
    });
  }

  it("keeps a leading byte order mark, which TextDecoder's default drops", () => {
    const body = new Uint8Array([0xEF, 0xBB, 0xBF, ...ascii("{}")]);
    expect(bodyText(body)).toBe("\uFEFF{}");
    expect(new TextDecoder().decode(body)).toBe("{}");
  });
});
