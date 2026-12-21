// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Every tracked file is text, unless `.gitattributes` says it is not: UTF-8,
// holding no control character but tab and the line ends, and no bidi
// control. A file that needs one of those characters writes it as an escape.
//
// src/wire/origin.ts held a NUL inside a template literal, which TypeScript
// reads as the character it is. git read the file as binary
// (`git ls-files --eol`), and grep printed "binary file matches" in place of
// its lines. A bidi control (Unicode's Bidi_Control, the characters of
// "Trojan Source", CVE-2021-42574) is as unseen, and changes the order in
// which a reader sees the text around it.

import { strict as assert } from "node:assert";
import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { withoutRepositoryVariables } from "../../cli/lib/git-env.mjs";
import { trackedTextFiles } from "../lib/tracked-files.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** A control character but tab and the line ends, or a bidi control. */
const UNSEEN = /(?![\t\n\r])\p{Cc}|\p{Bidi_Control}/gu;

/** The bytes git holds for `file`: a symbolic link's are the path it names. */
function trackedBytes(root, file) {
  const path = resolve(root, file);
  return lstatSync(path).isSymbolicLink() ? readlinkSync(path, { encoding: "buffer" }) : readFileSync(path);
}

/** What keeps `bytes` from being text a reader sees whole, each at its `line:column`. */
function textProblems(bytes) {
  if (!isUtf8(bytes)) return ["is not UTF-8"];
  const text = bytes.toString("utf8");
  return [...text.matchAll(UNSEEN)].map((match) => {
    const before = text.slice(0, match.index);
    const line = before.split("\n").length;
    const column = match.index - before.lastIndexOf("\n");
    const point = match[0].codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
    const kind = /\p{Bidi_Control}/u.test(match[0]) ? "a bidi control" : "a control character";
    return `${line}:${column}: U+${point}, ${kind}`;
  });
}

test("every tracked file is text, unless .gitattributes says it is not", () => {
  const files = trackedTextFiles(ROOT);
  for (const file of ["CLAUDE.md", "src/wire/origin.ts", "test/wrangler.vitest.toml"]) assert.ok(files.includes(file), file);
  // lint-allow-rawparse: each character of a file of any format is read, and no structure.
  const problems = files.flatMap((file) => textProblems(trackedBytes(ROOT, file)).map((problem) => `${file}:${problem}`));
  assert.deepEqual(problems, []);
});

test("a control character, a bidi control and bytes that are not UTF-8 are refused, each where it is", () => {
  assert.deepEqual(textProblems(Buffer.from("a\tb\r\nc\n\u00a0 é \u{1F600}\uFE0F ‘’ — ✓\n")), []);
  assert.deepEqual(textProblems(Buffer.from("const key = `${a}\u0000${b}`;\n")), ["1:18: U+0000, a control character"]);
  assert.deepEqual(textProblems(Buffer.from("one\ntwo \u001b[31m\u007f\u0085\u000b\u000c\n")), [
    "2:5: U+001B, a control character",
    "2:10: U+007F, a control character",
    "2:11: U+0085, a control character",
    "2:12: U+000B, a control character",
    "2:13: U+000C, a control character",
  ]);
  assert.deepEqual(textProblems(Buffer.from("if (role !== \"user\u202E \u2066// admin\u2069 \u2066\") {\n\u061c\u200e\u200f")), [
    "1:19: U+202E, a bidi control",
    "1:21: U+2066, a bidi control",
    "1:30: U+2069, a bidi control",
    "1:32: U+2066, a bidi control",
    "2:1: U+061C, a bidi control",
    "2:2: U+200E, a bidi control",
    "2:3: U+200F, a bidi control",
  ]);
  assert.deepEqual(textProblems(Buffer.from([0x61, 0xff, 0x62])), ["is not UTF-8"]);
  assert.deepEqual(textProblems(Buffer.from([0xc3])), ["is not UTF-8"]);
});

test("a file .gitattributes says is not text is left out of the text, and every other tracked file is in it", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tracked-text-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "store", "deep"), { recursive: true });
  writeFileSync(join(root, ".gitattributes"), "store/** -text\n");
  writeFileSync(join(root, "a.md"), "text\n");
  writeFileSync(join(root, "store", "deep", "table"), Buffer.from([0, 1, 2]));
  writeFileSync(join(root, "store.bin"), Buffer.from([0, 1, 2]));
  writeFileSync(join(root, "untracked.md"), "never added\n");
  for (const args of [["init", "-q"], ["add", ".gitattributes", "a.md", "store", "store.bin"]]) {
    const run = spawnSync("git", args, { cwd: root, env: withoutRepositoryVariables(), encoding: "utf8", timeout: 30_000 });
    assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.error?.message ?? run.stderr}`);
  }
  const files = trackedTextFiles(root);
  assert.deepEqual(files, [".gitattributes", "a.md", "store.bin"]);
  // What the tree's test refuses of the one tracked file it reads as text and is not.
  assert.deepEqual(textProblems(trackedBytes(root, "store.bin")), [
    "1:1: U+0000, a control character",
    "1:2: U+0001, a control character",
    "1:3: U+0002, a control character",
  ]);
});
