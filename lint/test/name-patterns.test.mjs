// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lib/name-patterns.mjs: what a regular expression, a glob and a git pathspec
// say of the end of every name they match, read from the pattern's own
// syntax. A reader may answer with fewer characters than the pattern says,
// never with an ending a matching name lacks, and with null where it can read
// none, which lint:structured-parse reads as a name the program does not say.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { LIMIT, captureEndings, globEndings, pathspecEndings, regexEndings } from "../lib/name-patterns.mjs";

/** A reader's answer, sorted, so a set reads the same however it was built. */
const sorted = (endings) => (endings === null ? null : [...endings].sort());

test("a pattern anchored at its end requires the endings it lists of every name it matches", () => {
  assert.deepEqual(sorted(regexEndings("\\.md$")), [".md"]);
  assert.deepEqual(sorted(regexEndings("\\.ya?ml$")), [".yaml", ".yml"]);
  assert.deepEqual(sorted(regexEndings("\\.(md|txt)$")), [".md", ".txt"]);
  assert.deepEqual(sorted(regexEndings("\\.(?:ya?ml|json)$")), [".json", ".yaml", ".yml"]);
  assert.deepEqual(sorted(regexEndings("\\.[jt]s$")), [".js", ".ts"]);
  assert.deepEqual(sorted(regexEndings("\\.json5?$")), [".json", ".json5"]);
  assert.deepEqual(sorted(regexEndings("^README$")), ["README"]);
  assert.deepEqual(sorted(regexEndings("\\.md$", "u")), [".md"]);
  // A lookaround matches no text, so it says nothing of the ending.
  assert.deepEqual(sorted(regexEndings("\\.(?=x)md$")), [".md"]);
  assert.deepEqual(sorted(regexEndings("\\.md(?!x)$")), [".md"]);
});

test("each ending it gives is one every match has: it stops at a part it cannot list", () => {
  // `[^/]+` lists no strings, so the reader stops after `.toml`.
  assert.deepEqual(sorted(regexEndings("[^/]+\\.toml$")), [".toml"]);
  // A part that repeats without bound ends in one of its characters, and
  // nothing before it can be read past it.
  assert.equal(regexEndings("\\.\\w+$").length, 63);
  // Two letters would be 676 endings, past LIMIT, so the reader gives the last letter.
  assert.ok(26 * 26 > LIMIT);
  assert.deepEqual(sorted(regexEndings("\\.[a-z]{2}$")), [..."abcdefghijklmnopqrstuvwxyz"]);
  assert.deepEqual(sorted(regexEndings("x\\d$")), [..."0123456789"].map((d) => `x${d}`));
  for (const source of ["\\.ya?ml$", "\\.[jt]s$", "[^/]+\\.toml$", "\\.\\w+$", "\\.[a-z]{2}$"]) {
    const pattern = new RegExp(source);
    for (const name of ["a.yaml", "b.yml", "c.js", "d.ts", "e.toml", "f.md", "g.x9", "h.ab"]) {
      if (pattern.test(name)) assert.ok(regexEndings(source).some((ending) => name.endsWith(ending)), `${name} matches /${source}/`);
    }
  }
});

test("a pattern that requires no ending it can read gives none", () => {
  // Not anchored at its end: a match may end anywhere.
  assert.equal(regexEndings("\\.md"), null);
  // One alternative not anchored.
  assert.equal(regexEndings("\\.md$|foo"), null);
  // `$` under the m flag matches before a line terminator too.
  assert.equal(regexEndings("\\.md$", "m"), null);
  // A wildcard at the end, a backreference, and a pattern that does not parse.
  assert.equal(regexEndings(".*$"), null);
  assert.equal(regexEndings("(a)\\1$"), null);
  assert.equal(regexEndings("("), null);
});

test("what a match captures ends where the part of the pattern that matched it does, anchored or not", () => {
  assert.deepEqual(sorted(captureEndings("^(.*\\.md)$")), [".md"]);
  assert.deepEqual(sorted(captureEndings("(?<name>[^/]+\\.toml)")), [".toml"]);
  // The whole match is captured too.
  assert.deepEqual(sorted(captureEndings("\\.md")), [".md"]);
  // A group whose end the reader cannot read: the program may take it as a name.
  assert.equal(captureEndings("^(.*)\\.md$"), null);
  assert.equal(captureEndings("(\\w+)\\.md$"), null);
  assert.equal(captureEndings("([^/]+)\\.(json|toml)$"), null);
});

test("a glob requires the endings of its last parts: classes and braces are listed, wildcards are not", () => {
  assert.deepEqual(sorted(globEndings("docs/**/*.md")), [".md"]);
  assert.deepEqual(sorted(globEndings("*.{yaml,yml}")), [".yaml", ".yml"]);
  assert.deepEqual(sorted(globEndings("*.[jt]s")), [".js", ".ts"]);
  assert.deepEqual(sorted(globEndings("**/*.y?ml")), ["ml"]);
  assert.deepEqual(sorted(globEndings("a/b.json")), ["a/b.json"]);
  // Ending in a wildcard, or an extended glob, which the reader does not list.
  assert.equal(globEndings("**/*"), null);
  assert.equal(globEndings("src/*"), null);
  assert.equal(globEndings("*.@(json|toml)"), null);
  // A leading `!` negates a pattern, and a leading `#` makes it a comment.
  assert.equal(globEndings("!*.md"), null);
  assert.equal(globEndings("#x.md"), null);
});

test("a pathspec with a wildcard requires the text after its last wildcard; one without, or with magic, is not read", () => {
  assert.deepEqual(sorted(pathspecEndings("*.toml")), [".toml"]);
  assert.deepEqual(sorted(pathspecEndings("*.[ch]")), [".c", ".h"]);
  assert.deepEqual(sorted(pathspecEndings("*.y*ml")), ["ml"]);
  // Without magic, `*` matches a slash too, so the slash before the name is kept.
  assert.deepEqual(sorted(pathspecEndings("**/x.json")), ["/x.json"]);
  // A pathspec with no wildcard names a path, or a directory whose files it does not name.
  assert.equal(pathspecEndings("cluster.toml"), null);
  assert.equal(pathspecEndings("docs/"), null);
  assert.equal(pathspecEndings("dir/*"), null);
  assert.equal(pathspecEndings(":(glob)**/*.md"), null);
});
