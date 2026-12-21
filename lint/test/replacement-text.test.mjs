// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:replacement-text (cloister-ca2582). Why the rule holds, on the Node that
// runs it; the forms the rail admits and refuses; and the rail run against the
// real tree, so it cannot pass vacuously.

import { strict as assert } from "node:assert";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { trackedScripts } from "../lib/scripts.mjs";
import { FIX, problems, refusedIn } from "../replacement-text.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const linesOf = (path, ...lines) => refusedIn(path, lines.join("\n")).map((p) => p.line);

test("replacement text is read as a pattern, and a function's result is inserted as it is", () => {
  // Written as literals, as the rail asks: each is the pattern it reads as.
  const re = /(?<n>a)/;
  assert.equal("xay".replace(re, "$$"), "x$y");
  assert.equal("xay".replace(re, "$&"), "xay");
  assert.equal("xay".replace(re, "$`"), "xxy");
  assert.equal("xay".replace(re, "$'"), "xyy");
  assert.equal("xay".replace(re, "$1"), "xay");
  assert.equal("xay".replace(re, "$<n>"), "xay");
  // A string pattern has no groups to name, and the rest are read all the same.
  assert.equal("xay".replaceAll("a", "$&"), "xay");
  assert.equal("xay".replaceAll("a", "$1"), "x$1y");
  for (const text of ["$$", "$&", "$`", "$'", "$1", "$<n>"]) {
    assert.equal("xay".replace(re, () => text), `x${text}y`, text);
    assert.equal("xay".replaceAll(/(?<n>a)/g, () => text), `x${text}y`, text);
    assert.equal("xay".replaceAll("a", () => text), `x${text}y`, text);
  }
});

test("a function, literal text, or a choice between them is written at the call", () => {
  assert.deepEqual(linesOf("x.mjs",
    "s.replace(/a/g, () => value);",
    "s.replace(/a/g, function (m) { return value; });",
    's.replaceAll("a", "b");',
    's.replace(/(a)/, "$1$1");',
    "s.replace(/a/, `b`);",
    's.replace(/a/, flag ? "b" : (() => value));',
    's?.replace(/a/, ("b"));',
    "s.replace(/a/);",
  ), []);
});

test("a replacement that is a value is refused, whatever computes it, and the refusal names the fix", () => {
  const source = [
    "s.replace(/a/, value);",
    "s.replace(/a/, env.HOME ?? home());",
    "s.replaceAll(\"a\", `${value}`);",
    's.replace("a", "b" + value);',
    "s?.replace(/a/, value);",
    's["replace"](/a/, value);',
    's.replace(/a/, flag ? "b" : value);',
    "s.replace(/a/, fn);",
  ].join("\n");
  const found = refusedIn("x.mjs", source);
  assert.deepEqual(found.map((p) => p.line), [1, 2, 3, 4, 5, 6, 7, 8]);
  for (const p of found) assert.ok(p.reason.includes(FIX), p.reason);
  assert.deepEqual(found[1], { line: 2, column: 16, text: "env.HOME ?? home()", reason: `the replacement is a value: ${FIX}` });
});

test("what hides a replacement from the rail is refused", () => {
  assert.deepEqual(linesOf("x.mjs",
    "s.replace(...pair);",
    "s.replace(/a/, ...rest);",
    "String.prototype.replace.call(s, /a/, value);",
    '"".replaceAll.apply(s, args);',
    "const swap = s.replace.bind(s);",
    "re[Symbol.replace](s, value);",
  ), [1, 2, 3, 4, 5, 6]);
});

test("a .ts file is read as TypeScript", () => {
  assert.deepEqual(linesOf("x.ts", "const out: string = s.replace(/a/, value as string);"), [1]);
  assert.deepEqual(linesOf("x.ts", "const out: string = s.replace(/a/, (): string => value);"), []);
});

test("the tree passes: every replacement in a tracked script is written at its call", () => {
  const read = trackedScripts(ROOT);
  assert.ok(read.some((f) => f.endsWith(".mjs")) && read.some((f) => f.endsWith(".ts")), "the rail reads no scripts");
  assert.ok(read.includes("cli/lib/facts/report.mjs") && read.includes("cli/lib/harness/launch.mjs"));
  assert.deepEqual(problems(), []);
});
