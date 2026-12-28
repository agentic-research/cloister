// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where another repository's checkout is looked for: one rule, for every rail
// and script that reads one (`locateCheckout`, lint/lib/recorded-checkout.mjs).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { locateCheckout, locateLlo, lloRequired } from "../lib/recorded-checkout.mjs";
import { locateMache } from "../smell-rule-kinship.mjs";
import { locateNotme } from "../timing-invariants.mjs";
import { gitEnv, gitIn, repository } from "./fixtures/repository.mjs";

/** A directory of the test's own, removed once it ends. */
function scratch(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "siblings-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a checkout is the one its variable names, or the directory of its name beside this checkout", (t) => {
  const dir = scratch(t);
  const repoRoot = join(dir, "cloister");
  mkdirSync(repoRoot);
  const at = (env) => locateCheckout({ name: "elm", variable: "ELM_REPO", env, repoRoot });
  const beside = join(dir, "elm");
  assert.deepEqual(at(gitEnv()), { root: null, why: `no ELM_REPO set and no elm checkout at ${beside}` });
  mkdirSync(beside);
  assert.deepEqual(at(gitEnv()), { root: beside, why: null });
  const named = join(dir, "elsewhere");
  assert.deepEqual(at({ ...gitEnv(), ELM_REPO: named }), { root: null, why: `ELM_REPO=${named} names nothing` });
  mkdirSync(named);
  assert.deepEqual(at({ ...gitEnv(), ELM_REPO: named }), { root: named, why: null });
});

test("a worktree's siblings are its repository's too, wherever the worktree is", (t) => {
  const main = realpathSync(repository(t, { "a.txt": "a\n" }));
  gitIn(main, "commit", "-q", "-m", "a");
  const worktree = join(scratch(t), "trees/one");
  gitIn(main, "worktree", "add", "-q", "--detach", worktree);
  // A name no other directory beside the two repositories has.
  const name = `elm-of-${main.split("/").at(-1)}`;
  const [besideWorktree, besideMain] = [join(worktree, "..", name), join(main, "..", name)];
  t.after(() => rmSync(besideMain, { recursive: true, force: true }));
  const at = (repoRoot) => locateCheckout({ name, variable: "ELM_REPO", env: gitEnv(), repoRoot });
  assert.deepEqual(at(worktree), { root: null, why: `no ELM_REPO set and no ${name} checkout at ${besideWorktree} or ${besideMain}` });
  mkdirSync(besideMain);
  assert.deepEqual(at(worktree), { root: besideMain, why: null });
  assert.deepEqual(at(main), { root: besideMain, why: null });
  mkdirSync(besideWorktree);
  assert.deepEqual(at(worktree), { root: besideWorktree, why: null }, "the nearer one, where there are two");
});

test("mache, notme and ley-line-open are each found by that rule, under a variable of their own", (t) => {
  const dir = scratch(t);
  const repoRoot = join(dir, "cloister");
  mkdirSync(repoRoot);
  for (const [locate, name, variable] of [
    [locateMache, "mache", "MACHE_REPO"],
    [locateNotme, "notme", "NOTME_REPO"],
    [locateLlo, "ley-line-open", "CLOISTER_LLO_ROOT"],
  ]) {
    assert.deepEqual(locate({ env: gitEnv(), repoRoot }), { root: null, why: `no ${variable} set and no ${name} checkout at ${join(dir, name)}` });
    mkdirSync(join(dir, name));
    assert.deepEqual(locate({ env: gitEnv(), repoRoot }), { root: join(dir, name), why: null });
    assert.deepEqual(locate({ env: { ...gitEnv(), [variable]: dir }, repoRoot }), { root: dir, why: null });
  }
  assert.deepEqual([lloRequired({}), lloRequired({ CLOISTER_LLO_REQUIRED: "0" }), lloRequired({ CLOISTER_LLO_REQUIRED: "1" })], [false, false, true]);
});
