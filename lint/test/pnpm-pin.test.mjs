// SPDX-License-Identifier: AGPL-3.0-or-later
//
// pnpm's version is written once: `packageManager` in package.json.
//
// Until the move to pnpm 12 it was written in four files that a tool reads,
// and they did not agree. package.json named a release. The image recipe
// named a major and nothing more. One workflow named the release again as an
// action input, and the install image named it a third time in a Corepack
// command. Two tests then asserted the literal. The other workflows and the
// pre-push hook read package.json. Nothing held any of them to another, so a
// bump was a search, and the recipe had already drifted.
//
// What runs is held by pnpm itself, and these tests do not repeat it: any
// pnpm 10 or newer switches to the release package.json names, pnpm 12
// records that release and its checksums in pnpm-lock.yaml, and
// `pnpm install --frozen-lockfile` refuses a lockfile that records another.
// Both were seen: a pin with no record, and a pin that disagreed with its
// record, each failed the install.
//
// What these tests hold is that nothing else states a version:
//
//   - package.json names one exact release;
//   - the lockfile's record is of that release, with a checksum for pnpm and
//     for every platform's executable;
//   - no other tracked file writes `pnpm@<version>`, the form a tool reads.
//     A dated record is left out: it says what was true on its date;
//   - every workflow gets pnpm from one pinned action, which reads
//     package.json, and passes it no version;
//   - the image recipe and the install image ask npm for the release
//     package.json names. Each is run here, with an npm that records what it
//     was asked for and nothing else to run.
//
// Run with:
//   node --test lint/test/pnpm-pin.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { isBinary } from "../conflict-markers.mjs";
import { isDatedRecord } from "../lib/dated-records.mjs";
import { bootLockfile } from "../lib/pnpm-lock.mjs";
import { trackedFiles } from "../lib/tracked-files.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path) => readFileSync(join(REPO, path), "utf8");

/** What package.json pins, as written: `pnpm@<version>`. */
const PIN = JSON.parse(read("package.json")).packageManager;
const VERSION = String(PIN).slice("pnpm@".length);

/** The two files that carry the version: the statement, and pnpm's record of it. */
const STATES_THE_VERSION = new Set(["package.json", "pnpm-lock.yaml"]);

test("package.json names one exact pnpm release", () => {
  // The value is read as it stands by pnpm, by pnpm's action, by the pre-push
  // hook and by `cloister install`, and it is handed to npm as a package to
  // install. A range, a tag or a hash suffix would be read differently by
  // each of them.
  assert.match(String(PIN), /^pnpm@\d+\.\d+\.\d+$/, `package.json's packageManager is ${JSON.stringify(PIN)}, which is not pnpm@<major>.<minor>.<patch>`);
});

test("the lockfile records that release, with a checksum for pnpm and each platform's executable", () => {
  const boot = bootLockfile();
  assert.ok(
    boot,
    "pnpm-lock.yaml holds one document, so it records no pnpm. pnpm 12 writes the record when package.json pins it and `pmOnFail` is not `ignore`: " +
      "run any pnpm command in the repository and commit the lockfile.",
  );
  assert.deepEqual(
    boot.importers?.["."]?.packageManagerDependencies?.pnpm,
    { specifier: VERSION, version: VERSION },
    `pnpm-lock.yaml does not record ${PIN}. Run any pnpm command in the repository and commit the lockfile.`,
  );

  const packages = boot.packages ?? {};
  assert.ok(Object.hasOwn(packages, PIN), `the lockfile's record has no package ${PIN}`);
  const executables = Object.keys(packages).filter((key) => key !== PIN);
  assert.ok(executables.length > 0, "the lockfile's record names no executable for any platform");
  for (const [key, entry] of Object.entries(packages)) {
    assert.ok(key === PIN || key.endsWith(`@${VERSION}`), `the lockfile's record holds ${key}, which is not of ${PIN}`);
    assert.match(String(entry?.resolution?.integrity ?? ""), /^sha512-[A-Za-z0-9+/]+=*$/, `the lockfile's record holds no sha512 checksum for ${key}`);
  }
});

test("no other tracked file writes a pnpm version", () => {
  const hits = [];
  for (const file of trackedFiles(REPO)) {
    if (STATES_THE_VERSION.has(file) || isDatedRecord(file)) continue;
    let bytes;
    try {
      bytes = readFileSync(join(REPO, file));
    } catch (error) {
      // Tracked and deleted in the working tree, or a submodule's directory.
      if (error.code === "ENOENT" || error.code === "EISDIR") continue;
      throw error;
    }
    if (isBinary(bytes)) continue;
    // lint-allow-rawparse: every tracked file is read, whatever its format, for a version written anywhere in it, a
    // comment as much as a value.
    bytes
      .toString("utf8")
      .split("\n")
      .forEach((line, index) => {
        if (/pnpm@\d/.test(line)) hits.push(`${file}:${index + 1}: ${line.trim()}`);
      });
  }
  assert.deepEqual(
    hits,
    [],
    "these lines write a pnpm version. package.json's packageManager is the one statement of it, so read that " +
      '(a shell reads it with `node -p \'require("./package.json").packageManager\'`).',
  );
});

/** Every step of every workflow that uses an action published under `pnpm/`. */
function pnpmActionSteps() {
  const dir = join(REPO, ".github", "workflows");
  const steps = [];
  for (const file of readdirSync(dir).filter((name) => /\.ya?ml$/.test(name)).sort()) {
    const workflow = parse(readFileSync(join(dir, file), "utf8"));
    for (const [job, body] of Object.entries(workflow.jobs ?? {})) {
      for (const step of body.steps ?? []) {
        if (typeof step.uses === "string" && step.uses.startsWith("pnpm/")) {
          steps.push({ file, job, needs: [body.needs ?? []].flat(), step, where: `${file} job ${job}` });
        }
      }
    }
  }
  return steps;
}

test("every workflow gets pnpm from one pinned action, and tells it no version", () => {
  const steps = pnpmActionSteps();
  assert.ok(steps.length > 0, "no workflow step uses an action published under pnpm/, so this test reads nothing");

  const refs = [...new Set(steps.map(({ step }) => step.uses))];
  assert.equal(refs.length, 1, `the workflows install pnpm with ${refs.length} different actions or releases of one: ${refs.join(", ")}`);
  assert.match(refs[0], /^pnpm\/setup@[0-9a-f]{40}$/, `${refs[0]} is not pnpm/setup at a full commit`);

  for (const { step, where } of steps) {
    // With no `version` the action reads package.json. With one, the workflow
    // states the version a second time.
    assert.equal(step.with?.version, undefined, `${where} passes pnpm/setup a version. Remove it: the action reads package.json's packageManager.`);
  }
});

test("one job saves the pnpm store, and every job that restores it runs after that one", () => {
  // The action saves a store under a key of its own for each job that saves,
  // so six saving jobs would upload six stores for one lockfile, against a
  // cache GitHub caps for the whole repository. And a job that restores
  // before the store for its lockfile is saved gets an older one, or none,
  // and downloads every package without saying so.
  const caching = pnpmActionSteps().filter(({ step }) => step.with?.cache === true);
  const saving = caching.filter(({ step }) => step.with["save-cache"] !== false);
  assert.deepEqual(
    saving.map(({ where }) => where),
    ["ci.yml job lint"],
    "the pnpm store is saved by one job, ci.yml's lint. Every other job that sets `cache: true` on pnpm/setup also sets `save-cache: false`.",
  );
  for (const { file, needs, where } of caching.filter((entry) => !saving.includes(entry))) {
    assert.equal(file, "ci.yml", `${where} restores a store that only ci.yml's lint job saves, in another workflow's run`);
    assert.ok(needs.includes("lint"), `${where} restores the pnpm store and does not need the lint job, which saves it`);
  }
});

/**
 * Run `script` the way a build would, from the repository root, with two
 * commands on PATH and no others: `node`, and an `npm` that records the
 * arguments of each call and installs nothing. Returns the calls.
 *
 * Nothing else is on PATH, so a script that does more than ask npm stops at
 * its first other command, and the test fails without that command having
 * run here.
 */
function npmCallsOf(script, what) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-pnpm-pin-"));
  try {
    const bin = join(dir, "bin");
    const log = join(dir, "npm-calls.jsonl");
    const recorder = join(dir, "record.mjs");
    mkdirSync(bin);
    writeFileSync(log, "");
    writeFileSync(recorder, 'import { appendFileSync } from "node:fs";\nappendFileSync(process.env.NPM_CALLS, JSON.stringify(process.argv.slice(2)) + "\\n");\n');
    symlinkSync(process.execPath, join(bin, "node"));
    writeFileSync(join(bin, "npm"), `#!/bin/sh\nexec node ${JSON.stringify(recorder)} "$@"\n`);
    chmodSync(join(bin, "npm"), 0o755);

    const ran = spawnSync("/bin/sh", ["-e", "-c", script], {
      cwd: REPO,
      encoding: "utf8",
      env: { PATH: bin, HOME: dir, NPM_CALLS: log },
    });
    assert.equal(ran.status, 0, `${what} failed with only node and npm to run:\n${ran.stdout}${ran.stderr}`);
    return readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** True when a line of `script` runs npm as its command. */
const runsNpm = (script) => script.split("\n").some((line) => /^\s*npm\s/.test(line));

test("the image recipe asks npm for the pnpm package.json pins", () => {
  const steps = parse(read("melange.yaml")).pipeline.filter((step) => typeof step.runs === "string" && runsNpm(step.runs));
  assert.equal(steps.length, 1, `${steps.length} steps of melange.yaml's pipeline have a line that runs npm. One does: the step that installs pnpm.`);
  const [step] = steps;
  assert.ok(!step.runs.includes("${{"), `the step "${step.name}" uses a melange variable, so running it here would not be running it:\n${step.runs}`);
  assert.deepEqual(npmCallsOf(step.runs, `melange.yaml's step "${step.name}"`), [["install", "-g", PIN]]);
});

test("the install image asks npm for the pnpm package.json pins", () => {
  // The instruction is one line, which the Dockerfile's comment asks for:
  // there is no Dockerfile parser here to join a continued one.
  const lines = read("test/install-image/Dockerfile").split("\n").filter((line) => /^RUN\s+npm\s/.test(line));
  assert.equal(lines.length, 1, `${lines.length} lines of test/install-image/Dockerfile are a RUN instruction that runs npm. One is: the one that installs pnpm.`);
  const [line] = lines;
  assert.ok(!line.endsWith("\\"), `the instruction continues on the next line, and this test runs one line:\n${line}`);
  // Docker hands the text after RUN to `/bin/sh -c`, in the image's working
  // directory, which holds the repository by then.
  assert.deepEqual(npmCallsOf(line.replace(/^RUN\s+/, ""), "the install image's instruction"), [["install", "-g", PIN]]);
});
