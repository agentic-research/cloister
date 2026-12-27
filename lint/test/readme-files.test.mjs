// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A README's table of files holds the files that are there.
//
// GitHub shows a directory's README beneath its listing, and a table headed
// `File` says what each file is for. A file added with no row is one its
// reader finds unexplained, and a row whose file has gone describes nothing.
// So in each README git tracks, each table whose first column is headed `File`
// is read with a Markdown parser (`readMarkdown`, lint/lib/markdown.mjs):
//
//   - the first cell of a row names, each in a code span, files git tracks or
//     directories of them (`routes/`), by their path from the README;
//   - no file has two rows;
//   - a directory one of whose files has a row has one for each of its files,
//     the README itself aside.
//
// A README with no such table is held to nothing here, and what a row says of
// its file is for its reviewer.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { readMarkdown, textOf } from "../lib/markdown.mjs";
import { trackedFiles } from "../lib/tracked-files.mjs";
import { repository } from "./fixtures/repository.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Each README git tracks in `root` that has a table of files, with what is
 * wrong with its tables.
 *
 * @param {string} root
 * @returns {Map<string, string[]>}
 */
function fileTables(root) {
  const tracked = trackedFiles(root);
  const held = new Map();
  for (const readme of tracked.filter((file) => posix.basename(file) === "README.md")) {
    const tables = readMarkdown(readFileSync(join(root, readme), "utf8"))
      .tables.filter((table) => textOf(table.header[0].pieces) === "File");
    if (tables.length === 0) continue;
    const from = readme.slice(0, -"README.md".length);
    const beneath = tracked.filter((file) => file.startsWith(from)).map((file) => file.slice(from.length));
    held.set(readme, problems(tables.flatMap((table) => table.rows.map(([cell]) => cell)), beneath));
  }
  return held;
}

/**
 * What is wrong with a README's tables of files: `cells` holds the first cell
 * of each row, and `files` what git tracks beneath the README's directory, by
 * its path from there.
 */
function problems(cells, files) {
  const found = [];
  const lineOf = new Map();
  for (const { line, pieces } of cells) {
    const names = pieces.filter((piece) => piece.kind === "code").map((piece) => piece.text.replace(/\/$/, ""));
    if (names.length === 0) found.push(`line ${line}: the row names no file in a code span`);
    for (const name of names) {
      if (!files.includes(name) && !files.some((file) => file.startsWith(`${name}/`))) {
        found.push(`line ${line}: ${name} is nothing git tracks there`);
      } else if (lineOf.has(name)) {
        found.push(`line ${line}: ${name} has a row on line ${lineOf.get(name)} too`);
      } else {
        lineOf.set(name, line);
      }
    }
  }
  const listed = new Set([...lineOf.keys()].filter((name) => files.includes(name)).map((name) => posix.dirname(name)));
  for (const file of files) {
    if (file !== "README.md" && listed.has(posix.dirname(file)) && !lineOf.has(file)) found.push(`${file} has no row`);
  }
  return found;
}

test("each README's table of files has a row for each file there, and for nothing else", () => {
  const tables = fileTables(REPO_ROOT);
  for (const readme of ["src/README.md", "src/routes/README.md", "test/README.md"]) {
    assert.ok(tables.has(readme), `${readme} has a table of files`);
  }
  assert.deepEqual([...tables].filter(([, found]) => found.length > 0), []);
});

/** A page with one table, whose first column is headed `heading` and holds `cells`. */
const page = (heading, ...cells) =>
  [`| ${heading} | Holds |`, "|---|---|", ...cells.map((cell) => `| ${cell} | what it is for |`), ""].join("\n");

test("a file with no row, a row with no file, and a file with two rows are each named", (t) => {
  const root = repository(t, {
    "README.md": page("File", "`whole/`", "`one.txt`"),
    "one.txt": "",
    "whole/README.md": page("File", "`a.mjs`", "`b.mjs`, `b.d.mts`", "`deep/`"),
    "whole/a.mjs": "",
    "whole/b.mjs": "",
    "whole/b.d.mts": "",
    "whole/deep/c.mjs": "",
    "whole/not-tracked.txt": "",
    "faults/README.md": page("File", "`a.mjs`", "`gone.mjs`", "`a.mjs`", "a file", "`deep/c.mjs`", "`../one.txt`"),
    "faults/a.mjs": "",
    "faults/b.mjs": "",
    "faults/deep/c.mjs": "",
    "faults/deep/d.mjs": "",
    "faults/other/e.mjs": "",
    "another/README.md": page("Directory", "`gone/`"),
    "another/a.mjs": "",
  }, { untracked: ["whole/not-tracked.txt"] });

  assert.deepEqual(Object.fromEntries(fileTables(root)), {
    "README.md": [],
    "faults/README.md": [
      "line 4: gone.mjs is nothing git tracks there",
      "line 5: a.mjs has a row on line 3 too",
      "line 6: the row names no file in a code span",
      "line 8: ../one.txt is nothing git tracks there",
      "b.mjs has no row",
      "deep/d.mjs has no row",
    ],
    "whole/README.md": [],
  });
});
