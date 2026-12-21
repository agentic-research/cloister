// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The git repository a test makes (lint/test/fixtures/repository.mjs) holds
// what the test says, and reads nothing of the machine it runs on: git's own
// variables in the test's environment write no other repository, and the
// user's configuration changes nothing git does in it (cloister-ca2582).
//
// Run with:
//   node --test lint/test/repository-fixture.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withoutRepositoryVariables } from "../../cli/lib/git-env.mjs";
import { trackedFiles } from "../lib/tracked-files.mjs";
import { gitIn, repository } from "./fixtures/repository.mjs";

/** Runs `check` with `values` in the environment, and puts the environment back after it. */
function withEnv(values, check) {
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  try {
    return check();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("it tracks each file the test names but the untracked ones, on main", (t) => {
  const dir = repository(t, { "a.txt": "a\n", "deep/b.bin": Buffer.from([0, 1, 2]), "c.txt": "c\n" }, { untracked: ["c.txt"] });
  assert.deepEqual(trackedFiles(dir), ["a.txt", "deep/b.bin"]);
  assert.deepEqual(readFileSync(join(dir, "deep/b.bin")), Buffer.from([0, 1, 2]));
  assert.equal(readFileSync(join(dir, "c.txt"), "utf8"), "c\n", "a file it does not track is still written");
  assert.equal(gitIn(dir, "symbolic-ref", "--short", "HEAD").trim(), "main");
});

test("an untracked name that is no file the test names is refused", (t) => {
  assert.throws(() => repository(t, { "a.txt": "a\n" }, { untracked: ["b.txt"] }), /untracked names b\.txt, which is no file the repository holds/);
});

test("git's own variables in the environment write no other repository", (t) => {
  const outer = repository(t, { "outer.txt": "o\n" });
  const index = join(outer, ".git", "index");
  const before = readFileSync(index);
  // What a hook's environment holds: the repository the hook runs for.
  const dir = withEnv({ GIT_DIR: join(outer, ".git"), GIT_INDEX_FILE: index, GIT_WORK_TREE: outer }, () => {
    const made = repository(t, { "inner.txt": "i\n" });
    gitIn(made, "commit", "-q", "-m", "inner");
    return made;
  });
  assert.deepEqual(readFileSync(index), before, "the outer repository's index is as it was");
  assert.deepEqual(trackedFiles(outer), ["outer.txt"]);
  assert.deepEqual(trackedFiles(dir), ["inner.txt"]);
});

test("the user's git configuration changes nothing git does in it", (t) => {
  // A configuration that signs each commit with a program that is not there.
  const home = mkdtempSync(join(tmpdir(), "repository-fixture-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, ".gitconfig"), "[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = /nonexistent/signer\n");
  const user = { HOME: home, XDG_CONFIG_HOME: home };

  const dir = withEnv(user, () => {
    const made = repository(t, { "a.txt": "a\n" });
    gitIn(made, "commit", "-q", "-m", "one");
    return made;
  });
  assert.doesNotMatch(gitIn(dir, "cat-file", "-p", "HEAD"), /^gpgsig /m, "the commit is not signed");

  // The control: git that reads the user's configuration fails to commit, so
  // the configuration is one a fixture that read it would trip on.
  const read = spawnSync("git", ["commit", "-q", "--allow-empty", "-m", "two"], {
    cwd: dir,
    env: { ...withoutRepositoryVariables(), ...user, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.notEqual(read.status, 0, `git read the configuration and committed: ${read.stderr}`);
});
