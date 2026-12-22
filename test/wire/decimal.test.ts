// The gateway's reading of a decimal integer (src/wire/decimal.ts): the one
// text `String` writes of a safe integer, and no other.

import { describe, expect, it } from "vitest";
import { canonicalDecimalValue } from "../../src/wire/decimal.ts";

describe("canonicalDecimalValue", () => {
  it("reads the text String writes of a safe integer", () => {
    for (const value of [0, 1, 9, 10, 1_700_000_000_000, Number.MAX_SAFE_INTEGER]) {
      expect(canonicalDecimalValue(String(value))).toBe(value);
    }
  });

  it("refuses every other text of a number, which Number.parseInt or Number reads", () => {
    for (const other of [
      "", "00", "01", "+1", "-1", "-0", "1.0", "1.", ".5", "1e3", "1E3", " 1", "1 ", "\t1", "1\n",
      "0x10", "0b1", "0o7", "1_000", "1,000", "1abc", "Infinity", "NaN",
      "\u0661",  // ARABIC-INDIC DIGIT ONE
      "\uff11",  // FULLWIDTH DIGIT ONE
    ]) {
      expect(canonicalDecimalValue(other), JSON.stringify(other)).toBeNull();
    }
  });

  it("refuses a value past Number.MAX_SAFE_INTEGER, which no number holds exactly", () => {
    expect(canonicalDecimalValue("9007199254740992")).toBeNull();
    expect(canonicalDecimalValue("9007199254740993")).toBeNull();
    expect(canonicalDecimalValue("1".repeat(400))).toBeNull();
  });

  it("reads back every safe integer it is given the text of", () => {
    for (let i = 0; i < 1000; i++) {
      const value = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
      expect(canonicalDecimalValue(String(value))).toBe(value);
    }
  });
});
