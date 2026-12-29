import { describe, expect, it } from "vitest";
import { utf8Text } from "../../src/wire/utf8.ts";

const octets = (...values: number[]) => new Uint8Array(values);

describe("utf8Text", () => {
  it.each([
    ["the empty text",               ""],
    ["one byte a character",         "rosary"],
    ["two, three and four",          "é € 😀"],
    ["a byte order mark alone",      "\uFEFF"],
    ["a byte order mark before it",  "\uFEFFrosary"],
    ["a byte order mark within it",  "ros\uFEFFary"],
    ["a NUL",                        "a\u0000b"],
  ])("reads what was encoded: %s", (_what, text) => {
    expect(utf8Text(new TextEncoder().encode(text))).toBe(text);
  });

  it.each([
    ["an octet UTF-8 has no use for",      octets(0x61, 0xFF)],
    ["a character cut off",                octets(0x61, 0xE2, 0x82)],
    ["a character in more octets than its own", octets(0xC0, 0x80)],
    ["a surrogate",                        octets(0xED, 0xA0, 0x80)],
    ["what is past the last character",    octets(0xF4, 0x90, 0x80, 0x80)],
  ])("refuses %s, and reads the next text as it is", (_what, bytes) => {
    expect(() => utf8Text(bytes)).toThrow(TypeError);
    expect(utf8Text(octets(0x61))).toBe("a");
  });

  it("reads the bytes it is given, and none of the buffer around them", () => {
    expect(utf8Text(new TextEncoder().encode("a rosary").subarray(2))).toBe("rosary");
  });
});
