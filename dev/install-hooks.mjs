#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/install-hooks.mjs — `task install-hooks`: install each hook in
// dev/git-hooks where git runs it.
//
// Git runs a repository's hooks from one directory for all of its worktrees:
// the main checkout's .git/hooks, or core.hooksPath when it is set. `git
// rev-parse --git-path hooks` names that directory. This task used to link
// into `$(git rev-parse --git-dir)/hooks`, which from a linked worktree is
// that worktree's own directory under .git/worktrees, and git never reads
// hooks there, so the hook did not run.
//
// Because every worktree shares the directory, what is installed there is a
// short script, not a link. The script runs the hook of the checkout git runs
// it in, so each worktree runs its own branch's hook. Removing the worktree
// that ran this task breaks nothing, where a link into that worktree would be
// left dangling, and git skips a hook it cannot run without a word.
//
// A hook already there is replaced when it is this script, or when it is a
// link, which is what this task installed before. Anything else is a hook
// someone wrote: it is left as it is, and the task fails and names it.

import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";

/** Where the hooks are kept, relative to a checkout's root. */
export const HOOKS = "dev/git-hooks";

/** The script installed for the hook `name`: it runs the checkout's own. */
export function installedHook(name) {
  return [
    "#!/bin/sh",
    `# Installed by task install-hooks (dev/install-hooks.mjs): runs the ${HOOKS}/${name}`,
    "# of the checkout git runs this hook in.",
    `hook="$(git rev-parse --show-toplevel)/${HOOKS}/${name}"`,
    'if [ ! -x "$hook" ]; then',
    `  echo "${name}: this checkout has no $hook to run (git push --no-verify skips it)" >&2`,
    "  exit 1",
    "fi",
    'exec "$hook" "$@"',
    "",
  ].join("\n");
}

/** The directory git runs `root`'s hooks from. */
export function hooksDir(root) {
  const path = execFileSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: root, encoding: "utf8" }).trim();
  return resolve(root, path);
}

/** The file at `path` as lstat sees it, or null when there is none. */
function existing(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Install every hook in `root`'s dev/git-hooks into the directory git runs
 * hooks from, and return the paths written. A link is removed before the
 * script is written, so the file it points to is never written through.
 */
export function installHooks(root) {
  const dir = hooksDir(root);
  const names = readdirSync(join(root, HOOKS)).sort();
  const targets = names.map((name) => [name, join(dir, name), installedHook(name)]);
  for (const [, target, script] of targets) {
    const found = existing(target);
    if (found && !found.isSymbolicLink() && !(found.isFile() && readFileSync(target, "utf8") === script)) {
      throw new Error(`${target} is a hook this task did not install: move it aside, then run task install-hooks again`);
    }
  }
  mkdirSync(dir, { recursive: true });
  for (const [, target, script] of targets) {
    rmSync(target, { force: true });
    writeFileSync(target, script);
    chmodSync(target, 0o755);
  }
  return targets.map(([, target]) => target);
}

export function main(root = process.cwd(), { out = process.stdout, err = process.stderr } = {}) {
  try {
    for (const target of installHooks(root)) {
      out.write(`▸ installed ${target}: it runs the ${HOOKS} hook of the checkout git runs it in\n`);
    }
    return 0;
  } catch (error) {
    err.write(`install-hooks: ${error.message}\n`);
    return 1;
  }
}

if (startedAsScript(import.meta)) process.exitCode = main();
