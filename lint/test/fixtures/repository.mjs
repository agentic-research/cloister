// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A git repository a test writes, for a rail that reads the tree as git lists
// it (`trackedFiles`, lint/lib/tracked-files.mjs). A test that needs one makes
// it here, and runs git in it with `gitIn`.
//
// That git reads nothing of the machine it runs on. It runs with none of git's
// own variables (`withoutRepositoryVariables`, cli/lib/git-env.mjs): a hook
// gives the programs it starts its repository's, and with them git would write
// that repository's index rather than the fixture's. It reads no global or
// system configuration, so a commit is signed, or a line ending converted,
// only where the fixture says so, and it commits as a fixed author. Each run
// is bounded, so a git that waits fails the test rather than hanging it.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { withoutRepositoryVariables } from "../../../cli/lib/git-env.mjs";

/**
 * A git repository holding `files` (each path's text, or its bytes), each one
 * tracked unless `untracked` names it, on the branch `main`, removed once the
 * test ends.
 *
 * @param {{ after: (fn: () => void) => void }} t the test, or what holds the hook that runs once it ends
 * @param {Record<string, string | Uint8Array>} files
 * @param {{ untracked?: string[] }} [options]
 * @returns {string} the repository's directory
 */
export function repository(t, files, { untracked = [] } = {}) {
  for (const path of untracked) {
    if (!Object.hasOwn(files, path)) throw new Error(`untracked names ${path}, which is no file the repository holds`);
  }
  const dir = mkdtempSync(join(tmpdir(), "repository-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), contents);
  }
  gitIn(dir, "init", "-q", "--initial-branch=main");
  const tracked = Object.keys(files).filter((path) => !untracked.includes(path));
  if (tracked.length > 0) gitIn(dir, "add", "--", ...tracked);
  return dir;
}

/**
 * Run git in `dir` as `repository` does, and return what it printed, or throw
 * what it said.
 *
 * @param {string} dir
 * @param {...string} args
 * @returns {string}
 */
export function gitIn(dir, ...args) {
  const run = spawnSync("git", args, { cwd: dir, env: gitEnv(), encoding: "utf8", timeout: 30_000 });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")} in ${dir}: ${run.error?.message ?? run.stderr}`);
  return run.stdout;
}

/** The environment `gitIn` runs git in: the test's, less what would tie it to this machine. */
export function gitEnv() {
  return {
    ...withoutRepositoryVariables(),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
}
