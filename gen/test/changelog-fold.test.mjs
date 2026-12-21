// SPDX-License-Identifier: AGPL-3.0-or-later
//
// changelog:fold (cloister-ca2582): the entries under changes/ are written
// into CHANGELOG.md's month sections and their files deleted, and two changes
// that each add an entry merge in either order, which is what the files are
// for.
//
// Run with: node --test gen/test/changelog-fold.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { changelogFragmentProblems, changelogProblems, readFragment } from "../../lint/changelog-fragments.mjs";
import { readImports } from "../../lint/lib/script-imports.mjs";
import { fold, foldedChangelog } from "../changelog-fold.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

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
  "## 2026-10",
  "",
  "### 2026-10 — An older entry",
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

/** An entry's file text, and the fragment the rail reads from it under `name`. */
const entry = (month, title, ...body) => `### ${month} — ${title}\n\n${(body.length > 0 ? body : ["- What changed."]).join("\n")}\n`;
const fragment = (name, text) => {
  const { month, heading, body, problems } = readFragment(text);
  assert.deepEqual(problems, [], name);
  return { file: `changes/${name}`, name, month, heading, body };
};

/** A git command in `dir`, read by no configuration but the repository's own. */
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_SYSTEM: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const gitIn = (dir) => (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe", env: GIT_ENV });

/** A git repository holding `files`, all tracked, removed when `t` ends. */
function repository(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "changelog-fold-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = gitIn(dir);
  git("init", "-q", "--initial-branch=main");
  write(dir, files);
  git("add", "-A");
  return dir;
}

function write(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

test("an entry goes to the top of its month's section, and nothing else moves", () => {
  const one = fragment("cloister-abc123.md", entry("2026-12", "A change", "- One.", "- Two."));
  const folded = foldedChangelog(LOG, [one]);
  assert.equal(
    folded,
    LOG.replace("## 2026-12\n\n", "## 2026-12\n\n### 2026-12 — A change\n\n- One.\n- Two.\n\n"),
  );
  assert.deepEqual(changelogProblems(folded), []);

  // An older month's entry goes to that month, above what it held.
  const older = fragment("cloister-abc124.md", entry("2026-10", "A late record"));
  assert.equal(
    foldedChangelog(LOG, [older]),
    LOG.replace("## 2026-10\n\n", "## 2026-10\n\n### 2026-10 — A late record\n\n- What changed.\n\n"),
  );
  assert.equal(foldedChangelog(LOG, []), LOG, "with nothing to fold, the text is as it was");
});

test("the entries of one month stand in the order given, one blank line apart", () => {
  const fragments = [
    fragment("cloister-abc123-b.md", entry("2026-12", "Second by name")),
    fragment("cloister-abc123.md", entry("2026-12", "Third by name")),
    fragment("cloister-000001.md", entry("2026-10", "Another month's")),
  ];
  const folded = foldedChangelog(LOG, fragments);
  assert.equal(
    folded,
    LOG
      .replace("## 2026-12\n\n", "## 2026-12\n\n### 2026-12 — Second by name\n\n- What changed.\n\n### 2026-12 — Third by name\n\n- What changed.\n\n")
      .replace("## 2026-10\n\n", "## 2026-10\n\n### 2026-10 — Another month's\n\n- What changed.\n\n"),
  );
  assert.deepEqual(changelogProblems(folded), []);
});

test("a month with no section gets one, where the months stay newest first", () => {
  const section = (month) => `## ${month}\n\n### ${month} — Its first entry\n\n- What changed.\n\n`;
  const first = (month) => fragment("cloister-abc123.md", entry(month, "Its first entry"));

  // Newer than every month: above the newest.
  assert.equal(foldedChangelog(LOG, [first("2027-01")]), LOG.replace("## 2026-12\n", () => `${section("2027-01")}## 2026-12\n`));
  // Between two months.
  assert.equal(foldedChangelog(LOG, [first("2026-11")]), LOG.replace("## 2026-10\n", () => `${section("2026-11")}## 2026-10\n`));
  // Older than every month: after the oldest month's section, above what follows it.
  assert.equal(foldedChangelog(LOG, [first("2026-09")]), LOG.replace("## Earlier\n", () => `${section("2026-09")}## Earlier\n`));

  for (const month of ["2027-01", "2026-11", "2026-09"]) assert.deepEqual(changelogProblems(foldedChangelog(LOG, [first(month)])), [], month);

  // Three new months at once, each in its place.
  const all = foldedChangelog(LOG, ["2026-09", "2027-01", "2026-11"].map((month, at) => fragment(`cloister-00000${at}.md`, entry(month, "Its first entry"))));
  assert.deepEqual(all.split("\n").filter((line) => /^## \d/.test(line)), ["## 2027-01", "## 2026-12", "## 2026-11", "## 2026-10", "## 2026-09"]);
  assert.deepEqual(changelogProblems(all), []);
});

test("a changelog with no month yet gets its first beneath [Unreleased]", () => {
  const bare = "# Changelog\n\n## [Unreleased]\n\nA change adds a file under changes/.\n\n## [0.1.0] — 2026-05\n\n### Build + CI\n";
  const one = fragment("cloister-abc123.md", entry("2026-12", "The first entry"));
  assert.equal(
    foldedChangelog(bare, [one]),
    "# Changelog\n\n## [Unreleased]\n\nA change adds a file under changes/.\n\n## 2026-12\n\n### 2026-12 — The first entry\n\n- What changed.\n\n## [0.1.0] — 2026-05\n\n### Build + CI\n",
  );

  // [Unreleased] is the last section, and the file ends with or without a newline.
  for (const end of ["\n", ""]) {
    const last = `# Changelog\n\n## [Unreleased]\n\nA change adds a file under changes/.${end}`;
    const folded = foldedChangelog(last, [one]);
    assert.equal(folded, "# Changelog\n\n## [Unreleased]\n\nA change adds a file under changes/.\n\n## 2026-12\n\n### 2026-12 — The first entry\n\n- What changed.\n");
    assert.deepEqual(changelogProblems(folded), []);
    // And a second month's entry into the section that now ends the file.
    const again = foldedChangelog(folded, [fragment("cloister-abc124.md", entry("2026-12", "The second entry"))]);
    assert.equal(again, folded.replace("## 2026-12\n\n", "## 2026-12\n\n### 2026-12 — The second entry\n\n- What changed.\n\n"));
  }

  // A month's heading with nothing beneath it, at the end of the file.
  assert.equal(
    foldedChangelog("## [Unreleased]\n\n## 2026-12", [one]),
    "## [Unreleased]\n\n## 2026-12\n\n### 2026-12 — The first entry\n\n- What changed.\n",
  );
});

test("an entry's own lines are written as its file holds them", () => {
  const body = ["- A list, with `code` and a [link](docs/x.md).", "", "```sh", "### a heading in a fence", "task lint", "```", "", "#### A part", "", "  indented text  "];
  const one = fragment("cloister-abc123.md", entry("2026-12", "A rich entry", ...body));
  const lines = foldedChangelog(LOG, [one]).split("\n");
  const at = lines.indexOf("### 2026-12 — A rich entry");
  assert.deepEqual(lines.slice(at, at + 2 + body.length + 2), ["### 2026-12 — A rich entry", "", ...body, "", "### 2026-12 — The newest entry"]);
});

test("a fold writes the tracked entries into CHANGELOG.md and deletes their files", (t) => {
  const root = repository(t, {
    "CHANGELOG.md": LOG,
    "changes/README.md": "# Pending CHANGELOG entries\n",
    "changes/cloister-abc123.md": entry("2026-12", "From one change"),
    "changes/cloister-abc123-other.md": entry("2026-12", "From another, under the same bead"),
    "changes/cloister-0000aa.md": entry("2026-11", "Of a month with no section"),
  });
  // An entry nobody has added to the tree yet is left alone.
  write(root, { "changes/cloister-ffffff.md": entry("2026-12", "Not tracked yet") });

  assert.deepEqual(fold(root), ["changes/cloister-0000aa.md", "changes/cloister-abc123-other.md", "changes/cloister-abc123.md"]);
  assert.deepEqual(readdirSync(join(root, "changes")).sort(), ["README.md", "cloister-ffffff.md"]);
  const folded = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  assert.equal(
    folded,
    LOG
      .replace("## 2026-12\n\n", "## 2026-12\n\n### 2026-12 — From another, under the same bead\n\n- What changed.\n\n### 2026-12 — From one change\n\n- What changed.\n\n")
      .replace("## 2026-10\n", "## 2026-11\n\n### 2026-11 — Of a month with no section\n\n- What changed.\n\n## 2026-10\n"),
  );

  // The tree as the fold left it passes the rail, and a second fold changes
  // nothing, before the deletions are staged as much as after.
  assert.deepEqual(changelogFragmentProblems(root), { fragments: [], problems: [] });
  assert.deepEqual(fold(root), []);
  assert.equal(readFileSync(join(root, "CHANGELOG.md"), "utf8"), folded);

  // Staged with everything else, the entry that was not tracked is the next fold's.
  gitIn(root)("add", "-A");
  assert.deepEqual(changelogFragmentProblems(root).fragments.map((entry) => entry.file), ["changes/cloister-ffffff.md"]);
  assert.deepEqual(fold(root), ["changes/cloister-ffffff.md"]);
  assert.equal(readFileSync(join(root, "CHANGELOG.md"), "utf8"), folded.replace("## 2026-12\n\n", "## 2026-12\n\n### 2026-12 — Not tracked yet\n\n- What changed.\n\n"));
  assert.deepEqual(readdirSync(join(root, "changes")), ["README.md"]);
});

test("a fold refuses what the rail refuses, and changes nothing", (t) => {
  const files = {
    "CHANGELOG.md": LOG,
    "changes/cloister-abc123.md": entry("2026-12", "A sound entry"),
    "changes/cloister-abc124.md": "### 2026-12 - A hyphen, not an em dash\n\n- An entry.\n",
    "changes/notes.md": entry("2026-12", "A file named for no bead"),
  };
  const root = repository(t, files);
  assert.throws(() => fold(root), (error) => {
    assert.match(error.message, /^nothing is folded: lint:changelog-fragments refuses the tree\n/);
    assert.match(error.message, /changes\/cloister-abc124\.md: its first line must be the entry's heading/);
    assert.match(error.message, /changes\/notes\.md: its name must be/);
    return true;
  });
  for (const [path, text] of Object.entries(files)) assert.equal(readFileSync(join(root, path), "utf8"), text, path);

  // A changelog the fold cannot place an entry in is refused the same way.
  const unsectioned = repository(t, { "CHANGELOG.md": LOG.replace("## [Unreleased]", "## Unreleased"), "changes/cloister-abc123.md": entry("2026-12", "A sound entry") });
  assert.throws(() => fold(unsectioned), /CHANGELOG\.md: it has no `## \[Unreleased\]` section/);
  assert.ok(existsSync(join(unsectioned, "changes/cloister-abc123.md")));

  // An entry folded already, whose file is still there, is not written twice.
  const twice = repository(t, { "CHANGELOG.md": LOG, "changes/cloister-abc123.md": entry("2026-12", "The newest entry") });
  assert.throws(() => fold(twice), /CHANGELOG\.md already holds an entry headed "### 2026-12 — The newest entry"/);
  assert.equal(readFileSync(join(twice, "CHANGELOG.md"), "utf8"), LOG);
});

/**
 * `entry` and each module of this tree it imports, and each they import, read
 * with TypeScript's parser. A module that loads code by a name it computes is
 * refused: what it loads could not be copied.
 */
function withImports(entry) {
  const modules = new Set();
  const visit = (path) => {
    if (modules.has(path)) return;
    modules.add(path);
    const { specifiers, loaders } = readImports(path, readFileSync(join(ROOT, path), "utf8"));
    assert.deepEqual(loaders, [], `${path} loads only modules it names`);
    for (const spec of specifiers) if (spec.startsWith(".")) visit(posix.join(posix.dirname(path), spec));
  };
  visit(entry);
  return [...modules];
}

test("the command folds this tree's entries, or says there are none", (t) => {
  // The command folds the tree it lies in, so it is run from a copy: itself
  // and each module of this tree it imports, in a tree of this test's.
  const COMMAND = withImports("gen/changelog-fold.mjs");
  assert.ok(COMMAND.includes("lint/changelog-fragments.mjs"), "the command's imports are read");
  const root = repository(t, {
    "CHANGELOG.md": LOG,
    "changes/cloister-abc123.md": entry("2026-12", "From one change"),
    ...Object.fromEntries(COMMAND.map((path) => [path, readFileSync(join(ROOT, path), "utf8")])),
  });
  const run = () => spawnSync(process.execPath, [join(root, "gen/changelog-fold.mjs")], { cwd: root, encoding: "utf8" });

  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, "changelog-fold: wrote 1 entry into CHANGELOG.md and deleted its file:\n  changes/cloister-abc123.md\n");
  assert.ok(readFileSync(join(root, "CHANGELOG.md"), "utf8").includes("### 2026-12 — From one change\n"));
  assert.equal(existsSync(join(root, "changes/cloister-abc123.md")), false);

  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, "changelog-fold: nothing to fold — changes/ holds no entry\n");

  write(root, { "changes/cloister-abc124.md": "no heading\n" });
  gitIn(root)("add", "-A");
  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^changelog-fold: nothing is folded: lint:changelog-fragments refuses the tree\n {2}✘ changes\/cloister-abc124\.md: /);
});

test("two changes that each add an entry merge in either order, where two edits of CHANGELOG.md conflict", (t) => {
  const root = repository(t, { "CHANGELOG.md": LOG, "changes/README.md": "# Pending CHANGELOG entries\n" });
  const git = gitIn(root);
  git("commit", "-q", "-m", "base");

  /** A branch off `main` that makes `change` and commits it. */
  const branch = (name, change) => {
    git("checkout", "-q", "-b", name, "main");
    change();
    git("add", "-A");
    git("commit", "-q", "-m", name);
  };
  const top = (title) => () => write(root, { "CHANGELOG.md": LOG.replace("## 2026-12\n\n", () => `## 2026-12\n\n### 2026-12 — ${title}\n\n- What changed.\n\n`) });

  branch("file-a", () => write(root, { "changes/cloister-aaaaaa.md": entry("2026-12", "From change A") }));
  branch("file-b", () => write(root, { "changes/cloister-bbbbbb.md": entry("2026-12", "From change B") }));
  branch("edit-a", top("From change A"));
  branch("edit-b", top("From change B"));

  /** Merges `names` into a new branch off `main`, in order; returns the tree, or the files in conflict. */
  const merged = (into, ...names) => {
    git("checkout", "-q", "-b", into, "main");
    for (const name of names) {
      const merge = spawnSync("git", ["merge", "-q", "--no-edit", name], { cwd: root, encoding: "utf8", env: GIT_ENV });
      if (merge.status !== 0) {
        const conflicts = git("diff", "--name-only", "--diff-filter=U").trim().split("\n");
        git("merge", "--abort");
        return { conflicts };
      }
    }
    return { tree: git("rev-parse", "HEAD^{tree}").trim() };
  };

  // The control: the fixture is one in which a conflict shows.
  assert.deepEqual(merged("edits", "edit-a", "edit-b"), { conflicts: ["CHANGELOG.md"] });

  const ab = merged("files-ab", "file-a", "file-b");
  const ba = merged("files-ba", "file-b", "file-a");
  assert.ok(ab.tree, `A then B merges: ${JSON.stringify(ab)}`);
  assert.deepEqual(ba, ab, "B then A merges, to the same tree");

  // And the merged tree folds to one changelog, whichever order it was merged in.
  assert.deepEqual(fold(root), ["changes/cloister-aaaaaa.md", "changes/cloister-bbbbbb.md"]);
  assert.equal(
    readFileSync(join(root, "CHANGELOG.md"), "utf8"),
    LOG.replace("## 2026-12\n\n", "## 2026-12\n\n### 2026-12 — From change A\n\n- What changed.\n\n### 2026-12 — From change B\n\n- What changed.\n\n"),
  );
});
