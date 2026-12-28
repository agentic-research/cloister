// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Another repository's checkout, read as a record of it observed at one
// commit. smell-rule-kinship.mjs reads mache so, and timing-invariants.mjs
// notme.
//
// A checkout says something of a record only where its history reaches the
// commit the record was observed at. An older checkout, or another
// repository, holds files the record never described: compared with them, an
// older checkout reads as drift that never happened, and one from before a
// file moved reads as no checkout at all. So a file is read from the commit
// checked out there, never from its working tree, and only when git says that
// commit descends from the recorded one (`git merge-base --is-ancestor`).
// Where its history does not reach the recorded commit, or git cannot tell,
// the checkout says nothing, and what it would have said is UNKNOWN, never
// satisfied. A checkout whose history reaches the commit and holds no file at
// a recorded path is drift: the repository moved or removed the file the
// record names.
//
// Where a checkout is, is one rule (`locateCheckout`). The rails that read
// ley-line-open's as it is, spec-citation.mjs and sibling-bead-refs.mjs, find
// it by `locateLlo`.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { withoutRepositoryVariables } from "../../cli/lib/git-env.mjs";

/** A git run that had to succeed and did not: the toolchain failed, not the record. */
export class CheckoutReadError extends Error {}

/** This checkout. */
const REPO_ROOT = resolve(import.meta.dirname, "../..");

/**
 * Where a checkout of `name` may be: beside the checkout at `repoRoot`, and,
 * where that is a worktree, beside its repository's main one, whose `.git` the
 * worktrees share. A worktree may be anywhere.
 */
function besideThis(name, { env, repoRoot }) {
  const shared = gitAt(repoRoot, env, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const main = shared.error === undefined && shared.status === 0 ? [dirname(shared.stdout.trimEnd())] : [];
  return [...new Set([repoRoot, ...main].map((root) => resolve(root, "..", name)))];
}

/**
 * The checkout to read: the one `variable` names in `env`, else `name` beside
 * `repoRoot` (`besideThis`). `root` is null when there is none to read, and
 * `why` says what was found instead. Whether what is there reaches a record is
 * `filesAtRecordedCommit`'s to say.
 *
 * @param {{ name: string, variable: string, env: Record<string, string | undefined>, repoRoot: string }} options
 * @returns {{ root: string, why: null } | { root: null, why: string }}
 */
export function locateCheckout({ name, variable, env, repoRoot }) {
  const explicit = env[variable];
  if (explicit) {
    return existsSync(explicit) ? { root: explicit, why: null } : { root: null, why: `${variable}=${explicit} names nothing` };
  }
  const siblings = besideThis(name, { env, repoRoot });
  const root = siblings.find((at) => existsSync(at));
  return root === undefined
    ? { root: null, why: `no ${variable} set and no ${name} checkout at ${siblings.join(" or ")}` }
    : { root, why: null };
}

/** The ley-line-open checkout to read (`locateCheckout`): CLOISTER_LLO_ROOT's, else the one beside this checkout. */
export function locateLlo({ env = process.env, repoRoot = REPO_ROOT } = {}) {
  return locateCheckout({ name: "ley-line-open", variable: "CLOISTER_LLO_ROOT", env, repoRoot });
}

/**
 * Whether a rail that finds no ley-line-open checkout fails rather than skips
 * what needs one. CI's llo-checked job clones it at the pinned tag for these
 * rails, so a missing one there is a broken job.
 */
export function lloRequired(env = process.env) {
  return env.CLOISTER_LLO_REQUIRED === "1";
}

/**
 * Run git in `root` as a reader: with none of git's repository variables, so
 * that a hook's repository is not the one read (cli/lib/git-env.mjs), and
 * with no optional lock, so that reading another checkout never writes it.
 * Each run is bounded, so a git that waits fails rather than hangs.
 */
function gitAt(root, env, args) {
  return spawnSync("git", ["-C", root, ...args], {
    env: { ...withoutRepositoryVariables(env), GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8",
    timeout: 30_000,
  });
}

/** What a git run that failed said, in one line. */
function failure(run) {
  return run.error?.message ?? (run.stderr.trim().split("\n")[0] || `exit ${run.status}`);
}

/** The output of a git run in `root` that must succeed. */
function gitOut(root, env, args) {
  const run = gitAt(root, env, args);
  if (run.error !== undefined || run.status !== 0) {
    throw new CheckoutReadError(`git ${args[0]} in ${root}: ${failure(run)}`);
  }
  return run.stdout;
}

/**
 * What the checkout of `repo` at `root` holds at each of `paths`, read from
 * the commit checked out there when that commit descends from `commit`.
 *
 * It is `{ reached: false, why }` when the history at `root` does not reach
 * `commit`, or git cannot tell. Otherwise it is `{ reached: true, at, files }`:
 * `at` is the commit read, and `files` maps each path to `{ text }`, or to
 * `{ problem }` when that commit holds no file there, which is drift.
 *
 * @param {string} root
 * @param {{ repo: string, commit: string, paths: string[], env: Record<string, string | undefined> }} options
 * @returns {{ reached: false, why: string } | { reached: true, at: string, files: Map<string, { text: string } | { problem: string }> }}
 */
export function filesAtRecordedCommit(root, { repo, commit, paths, env }) {
  const recorded = commit.slice(0, 7);
  const descends = gitAt(root, env, ["merge-base", "--is-ancestor", commit, "HEAD"]);
  if (descends.error === undefined && descends.status === 1) {
    return {
      reached: false,
      why: `the history at ${root} does not reach ${repo} ${recorded}, the commit the record was observed at`,
    };
  }
  if (descends.error !== undefined || descends.status !== 0) {
    return {
      reached: false,
      why: `git cannot tell whether the history at ${root} reaches ${repo} ${recorded}: ${failure(descends)}`,
    };
  }
  const at = gitOut(root, env, ["rev-parse", "--verify", "HEAD"]).trim();
  const files = new Map();
  for (const path of paths) {
    const entries = gitOut(root, env, ["ls-tree", "-z", "HEAD", "--", path]).split("\0").filter(Boolean);
    if (entries.length === 0) {
      files.set(path, {
        problem: `${path} is not in ${repo} at ${at.slice(0, 7)}, which descends from ${recorded}: ${repo} moved or removed it`,
      });
      continue;
    }
    const [, type, object] = entries[0].slice(0, entries[0].indexOf("\t")).split(" ");
    if (type !== "blob") {
      files.set(path, { problem: `${path} is a ${type} in ${repo} at ${at.slice(0, 7)}, not a file` });
      continue;
    }
    files.set(path, { text: gitOut(root, env, ["cat-file", "blob", object]) });
  }
  return { reached: true, at, files };
}
