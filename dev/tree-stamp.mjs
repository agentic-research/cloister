#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The tree stamp: the one way the gate skips a task that makes no file
// (cloister-ca2582).
//
// Task skips a task as up to date when the files its `sources:` name are
// unchanged. That fits a build, whose sources are what its outputs are made
// from. It did not fit the checks that had a list: a check reads what it
// reads, and the lists named less. Traced, most of the checks `task lint` ran
// read a file their list left out, so changing that file left the check "up
// to date" and the gate passed without running it. The lists also ignore a
// task's arguments, so `task inputs:pull -- <name>` did nothing after any
// earlier pull.
//
// So a task that makes no file has no `sources:`, and most run every time. A
// slow one is skipped only when nothing it could read has changed: its
// `status:` is `check`, and it records a pass with `begin` and `commit`. The
// stamp is a digest of the whole tree as git sees it, every file it would add
// (tracked, and untracked but not ignored) with its content, executable bit or
// link target, and of the Node that runs the task and every CLOISTER_
// variable in its environment. It reads more than any one task does, so a
// change re-runs a task that did not need it; no change skips one that did.
//
//   check <task>   exits 0 when <task> passed on the tree as it is now
//   begin <task>   notes the tree a run of <task> starts on
//   commit <task>  records the pass, when the tree is the one the run began
//                  on; a run during which the tree changed is not recorded
//
// What the stamp does not read: an ignored file (node_modules and rs/target
// are made from tracked files it does read), a program on PATH, a checkout
// beside this one, and any variable outside CLOISTER_. After changing one,
// `task --force <task>` runs it. CI starts with no stamp, so it runs every
// task. Stamps are kept in .task/stamps, beside Task's own records.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeGeneratedFile } from "../cli/lib/atomic-write.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

/**
 * The environment git is run with: this process's, without git's own
 * variables. Inside a git hook git exports GIT_DIR and GIT_INDEX_FILE, and
 * with those set the working directory no longer chooses the repository
 * (cloister-10804d, as `withoutGitEnv` in cli/commands/inspect.mjs). Every
 * GIT_ variable is dropped, so nothing here tracks git's list.
 */
export function gitEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("GIT_")));
}

/** The root of the checkout `dir` is in. */
export function checkoutRoot(dir = process.cwd()) {
  return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", env: gitEnv() }).trim();
}

/** Each part with its length before it, so no two lists of parts hash alike. */
function put(hash, ...parts) {
  for (const part of parts) {
    const bytes = Buffer.isBuffer(part) ? part : Buffer.from(String(part), "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hash.update(length);
    hash.update(bytes);
  }
}

/**
 * The digest of the tree at `root` and of what runs a task in it: every path
 * git lists as tracked, or untracked and not ignored, with what is there now
 * (a file's content and executable bit, a link's target, or nothing); the
 * runtime's version, platform and architecture; and each CLOISTER_ variable.
 * Paths are kept as git's bytes, so a name that is not UTF-8 is read as named.
 */
export function treeDigest(root, env = process.env, runtime = process) {
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    env: gitEnv(),
    maxBuffer: 1 << 30,
  });
  const paths = new Map();
  let start = 0;
  for (let end = listed.indexOf(0); end !== -1; start = end + 1, end = listed.indexOf(0, start)) {
    const path = listed.subarray(start, end);
    paths.set(path.toString("latin1"), path);
  }
  const hash = createHash("sha256");
  const rootBytes = Buffer.from(`${root}/`, "utf8");
  for (const key of [...paths.keys()].sort()) {
    const path = paths.get(key);
    const at = Buffer.concat([rootBytes, path]);
    let stat;
    try {
      stat = lstatSync(at);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      put(hash, "path", path, "absent");
      continue;
    }
    if (stat.isSymbolicLink()) {
      put(hash, "path", path, "link", readlinkSync(at, { encoding: "buffer" }));
    } else if (stat.isFile()) {
      const content = createHash("sha256").update(readFileSync(at)).digest();
      put(hash, "path", path, "file", stat.mode & 0o111 ? "x" : "-", content);
    } else {
      put(hash, "path", path, "other");
    }
  }
  put(hash, "runtime", runtime.version, runtime.platform, runtime.arch);
  for (const name of Object.keys(env).filter((n) => n.startsWith("CLOISTER_")).sort()) {
    put(hash, "env", name, env[name]);
  }
  return hash.digest("hex");
}

const stampFile = (root, task, suffix = "") => join(root, ".task", "stamps", `${encodeURIComponent(task)}${suffix}`);

function readText(file) {
  try {
    return readFileSync(file, "utf8").trim();
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** True when `task` passed on the tree at `root` as it is now. */
export function check(task, root, env = process.env, runtime = process) {
  const stamp = readText(stampFile(root, task));
  return stamp !== null && stamp === treeDigest(root, env, runtime);
}

/** Note the tree a run of `task` starts on. */
export function begin(task, root, env = process.env, runtime = process) {
  writeGeneratedFile(stampFile(root, task, ".begin"), `${treeDigest(root, env, runtime)}\n`);
}

/**
 * Record that `task` passed, when the tree is the one its run began on.
 * Returns whether it recorded the pass.
 */
export function commit(task, root, env = process.env, runtime = process) {
  const began = readText(stampFile(root, task, ".begin"));
  rmSync(stampFile(root, task, ".begin"), { force: true });
  if (began === null || began !== treeDigest(root, env, runtime)) return false;
  writeGeneratedFile(stampFile(root, task), `${began}\n`);
  return true;
}

const USAGE = "usage: node dev/tree-stamp.mjs check|begin|commit <task>";

export function main(argv = process.argv.slice(2)) {
  const [verb, task, ...rest] = argv;
  if (!task || rest.length > 0 || !["check", "begin", "commit"].includes(verb)) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const root = checkoutRoot();
  if (verb === "check") return check(task, root) ? 0 : 1;
  if (verb === "begin") {
    begin(task, root);
    return 0;
  }
  if (!commit(task, root)) {
    process.stdout.write(`tree-stamp: ${task} passed, but not on one tree from start to end, so the pass is not recorded and the next run runs it again\n`);
  }
  return 0;
}

if (startedAsScript(import.meta)) process.exitCode = main();
