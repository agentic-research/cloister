// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What an agent is given to read is short.
//
// Claude Code loads the root's CLAUDE.md whole into every session, and a
// directory's once a session works on a file there. Its documentation asks for
// under 200 lines in each, since a longer one takes more of the session's
// context and is followed less (https://code.claude.com/docs/en/memory). The
// root's said "keep it short" of itself, nothing held it, and it came to 911
// lines.
//
// Lines alone do not say how much a file holds: a table's row is one line
// however long, and 63 of those lines held 37,000 characters. So a file is held
// to the characters 200 lines of 80 hold, too.
//
// An agent that loads no directory's file by itself, and a person, find each
// one from the root's, which links to every other.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { test } from "node:test";

import { linksAndIds } from "../lib/markdown.mjs";
import { trackedFiles } from "../lib/tracked-files.mjs";
import { repository } from "./fixtures/repository.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const LINES = 200;
const CHARACTERS = LINES * 80;

/**
 * Each CLAUDE.md git tracks in `root`, with what is wrong with it.
 *
 * @param {string} root
 * @returns {Map<string, string[]>}
 */
function memories(root) {
  const files = trackedFiles(root).filter((file) => basename(file) === "CLAUDE.md");
  const linked = new Set(linksAndIds(readFileSync(join(root, "CLAUDE.md"), "utf8")).links.map((href) => href.split("#")[0]));
  return new Map(files.map((file) => {
    const text = readFileSync(join(root, file), "utf8");
    const lines = text.trimEnd().split("\n").length;
    const found = [];
    if (lines >= LINES || text.length >= CHARACTERS) {
      found.push(
        `it has ${lines} lines and ${text.length} characters, and is held under ${LINES} and ${CHARACTERS}: ` +
        `move what one part of the tree needs to a CLAUDE.md of that part's, and a reason to its ADR`,
      );
    }
    if (file !== "CLAUDE.md" && !linked.has(file)) found.push("the root's CLAUDE.md does not link to it");
    return [file, found];
  }));
}

test("each CLAUDE.md is short, and the root's links to every other", () => {
  const files = memories(REPO_ROOT);
  assert.ok(files.size > 1, "the root's and at least one directory's are read");
  assert.deepEqual([...files].filter(([, found]) => found.length > 0), []);
});

test("a CLAUDE.md with too many lines, too many characters, or no link from the root's is named", (t) => {
  const text = (lines, characters = 0) => `${"x\n".repeat(lines - 1)}${"y".repeat(Math.max(1, characters - 2 * lines + 1))}\n`;
  const root = repository(t, {
    "CLAUDE.md": "[a](a/CLAUDE.md), [b](b/CLAUDE.md#part), [c](c/CLAUDE.md) and [d](d/CLAUDE.md)\n",
    "a/CLAUDE.md": text(LINES - 1, CHARACTERS - 1),
    "b/CLAUDE.md": text(LINES),
    "c/CLAUDE.md": text(1, CHARACTERS),
    "d/CLAUDE.md": "\n",
    "e/deep/CLAUDE.md": "one line\n",
    "e/README.md": text(LINES + 1),
  });
  const over = (lines, characters) =>
    `it has ${lines} lines and ${characters} characters, and is held under 200 and 16000: ` +
    "move what one part of the tree needs to a CLAUDE.md of that part's, and a reason to its ADR";
  assert.deepEqual(Object.fromEntries(memories(root)), {
    "CLAUDE.md": [],
    "a/CLAUDE.md": [],
    "b/CLAUDE.md": [over(200, 400)],
    "c/CLAUDE.md": [over(1, 16000)],
    "d/CLAUDE.md": [],
    "e/deep/CLAUDE.md": ["the root's CLAUDE.md does not link to it"],
  });
});
