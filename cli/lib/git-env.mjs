// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The environment to run git with in a repository of one's own choosing.
//
// Git exports the variables that locate a repository to each program it
// starts: a hook, an alias, `git rebase --exec`. With one of them set, the
// working directory no longer chooses the repository, so git run from a hook
// for a directory of the program's own answered for the hook's repository
// instead, and a `git add` wrote the hook's index (cloister-10804d).
// githooks(5) advises such a program to clear each variable git names as
// local to a repository, which `git rev-parse --local-env-vars` lists, and
// the pre-push hook does (dev/git-hooks/pre-push). Each program here clears
// the same list, read from git, so none keeps a copy of it.

import { spawnSync } from "node:child_process";

/** @type {string[] | undefined} */
let localNames;

/**
 * The variables git names as local to a repository, read from git once.
 * Where git cannot be run, no variable is git's: a program that then runs
 * git fails there, as it would have.
 *
 * @returns {string[]}
 */
export function repositoryVariables() {
  if (localNames === undefined) {
    const listed = spawnSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" });
    if (listed.error?.code === "ENOENT") return [];
    if (listed.error !== undefined || listed.status !== 0) {
      throw new Error(`git rev-parse --local-env-vars: ${listed.error?.message ?? (listed.stderr.trim() || `exit ${listed.status}`)}`);
    }
    localNames = listed.stdout.split("\n").filter(Boolean);
  }
  return localNames;
}

/**
 * `env` without the variables git names as local to a repository, so git run
 * with it finds the repository from its working directory.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string | undefined>}
 */
export function withoutRepositoryVariables(env = process.env) {
  const local = new Set(repositoryVariables());
  return Object.fromEntries(Object.entries(env).filter(([name]) => !local.has(name)));
}
