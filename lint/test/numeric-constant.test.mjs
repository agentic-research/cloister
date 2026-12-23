// SPDX-License-Identifier: AGPL-3.0-or-later
//
// numericConstant reads a constant another repository declares by its syntax,
// evaluating only arithmetic on numerals, and refuses anything else by saying
// where.

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { ConstantReadError, numericConstant } from "../lib/numeric-constant.mjs";

const read = (text) => numericConstant(text, { name: "X", fileName: "f.ts" });

/** What reading `text` refuses, which must be a ConstantReadError. */
function refused(text) {
  try {
    read(text);
  } catch (error) {
    assert.ok(error instanceof ConstantReadError, String(error));
    return error.message;
  }
  return assert.fail(`read ${JSON.stringify(text)} without refusing it`);
}

test("arithmetic on numerals is read with each numeral as TypeScript writes its value", () => {
  assert.equal(read("export const X = 5 * 60 * 1000;"), 300_000);
  assert.equal(read("const X = 300_000;"), 300_000);
  assert.equal(read("const X = 0x10 + 0b11 + 0o7;"), 26);
  assert.equal(read("const X = 1e3 / 4;"), 250);
  assert.equal(read("const X = -(1 + 2) * +3 - 4;"), -13);
  assert.equal(read("const X: number = 2;"), 2);
});

test("the one top-level const of the name is read, whatever else the file declares", () => {
  assert.equal(read("const Y = 1;\nfunction f() { const X = 9; return X; }\nexport const X = 7;\nlet Z = X;\n"), 7);
});

test("a file that does not declare the name once as a top-level const is refused", () => {
  assert.equal(refused("const Y = 1;"), "f.ts declares no top-level const X");
  assert.equal(refused("function f() { const X = 1; return X; }"), "f.ts declares no top-level const X");
  assert.equal(refused("let X = 1;"), "f.ts declares no top-level const X");
  assert.equal(refused("const X = 1;\nconst X = 2;"), "f.ts declares 2 top-level const X");
  assert.equal(refused("declare const X: number;"), "f.ts:1: X has no initializer");
});

test("an initializer that is not arithmetic on numerals is refused, saying where and what", () => {
  assert.equal(refused("const MINUTE = 60_000;\nconst X = 5 * MINUTE;"), "f.ts:2: MINUTE is not arithmetic on numerals");
  assert.equal(refused("const X = minutes(5);"), "f.ts:1: minutes(5) is not arithmetic on numerals");
  assert.equal(refused("const X = 300_000 as const;"), "f.ts:1: 300_000 as const is not arithmetic on numerals");
  assert.equal(refused("const X = `300000`;"), "f.ts:1: `300000` is not arithmetic on numerals");
  assert.equal(refused("const X = 300_000n;"), "f.ts:1: 300_000n is not arithmetic on numerals");
  assert.equal(refused("const X = 2 ** 10;"), "f.ts:1: 2 ** 10 is not arithmetic on numerals");
  assert.equal(refused("const X = 7 % 3;"), "f.ts:1: 7 % 3 is not arithmetic on numerals");
});

test("an initializer that comes to no finite number is refused", () => {
  assert.equal(refused("const X = 1 / 0;"), "f.ts:1: X comes to Infinity, which is no finite number");
  assert.equal(refused("const X = 0 / 0;"), "f.ts:1: X comes to NaN, which is no finite number");
});
