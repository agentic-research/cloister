// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:changelog-fragments (cloister-ca2582): a change records itself in a
// file of its own under changes/, and CHANGELOG.md is the shape the fold
// writes into. Unit cases for each reader, fixture trees for what is refused,
// and the rail run against the real tree, so it cannot pass vacuously.
//
// Run with: node --test lint/test/changelog-fragments.test.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CHANGELOG,
  CHANGES_README,
  ENTRY_HEADING,
  FRAGMENT_NAME,
  changelogFragmentProblems,
  changelogProblems,
  changelogSections,
  fragmentFiles,
  isFragment,
  linesOutsideFences,
  readFences,
  readFragment,
  readFragments,
} from "../changelog-fragments.mjs";
import { isDatedRecord } from "../lib/dated-records.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** A git repository holding `files`, each tracked unless named in `untracked`, removed when `t` ends. */
function repository(t, files, { untracked = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lint-changelog-fragments-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe" });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const tracked = Object.keys(files).filter((path) => !untracked.includes(path));
  if (tracked.length > 0) execFileSync("git", ["add", "--", ...tracked], { cwd: dir, stdio: "pipe" });
  return dir;
}

const LOG = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "A change adds a file under changes/.",
  "",
  "## 2026-12",
  "",
  "### 2026-12 — The newest entry",
  "",
  "- It says what changed.",
  "",
  "## 2026-11",
  "",
  "### 2026-11 — An older entry",
  "",
  "- It says what changed.",
  "",
  "## Earlier",
  "",
  "### Shipped 2026-08-05",
  "",
  "- An entry from before the months.",
  "",
  "## [0.1.0] — 2026-05",
  "",
  "### Build + CI",
  "",
].join("\n");

const ENTRY = "### 2026-12 — A change, as a title\n\n- What was wrong, and what a reader sees now.\n";

/** `LOG` with `lines` written in place of the one line `at`. */
const logWith = (at, ...lines) => {
  assert.ok(LOG.split("\n").includes(at), `the fixture has the line ${at}`);
  return LOG.split("\n").flatMap((line) => (line === at ? lines : [line])).join("\n");
};

test("the shipped tree passes, and CHANGELOG.md is read as months of entries", () => {
  const { fragments, problems } = changelogFragmentProblems(ROOT);
  assert.deepEqual(problems, []);

  const lines = readFileSync(join(ROOT, CHANGELOG), "utf8").split("\n");
  const sections = changelogSections(lines);
  const unreleased = sections.findIndex((section) => section.heading === "## [Unreleased]");
  assert.notEqual(unreleased, -1, "CHANGELOG.md has an [Unreleased] section");
  const months = sections.filter((section) => section.month !== null);
  assert.ok(months.length >= 2, `it has ${months.length} month sections`);
  assert.ok(months.some((section) => section.month === "2026-12") && months.some((section) => section.month === "2026-11"));
  assert.equal(sections[unreleased + 1], months[0], "the newest month follows [Unreleased]");

  // Every entry the months held when the file was sectioned is still read as
  // one: 93 of 2026-12 and 97 of 2026-11.
  const entries = linesOutsideFences(lines).filter(({ line }) => ENTRY_HEADING.test(line));
  assert.ok(entries.length >= 190, `${entries.length} entries are read`);
  assert.ok(entries.every(({ index }) => index > months[0].index), "each is beneath a month's heading");

  // The directory's README is no entry, and each entry is one the rail read.
  assert.ok(fragmentFiles(ROOT).every((file) => file !== CHANGES_README));
  assert.deepEqual(fragments.map((fragment) => fragment.file), fragmentFiles(ROOT));
  for (const fragment of fragments) assert.match(fragment.name, FRAGMENT_NAME);
});

test("a line is outside a fence until one opens and after it closes", () => {
  const outside = (text) => linesOutsideFences(text.split("\n")).map(({ line }) => line);
  assert.deepEqual(outside("a\n```\n### in\n```\nb"), ["a", "b"]);
  assert.deepEqual(outside("a\n~~~md\n### in\n```\n~~~\nb"), ["a", "b"], "a tilde fence is closed by tildes alone");
  assert.deepEqual(outside("a\n````\n```\n### in\n````\nb"), ["a", "b"], "a fence is closed by one at least as long");
  assert.deepEqual(outside("a\n```sh\n### in\n``` sh\n### still in\n```\nb"), ["a", "b"], "a closing fence has no info string");
  assert.deepEqual(outside("a\n   ```\n### in\n   ```\nb"), ["a", "b"], "a fence may be indented three spaces");
  assert.deepEqual(outside("a\n    ```\nb"), ["a", "    ```", "b"], "four spaces make it code, not a fence");
  assert.deepEqual(outside("a ``` b\n```one `two`\nc"), ["a ``` b", "```one `two`", "c"], "a backtick fence's info string holds no backtick");
  assert.deepEqual(outside("a\n```\n### in"), ["a"], "a fence left open runs to the end");
  assert.deepEqual(linesOutsideFences(["a", "```", "x", "```", "b"]).map(({ index }) => index), [0, 4]);

  assert.equal(readFences(["a", "```", "x", "```", "b"]).open, null);
  assert.equal(readFences(["a", "```", "x", "```", "b", "~~~", "y", "```"]).open, 5, "the fence left open is named by its opening line");
  assert.equal(readFences(["````", "```", "x"]).open, 0);
});

test("a fragment is its heading and the entry beneath it", () => {
  const read = readFragment(`### 2026-12 — A change, as a title\n\n\n- One.\n- Two.\n\n\n`);
  assert.deepEqual(read, { month: "2026-12", heading: "### 2026-12 — A change, as a title", body: ["- One.", "- Two."], problems: [] });
  assert.deepEqual(readFragment(ENTRY).problems, []);
  // A smaller heading, a heading in a fence and a rule divide an entry, and are its own.
  const rich = "### 2026-01 — Title\n\n#### A part\n\ntext\n\n---\n\n```md\n## not a heading\nText\n===\n```\n\n    ### code\n";
  assert.deepEqual(readFragment(rich).problems, []);
  assert.equal(readFragment(rich).month, "2026-01");
});

test("a fragment's first line is `### YYYY-MM — <title>`", () => {
  for (const heading of [
    "### 2026-12 - A hyphen, not an em dash",
    "### 2026-13 — No such month",
    "### 2026-00 — No such month",
    "### 2026-12 —",
    "### 2026-12 — ",
    "## 2026-12 — A section's heading",
    "#### 2026-12 — A part's heading",
    "###  2026-12 — Two spaces",
    "### 26-12 — A short year",
    "2026-12 — No heading",
    " ### 2026-12 — Indented",
    "",
  ]) {
    const { month, problems } = readFragment(`${heading}\n\n- An entry.\n`);
    assert.equal(month, null, heading);
    assert.equal(problems.length, 1, `${JSON.stringify(heading)}: ${problems.join("; ")}`);
    assert.match(problems[0], /^its first line must be the entry's heading/);
  }
  for (const month of ["2026-01", "2026-09", "2026-10", "2027-12"]) {
    assert.equal(readFragment(`### ${month} — Title\n\n- An entry.\n`).month, month);
  }
});

test("a fragment is one entry: no second heading, and nothing that makes one", () => {
  const second = (body) => readFragment(`### 2026-12 — Title\n\n${body}\n`).problems;
  for (const line of ["### 2026-12 — A second entry", "## 2026-12", "# Changelog", "###", "   ## Indented three", "### Shipped 2026-08-05"]) {
    const problems = second(`- An entry.\n\n${line}\n\n- More.`);
    assert.equal(problems.length, 1, `${JSON.stringify(line)}: ${problems.join("; ")}`);
    assert.match(problems[0], /^line 5 is a second heading/);
  }
  assert.match(second("A paragraph\n---\n\n- More.")[0], /^line 4 \("---"\) would make the line above it a heading/);
  assert.match(second("A paragraph\n=\n\n- More.")[0], /^line 4 \("="\) would make the line above it a heading/);
  assert.deepEqual(second("A paragraph\n\n---\n\n- More."), [], "a rule after a blank line is a rule");
  assert.deepEqual(second("| a | b |\n|---|---|\n| 1 | 2 |"), [], "a table's rule is a table's");
});

test("a fragment leaves no code fence open", () => {
  const open = readFragment("### 2026-12 — Title\n\n- An entry.\n\n```sh\ntask lint\n");
  assert.deepEqual(open.problems, ["line 5 opens a code fence that nothing closes: folded in, it would run on through the entries beneath it"]);
  // Closed by a shorter run, or by the other character, it is still open.
  assert.equal(readFragment("### 2026-12 — Title\n\n````\ncode\n```\n").problems.length, 1);
  assert.equal(readFragment("### 2026-12 — Title\n\n~~~\ncode\n```\n").problems.length, 1);
  assert.deepEqual(readFragment("### 2026-12 — Title\n\n```sh\ntask lint\n```\n").problems, []);

  assert.deepEqual(changelogProblems(`${LOG}\n\`\`\`sh\ntask lint\n`), ["line 29: a code fence opens that nothing closes, so everything beneath it is read as code"]);
});

test("a fragment with no entry is refused", () => {
  for (const text of ["### 2026-12 — Title", "### 2026-12 — Title\n", "### 2026-12 — Title\n\n   \n\n"]) {
    assert.deepEqual(readFragment(text).problems, ["it has no entry beneath its heading"], JSON.stringify(text));
  }
});

test("every tracked file in changes/ but its README is an entry, named for a bead", (t) => {
  assert.equal(isFragment("changes/cloister-abc123.md"), true);
  assert.equal(isFragment("changes/notes.txt"), true, "any file there is held as one");
  assert.equal(isFragment(CHANGES_README), false);
  assert.equal(isFragment("CHANGELOG.md"), false);
  assert.equal(isFragment("docs/changes/cloister-abc123.md"), false);
  // An entry is a record of its date, as CHANGELOG.md is; the README is read as today's.
  assert.equal(isDatedRecord("changes/cloister-abc123.md"), true);
  assert.equal(isDatedRecord(CHANGES_README), false);
  assert.equal(isDatedRecord(CHANGELOG), true);

  const good = ["changes/cloister-abc123.md", "changes/cloister-abc123-two-words.md", "changes/cloister-0f9e8d-2nd.md"];
  const bad = [
    "changes/notes.md",
    "changes/cloister-ABC123.md",
    "changes/cloister-abc12.md",
    "changes/cloister-abc1234.md",
    "changes/cloister-abc123-.md",
    "changes/cloister-abc123-Two.md",
    "changes/cloister-abc123.txt",
    "changes/ley-line-open-abc123.md",
    "changes/sub/cloister-abc123.md",
  ];
  const files = { [CHANGELOG]: LOG, [CHANGES_README]: "# Pending\n\n### Not an entry\n" };
  [...good, ...bad].forEach((file, at) => {
    files[file] = `### 2026-12 — Title ${at}\n\n- An entry.\n`;
  });
  files["changes/cloister-ffffff.md"] = "not an entry, and not tracked\n";
  const root = repository(t, files, { untracked: ["changes/cloister-ffffff.md"] });

  assert.deepEqual(fragmentFiles(root), [...good, ...bad].sort());
  const { fragments, problems } = readFragments(root);
  assert.deepEqual(
    fragments.map((fragment) => fragment.file),
    [...good].sort(),
    "a misnamed file is refused by its name, and what it holds is not read as an entry",
  );
  assert.deepEqual(
    problems.map((problem) => problem.split(": ")[0]).sort(),
    [...bad].sort(),
    "each misnamed file is refused once, and no other",
  );
  for (const problem of problems) assert.match(problem, /its name must be <bead-id>\.md or <bead-id>-<slug>\.md/);
});

test("a tree whose entries and changelog are in shape passes", (t) => {
  const root = repository(t, {
    [CHANGELOG]: LOG,
    [CHANGES_README]: "# Pending\n",
    "changes/cloister-abc123.md": ENTRY,
    "changes/cloister-abc123-second.md": "### 2026-10 — A month with no section yet\n\n- An entry.\n",
  });
  const { fragments, problems } = changelogFragmentProblems(root);
  assert.deepEqual(problems, []);
  assert.deepEqual(fragments.map(({ name, month }) => [name, month]), [
    ["cloister-abc123-second.md", "2026-10"],
    ["cloister-abc123.md", "2026-12"],
  ]);
  assert.deepEqual(changelogFragmentProblems(repository(t, { [CHANGELOG]: LOG })).problems, [], "with no changes/ at all");
});

test("a malformed entry is refused by its file's name", (t) => {
  const root = repository(t, {
    [CHANGELOG]: LOG,
    "changes/cloister-abc123.md": "Section: Fixed\n\n- ley-line-open's shape, not this repository's.\n",
    "changes/cloister-abc124.md": "### 2026-12 — Title\n",
    "changes/cloister-abc125.md": "### 2026-12 — Two entries in one file\n\n- One.\n\n### 2026-12 — Another\n\n- Two.\n",
  });
  const { problems } = changelogFragmentProblems(root);
  assert.equal(problems.length, 3, problems.join("\n"));
  assert.match(problems[0], /^changes\/cloister-abc123\.md: its first line must be the entry's heading/);
  assert.equal(problems[1], "changes/cloister-abc124.md: it has no entry beneath its heading");
  assert.match(problems[2], /^changes\/cloister-abc125\.md: line 5 is a second heading/);
});

test("a tree with no CHANGELOG.md is refused", (t) => {
  const { problems } = changelogFragmentProblems(repository(t, { "changes/cloister-abc123.md": ENTRY }));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^CHANGELOG\.md: cannot be read/);
});

test("a changelog's sections are its `## ` headings, a month's among them", () => {
  assert.deepEqual(changelogSections(LOG.split("\n")).map(({ heading, month }) => [heading, month]), [
    ["## [Unreleased]", null],
    ["## 2026-12", "2026-12"],
    ["## 2026-11", "2026-11"],
    ["## Earlier", null],
    ["## [0.1.0] — 2026-05", null],
  ]);
  const fenced = changelogSections(["## [Unreleased]", "```md", "## 2026-12", "```", "## 2026-13", "## 2026-12 — titled"]);
  assert.deepEqual(fenced.map(({ index, month }) => [index, month]), [[0, null], [4, null], [5, null]]);
  assert.deepEqual(changelogProblems(LOG), []);
});

test("an entry written under [Unreleased] is refused", () => {
  const prose = "A change adds a file under changes/.";
  for (const line of ["### 2026-12 — Written by hand", "- **A bullet**, as ley-line-open's entries are.", "* a bullet", "1. a numbered item", "### Shipped"]) {
    const problems = changelogProblems(logWith(prose, prose, "", line));
    assert.equal(problems.length, 1, `${JSON.stringify(line)}: ${problems.join("; ")}`);
    assert.ok(problems[0].startsWith(`line 7: [Unreleased] holds an entry (${JSON.stringify(line)})`), problems[0]);
  }
  assert.deepEqual(changelogProblems(logWith(prose, prose, "", "More prose, with `code` and a [link](changes/README.md).")), []);
  assert.deepEqual(changelogProblems(logWith(prose, "```md", "### 2026-12 — An example, in a fence", "```")), []);
  assert.deepEqual(
    changelogProblems(LOG.replace("## [Unreleased]", "## Unreleased")),
    ["it has no `## [Unreleased]` section, which is where a reader is pointed to changes/"],
  );
});

test("the month sections run newest first, each once, beneath [Unreleased]", () => {
  const swapped = LOG.replace("## 2026-12", "## 2026-1x").replace("## 2026-11", "## 2026-12").replace("## 2026-1x", "## 2026-11")
    .replace("### 2026-12 — The newest entry", "### 2026-11 — The newest entry").replace("### 2026-11 — An older entry", "### 2026-12 — An older entry");
  assert.deepEqual(changelogProblems(swapped), ["line 13: the month section ## 2026-12 follows ## 2026-11; months run newest first, each once"]);

  const twice = logWith("## 2026-11", "## 2026-12").replace("### 2026-11 — An older entry", "### 2026-12 — An older entry");
  assert.deepEqual(changelogProblems(twice), ["line 13: the month section ## 2026-12 follows ## 2026-12; months run newest first, each once"]);

  const above = logWith("## [Unreleased]", "## 2027-01", "", "## [Unreleased]");
  assert.deepEqual(changelogProblems(above), ["line 3: the month section ## 2027-01 is above [Unreleased]"]);

  // A section that is no month's is read as it stands, wherever it is.
  assert.deepEqual(changelogProblems(logWith("## 2026-11", "## Between the months", "", "### Anything", "", "## 2026-11")), []);
});

test("a month's section holds that month's entries", () => {
  const other = LOG.replace("### 2026-11 — An older entry", "### 2026-10 — An older entry");
  assert.deepEqual(changelogProblems(other), ["line 15: an entry of 2026-10 is under ## 2026-11"]);

  const unheaded = LOG.replace("### 2026-11 — An older entry", "### Shipped 2026-11-02");
  assert.equal(changelogProblems(unheaded).length, 1);
  assert.match(changelogProblems(unheaded)[0], /^line 15: an entry under ## 2026-11 is headed `### 2026-11 — <title>`, and this one is "### Shipped 2026-11-02"/);

  const fenced = logWith("- It says what changed.", "```md", "### 2026-01 — An example, in a fence", "```");
  assert.deepEqual(changelogProblems(fenced), []);
});

test("an entry CHANGELOG.md already holds is refused, and so is one heading in two files", (t) => {
  const folded = repository(t, {
    [CHANGELOG]: LOG,
    "changes/cloister-abc123.md": "### 2026-12 — The newest entry\n\n- Folded already, and its file was not deleted.\n",
  });
  assert.deepEqual(changelogFragmentProblems(folded).problems, [
    'changes/cloister-abc123.md: CHANGELOG.md already holds an entry headed "### 2026-12 — The newest entry"; delete the file if it was folded, or give the entry its own title',
  ]);

  const twice = repository(t, {
    [CHANGELOG]: LOG,
    "changes/cloister-abc123.md": ENTRY,
    "changes/cloister-abc124.md": ENTRY,
  });
  assert.deepEqual(changelogFragmentProblems(twice).problems, [
    'changes/cloister-abc124.md: its heading is changes/cloister-abc123.md\'s too ("### 2026-12 — A change, as a title"); each entry has its own title',
  ]);

  // A heading CHANGELOG.md shows inside a fence is an example, not an entry.
  const example = repository(t, {
    [CHANGELOG]: logWith("- It says what changed.", "```md", "### 2026-12 — A change, as a title", "```"),
    "changes/cloister-abc123.md": ENTRY,
  });
  assert.deepEqual(changelogFragmentProblems(example).problems, []);
});
