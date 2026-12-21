// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The files git tracks, which is what a rail means by "the tree": an
// untracked scratch file is not something a reader of the repository can
// open, so a citation to one is as stale as a citation to nothing.
//
// Git lists the repository at the root it is given, whatever repository the
// environment names: a hook, an alias and `git rebase --exec` give each
// program they start git's variables for their own repository, and with one
// of them set git would answer for that repository instead
// (cli/lib/git-env.mjs).
//
// Each git call is written where it runs, with its arguments in view: that is
// where lint:structured-parse reads a listing's pathspecs, and so what each
// file a rail reads from it is (lint/lib/read-flow.mjs).

import { execFileSync } from "node:child_process";
import { posix } from "node:path";

import { withoutRepositoryVariables } from "../../cli/lib/git-env.mjs";

/**
 * Every tracked file, relative to `root`, optionally narrowed by git
 * pathspecs. `--` ends git's options either way, and with no pathspec after
 * it git lists every file.
 */
export function trackedFiles(root, ...pathspecs) {
  const args = ["ls-files", "-z", "--", ...pathspecs];
  return execFileSync("git", args, { cwd: root, encoding: "utf8", env: withoutRepositoryVariables() })
    .split("\0")
    .filter(Boolean);
}

/**
 * Every tracked file that is text, relative to `root`: each one whose `text`
 * attribute `.gitattributes` does not unset. A file says it is not text with
 * `-text`, as dolt's storage does, so which files are text is declared, not
 * guessed from their bytes.
 */
export function trackedTextFiles(root) {
  const files = trackedFiles(root);
  const answers = execFileSync("git", ["check-attr", "-z", "--stdin", "text"], {
    cwd: root,
    encoding: "utf8",
    env: withoutRepositoryVariables(),
    input: files.join("\0"),
  }).split("\0");
  // git answers each path with three fields: the path, the attribute and its state.
  const notText = new Set();
  for (let at = 0; at + 2 < answers.length; at += 3) if (answers[at + 2] === "unset") notText.add(answers[at]);
  return files.filter((file) => !notText.has(file));
}

/**
 * The names of the directories a test's files are kept in, each where a test
 * runner here reads its tests: `test` (each directory's own, and the Worker's,
 * which vitest's config includes), `tests` (a Rust crate's, by cargo's rule)
 * and `__tests__` (the vault's, which vitest's config includes too).
 */
export const TEST_DIRECTORIES = Object.freeze(["test", "tests", "__tests__"]);

/**
 * Whether the tracked file at `path` is a test's: it lies beneath a directory
 * TEST_DIRECTORIES names, or it is named as a test is, `<name>.test.<ending>`.
 * Only the path's own segments are read, so `attest.ts` and `contest/a.ts`
 * are no test's.
 */
export function isTestFile(path) {
  const directories = path.split("/");
  const name = directories.pop();
  return directories.some((directory) => TEST_DIRECTORIES.includes(directory)) ||
    posix.basename(name, posix.extname(name)).endsWith(".test");
}
