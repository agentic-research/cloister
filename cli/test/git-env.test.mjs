// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/git-env.mjs: the variables it clears are the ones git names as
// local to a repository, and with them cleared git finds the repository from
// its working directory, which a program a git hook runs needs
// (cloister-10804d).

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { repositoryVariables, withoutRepositoryVariables } from "../lib/git-env.mjs";

const MODULE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "lib", "git-env.mjs");

test("the variables cleared are the ones git names as local to a repository", () => {
  const local = repositoryVariables();
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_CONFIG_PARAMETERS"]) {
    assert.ok(local.includes(name), `${name} is local to a repository`);
  }
  for (const name of ["GIT_EDITOR", "GIT_EXEC_PATH", "GIT_SSH_COMMAND"]) {
    assert.ok(!local.includes(name), `${name} names no repository`);
  }
  const env = Object.fromEntries([...local.map((name) => [name, "x"]), ["GIT_EDITOR", "true"], ["HOME", "/home/someone"]]);
  assert.deepEqual(withoutRepositoryVariables(env), { GIT_EDITOR: "true", HOME: "/home/someone" });
});

test("with them cleared, git finds the repository from its working directory", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "git-env-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clean = withoutRepositoryVariables();
  const hooks = join(dir, "hooks");
  const mine = join(dir, "mine");
  for (const repository of [hooks, mine]) {
    mkdirSync(repository);
    execFileSync("git", ["init", "-q"], { cwd: repository, env: clean });
  }
  // What git exports to a hook it runs for the first repository.
  const hookEnv = { ...clean, GIT_DIR: join(hooks, ".git"), GIT_INDEX_FILE: join(hooks, ".git", "index") };
  const gitDir = (env) => execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: mine, env, encoding: "utf8" }).trim();
  assert.equal(gitDir(hookEnv), join(hooks, ".git"), "the hook's variables choose the repository");
  assert.equal(gitDir(withoutRepositoryVariables(hookEnv)), join(mine, ".git"), "cleared, the working directory chooses it");
});

test("where git cannot be run, nothing is cleared", (t) => {
  const empty = mkdtempSync(join(tmpdir(), "git-env-no-git-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const program = [
    `const { withoutRepositoryVariables } = await import(${JSON.stringify(pathToFileURL(MODULE).href)});`,
    'process.stdout.write(JSON.stringify(withoutRepositoryVariables({ GIT_DIR: "x", A: "1" })));',
  ].join("\n");
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
    env: { PATH: empty },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(run.error, undefined, `node ran: ${run.error?.message}`);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { GIT_DIR: "x", A: "1" });
});
