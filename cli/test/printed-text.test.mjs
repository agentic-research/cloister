// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A value written where a person or a shell reads it (cli/lib/printed-text.mjs):
// `sh` reads a shell word back as the value it was written from, and text of
// someone else's holds nothing a terminal acts on.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { parse as parseToml } from "smol-toml";

import { asciiText, printedLine, shellWord } from "../lib/printed-text.mjs";

test("shellWord leaves a plain word alone and quotes anything else, as shlex.quote does", () => {
  for (const plain of ["kind-cloister", "/tmp/out/k8s/apply.sh", "a_b.c", "@%+=:,./-", "x=1"]) assert.equal(shellWord(plain), plain);
  assert.equal(shellWord(""), "''");
  assert.equal(shellWord("a b"), "'a b'");
  assert.equal(shellWord("it's"), "'it'\\''s'");
  assert.equal(shellWord("$HOME"), "'$HOME'");
  assert.throws(() => shellWord("a\0b"), /holds a NUL character, which no command argument can/);
  assert.throws(() => shellWord(1), TypeError);
});

/** Each of `values`, written as a shell word and read back by `sh`. */
function throughShell(values) {
  const r = spawnSync("sh", ["-c", `printf '%s\\0' ${values.map(shellWord).join(" ")}`], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split("\0").slice(0, -1);
}

test("every shell word is read back by sh as the value it was written from", () => {
  const tricky = [
    "", " ", "plain", "a b", "it's", "'", "''", "\"q\"", "$HOME", "${HOME}", "`id`", "$(id)", "a\nb", "\ttab",
    "back\\slash", "*", "?", "[a]", "~", "#x", "a;b", "a&b", "a|b", "<x>", "{a,b}", "!", "-n", "--", "é", "日本",
    "\u2028", "trailing\n", "\r",
  ];
  assert.deepEqual(throughShell(tricky), tricky);
  // And many more, from a fixed seed: printable ASCII, the shell's own
  // characters, line breaks and letters outside ASCII.
  const alphabet = [..."ab Z09-_./'\"\\$`!*?[]{}()<>|&;#~=%@:,\n\t\r"].concat(["é", "日", "\u2028", "😀"]);
  let seed = 20261208;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  const generated = Array.from({ length: 300 }, () => Array.from({ length: next() % 13 }, () => alphabet[next() % alphabet.length]).join(""));
  assert.deepEqual(throughShell(generated), generated);
});

test("asciiText writes what is not printable ASCII as its escape, and leaves the rest as it is", () => {
  const printable = Array.from({ length: 0x7f - 0x20 }, (_, i) => String.fromCharCode(0x20 + i)).join("");
  assert.equal(asciiText(printable), printable);
  assert.equal(asciiText(""), "");
  // Line ends, a terminal's escape (C0 and C1), a bidi control, a letter and a pair.
  assert.equal(asciiText("a\r\nb\t\u001b[2J\u007f\u009b\u202e\u2028é😀"), "a\\u000d\\u000ab\\u0009\\u001b[2J\\u007f\\u009b\\u202e\\u2028\\u00e9\\ud83d\\ude00");
  // Every other unit, a lone surrogate included, is one escape.
  for (let unit = 0; unit <= 0xffff; unit += 1) {
    const text = asciiText(String.fromCharCode(unit));
    if (unit >= 0x20 && unit <= 0x7e) assert.equal(text, String.fromCharCode(unit));
    else assert.equal(text, `\\u${unit.toString(16).padStart(4, "0")}`);
  }
});

test("printedLine writes a control character and a line's end as its escape, and leaves the rest as it is", () => {
  assert.equal(printedLine("a → é😀\r\nb\t\u001b[2J\u007f\u009b\u2028\u2029"), "a → é😀\\u000d\\u000ab\\u0009\\u001b[2J\\u007f\\u009b\\u2028\\u2029");
  for (let unit = 0; unit <= 0xffff; unit += 1) {
    const text = String.fromCharCode(unit);
    const acted = unit < 0x20 || (unit >= 0x7f && unit <= 0x9f) || unit === 0x2028 || unit === 0x2029;
    assert.equal(printedLine(text), acted ? `\\u${unit.toString(16).padStart(4, "0")}` : text);
  }
});

test("a string in a line of JSON or of TOML reads back the same through printedLine", () => {
  for (const text of ["\u009b2J", "a\\\u0085\"b", "\n\u2028\\u2028", "\u007f"]) {
    const line = printedLine(JSON.stringify(text));
    assert.equal(JSON.parse(line), text);
    assert.equal(parseToml(`text = ${line}`).text, text);
  }
});
