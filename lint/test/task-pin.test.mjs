// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The gate runs on a Task that runs every task it is asked for.
//
// `task lint` skips a task whose `sources:` have not changed since it last
// ran, and Task keeps that record under `.task/`. Before v3.55.0 Task also
// wrote the record when it was asked only to list tasks as JSON, and ran
// nothing (go-task/task#3109: "Fixed a task not running after its sources
// changed when `--list --json` was run in between"). A checkout that listed
// first then found its tasks up to date.
//
// `lint:doc-invocations` lists tasks that way, to hold the task names the
// docs use. It landed in 3ae0576 on 2026-11-21. CI installed Task by the
// range `3.x`, which resolved to 3.54.0, so from that commit CI's `lint` job
// reported `type-check`, `test` and `rs:host-runtime:test` up to date in a
// fresh checkout and passed without running them. It ran them again when the
// range began to resolve to 3.55.0. No commit to this repository did either.
// CHANGELOG.md has the account.
//
// What holds it now:
//
//   - the root Taskfile states the first sound release as its `version`. Task
//     refuses a Taskfile newer than itself, and an included Taskfile whose
//     version is not the root's, so an older Task stops with a message and
//     runs nothing. That also covers an editor that lists tasks in the
//     background, which is the case the upstream fix names and one that no
//     change to this repository's own listing could reach. Both refusals are
//     Task's, and both are tried here on the Task that is running;
//   - on the Task that is running, a listing leaves a changed task to run;
//   - CI and the install image install one exact release, no older than the
//     one the Taskfiles state.
//
// Run with:
//   node --test lint/test/task-pin.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path) => readFileSync(join(REPO, path), "utf8");

/** The first Task release whose JSON listing leaves a task's record alone. */
const FIRST_SOUND = "3.55.0";

/** `<major>.<minor>` or `<major>.<minor>.<patch>` as three numbers, or null when `text` is neither. */
function release(text) {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
}

/** Negative, zero or positive as release `a` is older than, the same as or newer than `b`. */
function compare(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/** The root Taskfile's `version`, as written. */
const STATED = parse(read("Taskfile.yml")).version;

/** A new directory holding `files` (path to text), removed when `t` ends. */
function project(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-task-pin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** Run the Task on PATH in `dir`. */
const task = (dir, ...args) => spawnSync("task", args, { cwd: dir, encoding: "utf8" });

/** The release of the Task on PATH, as three numbers. */
function running() {
  const asked = spawnSync("task", ["--version"], { encoding: "utf8" });
  assert.equal(asked.status, 0, `\`task --version\` failed: ${asked.stderr || asked.error}`);
  const found = release(asked.stdout.trim());
  assert.ok(found, `\`task --version\` printed ${JSON.stringify(asked.stdout)}, which is not a release number`);
  return found;
}

test("the Taskfiles state a version no older than the first sound release", () => {
  // Quoted, because YAML reads a bare 3.60 as the number 3.6.
  assert.equal(typeof STATED, "string", `Taskfile.yml's version is ${JSON.stringify(STATED)}, which YAML did not read as a string. Quote it.`);
  const stated = release(STATED);
  assert.ok(stated, `Taskfile.yml's version is ${JSON.stringify(STATED)}, which is not <major>.<minor> or <major>.<minor>.<patch>`);
  assert.ok(
    compare(stated, release(FIRST_SOUND)) >= 0,
    `Taskfile.yml states version ${STATED}, so a Task older than ${FIRST_SOUND} runs it. ` +
      "Such a Task marks a task up to date when an editor, or lint:doc-invocations, lists the tasks as JSON, and then skips it.",
  );
});

test("Task refuses a Taskfile newer than itself, and an included Taskfile that states another version", (t) => {
  // The two refusals the version rests on. They are Task's, so they are tried
  // on the Task that is running, not assumed of it.
  const [major, minor] = running();
  const newer = `${major}.${minor + 1}`;
  const says = (version) => `version: "${version}"\ntasks:\n  hello:\n    cmds:\n      - echo ran-hello\n`;

  const ahead = task(project(t, { "Taskfile.yml": says(newer) }), "hello");
  assert.notEqual(ahead.status, 0, `Task ${major}.${minor} ran a Taskfile that states version ${newer}`);
  assert.doesNotMatch(ahead.stdout, /ran-hello/);

  const including = `version: "${major}.${minor}"\nincludes:\n  sub:\n    taskfile: ./sub/Taskfile.yml\n    flatten: true\ntasks:\n  outer:\n    cmds:\n      - echo ran-outer\n`;
  const mixed = task(project(t, { "Taskfile.yml": including, "sub/Taskfile.yml": says(`${major}.0`) }), "outer");
  assert.notEqual(mixed.status, 0, `Task ${major}.${minor} ran a Taskfile that includes one stating another version, so the root's version does not speak for the files it includes`);
  assert.doesNotMatch(mixed.stdout, /ran-outer/);
});

test("on the Task that is running, listing tasks as JSON leaves a changed task to run", (t) => {
  const dir = project(t, {
    "Taskfile.yml": `version: "${STATED}"\ntasks:\n  cached:\n    sources:\n      - input.txt\n    cmds:\n      - echo ran-cached\n`,
    "input.txt": "one\n",
  });
  const list = () => {
    const listed = task(dir, "--list-all", "--json");
    assert.equal(listed.status, 0, `\`task --list-all --json\` failed: ${listed.stderr}`);
    assert.deepEqual(JSON.parse(listed.stdout).tasks.map(({ name }) => name), ["cached"]);
  };
  const run = () => {
    const ran = task(dir, "cached");
    assert.equal(ran.status, 0, `\`task cached\` failed: ${ran.stderr}`);
    return /^ran-cached$/m.test(ran.stdout);
  };

  // A fresh checkout: nothing has run, and the listing comes first.
  list();
  assert.ok(run(), "Task listed a task that had never run, then reported it up to date and skipped it");

  // The record is kept: unchanged sources are skipped. Without this, the
  // assertions around it would pass on a Task that caches nothing.
  assert.ok(!run(), "Task ran a task again whose sources had not changed, so this test cannot tell a listing from a run");

  // A change, then a listing, then the run.
  writeFileSync(join(dir, "input.txt"), "two\n");
  list();
  assert.ok(run(), "Task listed a task whose sources had changed, then reported it up to date and skipped it");
});

/** Every step of every workflow that installs Task. */
function taskSetupSteps() {
  const dir = join(REPO, ".github", "workflows");
  const steps = [];
  for (const file of readdirSync(dir).filter((name) => /\.ya?ml$/.test(name)).sort()) {
    const workflow = parse(readFileSync(join(dir, file), "utf8"));
    for (const [job, body] of Object.entries(workflow.jobs ?? {})) {
      for (const step of body.steps ?? []) {
        if (typeof step.uses === "string" && step.uses.startsWith("arduino/setup-task@")) {
          steps.push({ step, where: `${file} job ${job}` });
        }
      }
    }
  }
  return steps;
}

test("CI and the install image install one exact Task release, no older than the Taskfiles state", () => {
  const steps = taskSetupSteps();
  assert.ok(steps.length > 0, "no workflow step uses arduino/setup-task, so this test reads nothing");

  const refs = [...new Set(steps.map(({ step }) => step.uses))];
  assert.equal(refs.length, 1, `the workflows install Task with ${refs.length} different actions: ${refs.join(", ")}`);
  assert.match(refs[0], /^arduino\/setup-task@[0-9a-f]{40}$/, `${refs[0]} is not pinned to a full commit`);

  for (const { step, where } of steps) {
    // A range moves with every Task release, and no commit records the move.
    assert.equal(typeof step.with?.version, "string", `${where} passes arduino/setup-task the version ${JSON.stringify(step.with?.version)}, which YAML did not read as a string`);
    assert.match(step.with.version, /^\d+\.\d+\.\d+$/, `${where} installs Task ${JSON.stringify(step.with.version)}, which is not one release`);
  }
  const versions = [...new Set(steps.map(({ step }) => step.with.version))];
  assert.equal(versions.length, 1, `the workflows install ${versions.length} Task releases: ${versions.join(", ")}`);
  const [pinned] = versions;

  // The install image names the release once and builds each download from it.
  const dockerfile = read("test/install-image/Dockerfile");
  const named = dockerfile.split("\n").filter((line) => line.startsWith("ARG TASK_VERSION"));
  assert.deepEqual(named, [`ARG TASK_VERSION=${pinned}`], `test/install-image/Dockerfile does not state the release CI installs (${pinned}) once, as \`ARG TASK_VERSION=${pinned}\``);
  const count = (text) => dockerfile.split(text).length - 1;
  const downloads = count("go-task/task/releases/download/");
  assert.ok(downloads > 0, "test/install-image/Dockerfile downloads no Task release, so this test reads nothing");
  assert.equal(count("go-task/task/releases/download/v${TASK_VERSION}/"), downloads, "test/install-image/Dockerfile downloads a Task release it does not build from ${TASK_VERSION}");

  const stated = typeof STATED === "string" ? release(STATED) : null;
  assert.ok(stated, `Taskfile.yml's version is ${JSON.stringify(STATED)}, so there is no release to hold ${pinned} to`);
  assert.ok(
    compare(release(pinned), stated) >= 0,
    `CI and the install image install Task ${pinned}, which the Taskfiles (version ${STATED}) refuse to run on`,
  );
});
