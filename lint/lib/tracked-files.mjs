// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The files git tracks, which is what a rail means by "the tree": an
// untracked scratch file is not something a reader of the repository can
// open, so a citation to one is as stale as a citation to nothing.

import { execFileSync } from "node:child_process";

/**
 * Every tracked file, relative to `root`, optionally narrowed by git
 * pathspecs. `--` ends git's options either way, and with no pathspec after
 * it git lists every file.
 */
export function trackedFiles(root, ...pathspecs) {
  const args = ["ls-files", "-z", "--", ...pathspecs];
  return execFileSync("git", args, { cwd: root, encoding: "utf8" })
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
    input: files.join("\0"),
  }).split("\0");
  // git answers each path with three fields: the path, the attribute and its state.
  const notText = new Set();
  for (let at = 0; at + 2 < answers.length; at += 3) if (answers[at + 2] === "unset") notText.add(answers[at]);
  return files.filter((file) => !notText.has(file));
}
