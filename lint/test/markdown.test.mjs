// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/lib/markdown.mjs: what of a Markdown document is prose, a code span or a
// table's cell, and the line each is on.
//
// Run with: node --test lint/test/markdown.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { codeBlocks, readMarkdown, textOf } from "../lib/markdown.mjs";
import { trackedTextFiles } from "../lib/tracked-files.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Each passage of a document as [line, headings, text]. */
const passagesOf = (...lines) => readMarkdown(lines.join("\n")).passages.map(({ line, under, pieces }) => [line, under.join(" / "), textOf(pieces)]);
/** The pieces of a document's one passage, a strong one marked. */
const piecesOf = (text) => {
  const { passages } = readMarkdown(text);
  assert.equal(passages.length, 1, text);
  return passages[0].pieces.map(({ kind, text: held, strong }) => (strong ? [kind, held, "strong"] : [kind, held]));
};

test("a document's code blocks of one language are read in order, one in a list among them, and no other's", () => {
  const text = [
    "# T", "", "```toml", "a = 1", "", "b = '`c`'", "```", "", "```sh", "task lint", "```", "",
    "- item", "", "  ```toml", "  d = 2", "  ```", "", "    e = 3", "", "~~~toml", "f = 4", "~~~", "",
  ].join("\n");
  assert.deepEqual(codeBlocks(text, "toml"), ["a = 1\n\nb = '`c`'", "d = 2", "f = 4"]);
  assert.deepEqual(codeBlocks(text, "sh"), ["task lint"]);
  assert.deepEqual(codeBlocks(text, "yaml"), []);
});

test("a passage's code spans, text and HTML are told apart, and what is strong is said", () => {
  assert.deepEqual(piecesOf("a `b` c"), [["text", "a "], ["code", "b"], ["text", " c"]]);
  assert.deepEqual(piecesOf("``a `tick` b``"), [["code", "a `tick` b"]]);
  assert.deepEqual(piecesOf("**OPEN**: _not_ `yet`"), [["text", "OPEN", "strong"], ["text", ": not "], ["code", "yet"]]);
  assert.deepEqual(piecesOf("**a `b` _c_** d"), [["text", "a ", "strong"], ["code", "b", "strong"], ["text", " c", "strong"], ["text", " d"]]);
  assert.deepEqual(piecesOf("a [`b` c](d) e"), [["text", "a "], ["code", "b"], ["text", " c e"]]);
  assert.deepEqual(piecesOf("a \\`b\\` <br> c"), [["text", "a `b` "], ["html", "<br>"], ["text", " c"]]);
  assert.deepEqual(piecesOf("a &amp; `&amp;`"), [["text", "a &amp; "], ["code", "&amp;"]]);
  assert.deepEqual(piecesOf("a  \nb"), [["text", "a\nb"]]);
});

test("each passage has its line and the headings it is under", () => {
  assert.deepEqual(passagesOf("# A", "", "one", "two", "", "## B", "three", "", "- four", "", "  five", "- # six", "", "> # seven", "> eight", "", "# C", "nine"), [
    [1, "A", "A"],
    [3, "A", "one\ntwo"],
    [6, "A / B", "B"],
    [7, "A / B", "three"],
    [9, "A / B", "four"],
    [11, "A / B", "five"],
    [12, "A / B", "six"],
    [14, "A / B", "seven"],
    [15, "A / B", "eight"],
    [17, "C", "C"],
    [18, "C", "nine"],
  ]);
});

test("what a code block or a block of HTML holds is no passage, and the lines after it are counted past it", () => {
  assert.deepEqual(passagesOf("```md", "# not a heading", "| not | a table |", "```", "", "<!-- a comment", "of two lines -->", "", "text"), [
    [9, "", "text"],
  ]);
});

test("a table's cells are passages, each on its row's line, and a | in a code span ends a cell only where GitHub's does", () => {
  const { tables, passages } = readMarkdown(["## T", "", "| ID | Test |", "|---|---|", "| `a \\| b` | one |", "| c | `two` |", "", "after"].join("\n"));
  assert.equal(tables.length, 1);
  const [{ line, under, header, rows }] = tables;
  assert.deepEqual([line, under], [3, ["T"]]);
  assert.deepEqual(header.map((cell) => [cell.line, textOf(cell.pieces)]), [[3, "ID"], [3, "Test"]]);
  assert.deepEqual(rows.map((row) => row.map((cell) => [cell.line, textOf(cell.pieces)])), [[[5, "a | b"], [5, "one"]], [[6, "c"], [6, "two"]]]);
  // The cells are the same objects as the document's passages, so a reader of both can tell them.
  for (const cell of [...header, ...rows.flat()]) assert.ok(passages.includes(cell));
  assert.deepEqual(passages.at(-1), { line: 8, under: ["T"], pieces: [{ kind: "text", text: "after", strong: false }] });
});

test("a document marked does not give back whole is refused, since its lines are counted from what it gives", () => {
  assert.throws(() => readMarkdown("a\r\nb\r\n"), new Error("marked's tokens do not hold the whole document, so its lines cannot be counted"));
});

test("every Markdown file git tracks is read, a passage on each of its lines that holds one", () => {
  const files = trackedTextFiles(ROOT).filter((file) => file.endsWith(".md"));
  assert.ok(files.length > 0);
  for (const file of files) {
    const text = readFileSync(resolve(ROOT, file), "utf8");
    const lines = text.split("\n");
    for (const { line, pieces } of readMarkdown(text).passages) {
      const [first] = textOf(pieces).trim().split(/\s/);
      const word = /^[A-Za-z]{4,}$/.exec(first)?.[0];
      if (word !== undefined) assert.ok(lines[line - 1].includes(word), `${file}:${line} does not hold ${word}`);
    }
  }
});
