// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/lib/tracked-files.mjs: the files git tracks in the repository at the
// root a rail gives it, and which of them are a test's.

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

import { TEST_DIRECTORIES, isTestFile } from "../lib/tracked-files.mjs";
import { gitEnv, repository } from "./fixtures/repository.mjs";

const MODULE = new URL("../lib/tracked-files.mjs", import.meta.url).href;

test("the files listed are the repository's at the root, whatever repository git's variables name", (t) => {
  const root = repository(t, { "a.mjs": "\n", "b.bin": "\0", ".gitattributes": "b.bin -text\n" });
  const other = repository(t, { "other.mjs": "\n" });
  // What a hook of the other repository gives each program it starts.
  const env = { ...gitEnv(), GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other };
  const plain = spawnSync("git", ["ls-files"], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
  assert.equal(plain.stdout, "other.mjs\n", "with them set, git run in the root lists the repository they name");

  const script = [
    `const { trackedFiles, trackedTextFiles } = await import(${JSON.stringify(MODULE)});`,
    `console.log(JSON.stringify([trackedFiles(${JSON.stringify(root)}), trackedTextFiles(${JSON.stringify(root)})]));`,
  ].join("\n");
  const run = spawnSync(process.execPath, ["--input-type=module", "--eval", script], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [[".gitattributes", "a.mjs", "b.bin"], [".gitattributes", "a.mjs"]]);
});

test("a test's file lies beneath a directory a test runner here reads, or is named as a test is", () => {
  assert.deepEqual(TEST_DIRECTORIES, ["test", "tests", "__tests__"]);
  for (const path of [
    "test/a.ts", "test/fixtures/a.json", "cli/test/cluster/a.mjs", "rs/crates/a/tests/b.rs", "vault/src/__tests__/a.ts",
    "a.test.mjs", "src/a.test.ts",
  ]) assert.equal(isTestFile(path), true, path);
  for (const path of [
    "src/a.ts", "attest.ts", "src/latest.mjs", "contest/a.ts", "testing/a.ts", "a.test/b.ts", "a.tests.ts", "test.ts", "tests.rs",
  ]) assert.equal(isTestFile(path), false, path);
});
