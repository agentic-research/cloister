// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The tree stamp (dev/tree-stamp.mjs) lets a task be skipped only when it
// passed on the tree as it is now. Each test makes a git repository in the
// run's temp directory, records a pass, then changes one thing the stamp
// reads, or one it leaves out, and asks whether the pass still holds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withoutRepositoryVariables } from "../../cli/lib/git-env.mjs";
import { begin, check, commit } from "../tree-stamp.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(ROOT, "dev/tree-stamp.mjs");
const NODE = { version: "v22.0.0", platform: "linux", arch: "x64" };

/** A repository with a tracked file, a tracked script, a tracked link and an ignore file. */
function repository(t) {
  const dir = mkdtempSync(join(tmpdir(), "tree-stamp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: withoutRepositoryVariables(), stdio: "pipe" });
  git("init", "-q");
  writeFileSync(join(dir, ".gitignore"), "ignored/\n.task/\n");
  writeFileSync(join(dir, "a.txt"), "a\n");
  writeFileSync(join(dir, "run.sh"), "#!/bin/sh\n");
  symlinkSync("a.txt", join(dir, "link"));
  git("add", "-A");
  return { dir, git };
}

/** Record a pass on the tree as it is, and check it holds. */
function pass(dir, env = {}) {
  begin("suite", dir, env, NODE);
  assert.equal(commit("suite", dir, env, NODE), true);
  assert.equal(check("suite", dir, env, NODE), true);
}

test("no task has passed on a tree that was never stamped", (t) => {
  const { dir } = repository(t);
  assert.equal(check("suite", dir, {}, NODE), false);
});

test("a change to a tracked file's content, mode or link undoes the pass, and undoing the change restores it", (t) => {
  const { dir } = repository(t);
  pass(dir);
  const changes = [
    [() => writeFileSync(join(dir, "a.txt"), "b\n"), () => writeFileSync(join(dir, "a.txt"), "a\n")],
    [() => chmodSync(join(dir, "run.sh"), 0o755), () => chmodSync(join(dir, "run.sh"), 0o644)],
    [
      () => {
        unlinkSync(join(dir, "link"));
        symlinkSync("run.sh", join(dir, "link"));
      },
      () => {
        unlinkSync(join(dir, "link"));
        symlinkSync("a.txt", join(dir, "link"));
      },
    ],
    [() => unlinkSync(join(dir, "a.txt")), () => writeFileSync(join(dir, "a.txt"), "a\n")],
  ];
  for (const [change, undo] of changes) {
    change();
    assert.equal(check("suite", dir, {}, NODE), false, `${change} left the pass standing`);
    undo();
    assert.equal(check("suite", dir, {}, NODE), true, `${undo} did not restore the pass`);
  }
});

test("an untracked file undoes the pass, in a new directory too; an ignored one does not", (t) => {
  const { dir } = repository(t);
  pass(dir);
  writeFileSync(join(dir, "new.txt"), "new\n");
  assert.equal(check("suite", dir, {}, NODE), false);
  rmSync(join(dir, "new.txt"));
  mkdirSync(join(dir, "fresh"));
  writeFileSync(join(dir, "fresh", "file.txt"), "new\n");
  assert.equal(check("suite", dir, {}, NODE), false);
  rmSync(join(dir, "fresh"), { recursive: true });
  assert.equal(check("suite", dir, {}, NODE), true);
  mkdirSync(join(dir, "ignored"));
  writeFileSync(join(dir, "ignored", "out.bin"), "anything\n");
  assert.equal(check("suite", dir, {}, NODE), true);
});

test("a name git lists as bytes that are not UTF-8 is read as named", { skip: process.platform !== "linux" && "only Linux file systems take a name that is not UTF-8" }, (t) => {
  const { dir } = repository(t);
  const name = Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0x6e, 0xe9, 0x2e, 0x74, 0x78, 0x74])]);
  writeFileSync(name, "one\n");
  pass(dir);
  writeFileSync(name, "two\n");
  assert.equal(check("suite", dir, {}, NODE), false);
});

test("the Node that runs the task and each CLOISTER_ variable are read; no other variable is", (t) => {
  const { dir } = repository(t);
  pass(dir, { CLOISTER_LLO_REQUIRED: "1", HOME: "/one" });
  assert.equal(check("suite", dir, { CLOISTER_LLO_REQUIRED: "1", HOME: "/two" }, NODE), true);
  assert.equal(check("suite", dir, {}, NODE), false);
  assert.equal(check("suite", dir, { CLOISTER_LLO_REQUIRED: "1", CLOISTER_STRACE_REQUIRED: "1" }, NODE), false);
  for (const field of ["version", "platform", "arch"]) {
    assert.equal(check("suite", dir, { CLOISTER_LLO_REQUIRED: "1" }, { ...NODE, [field]: "other" }), false, field);
  }
});

test("a run during which the tree changed records no pass, for either tree", (t) => {
  const { dir } = repository(t);
  begin("suite", dir, {}, NODE);
  writeFileSync(join(dir, "a.txt"), "edited mid-run\n");
  assert.equal(commit("suite", dir, {}, NODE), false);
  assert.equal(check("suite", dir, {}, NODE), false);
  writeFileSync(join(dir, "a.txt"), "a\n");
  assert.equal(check("suite", dir, {}, NODE), false);
});

test("a commit with no begin records nothing", (t) => {
  const { dir } = repository(t);
  assert.equal(commit("suite", dir, {}, NODE), false);
  assert.equal(check("suite", dir, {}, NODE), false);
});

test("each task's pass is its own", (t) => {
  const { dir } = repository(t);
  pass(dir);
  assert.equal(check("test:node", dir, {}, NODE), false);
});

test("the command reads the checkout it is run in, inside a git hook too", (t) => {
  const { dir } = repository(t);
  const other = repository(t);
  other.git("rm", "-q", "--cached", "a.txt");
  writeFileSync(join(other.dir, ".git", "info", "exclude"), "a.txt\n");
  // What a hook in another repository exports (githooks(5) names GIT_DIR and
  // GIT_WORK_TREE). That repository neither tracks a.txt nor lists it as
  // untracked, so a stamp git answered from it would never read a.txt here.
  const env = {
    ...process.env,
    GIT_DIR: join(other.dir, ".git"),
    GIT_WORK_TREE: other.dir,
    GIT_INDEX_FILE: join(other.dir, ".git", "index"),
  };
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, env, encoding: "utf8" });
  assert.equal(run("check", "suite").status, 1);
  assert.equal(run("begin", "suite").status, 0);
  assert.equal(run("commit", "suite").status, 0);
  assert.equal(run("check", "suite").status, 0);
  writeFileSync(join(dir, "a.txt"), "b\n");
  assert.equal(run("check", "suite").status, 1, "a change to a file this checkout tracks left the pass standing");
  assert.equal(run("begin", "suite").status, 0);
  writeFileSync(join(dir, "a.txt"), "c\n");
  const unrecorded = run("commit", "suite");
  assert.equal(unrecorded.status, 0, "a run that passed is a pass, recorded or not");
  assert.match(unrecorded.stdout, /not recorded/);
  for (const args of [[], ["check"], ["stamp", "suite"], ["check", "suite", "extra"]]) {
    assert.equal(run(...args).status, 2, `${args.join(" ")} was taken`);
  }
});

test("this checkout ignores where the stamps are kept, so keeping one does not change the tree", () => {
  const ignored = spawnSync("git", ["check-ignore", "-q", ".task/stamps/test%3Anode"], { cwd: ROOT, env: withoutRepositoryVariables() });
  assert.equal(ignored.status, 0);
});
