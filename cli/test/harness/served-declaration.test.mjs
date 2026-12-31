// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A run reads the checkout's cluster.toml for what it starts, and starts the
// checkout's gateway, which serves the declaration `cloister cluster generate`
// wrote. The two are one declaration, or a run says so before it makes
// anything, and so does its dry run (ADR-0090 §4, amended 2026-12-31).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";

import { describeRun, launch, PreconditionError } from "../../lib/harness/launch.mjs";
import { DEFAULT_TARGET } from "../../lib/harness/targets.mjs";
import { clusterCopy, servedEdit, staleDeclaration, unservedEdit } from "../fixtures/cluster-copy.mjs";
import { standInAuthority, standInReceiptSigner, testDirectory } from "../fixtures/run-session.mjs";

/**
 * A copy of this checkout's cluster on a machine of the test's own: how its
 * operator edits it, a run set up in it and a dry run of the same, what was
 * made for either, and what is left in the operator's home.
 *
 * @param {import("node:test").TestContext} t
 */
async function machine(t) {
  const { dir: root, edit } = await clusterCopy(t);
  const home = testDirectory(t, "served-declaration-home-");
  /** @type {string[]} */
  const made = [];
  const request = {
    root, targetName: DEFAULT_TARGET, workdirs: [testDirectory(t, "served-declaration-repo-")], setupOnly: true, wantsAudit: true,
    credentialEnv: {}, shimPort: "8799", sandbox: null,
  };
  const deps = {
    env: {},
    homedir: () => home,
    companionWorkers: () => [],
    exists: () => true,
    devAuthority: async () => { made.push("an authority"); return standInAuthority(); },
    serveReceiptSigner: async () => { made.push("a receipt signer"); return standInReceiptSigner(); },
    spawn: () => assert.fail("a process is started"),
    errLog: () => {},
  };
  return { root, edit, made, left: () => readdirSync(home), run: () => launch(request, deps), dryRun: () => describeRun(request, deps) };
}

test("a run and its dry run refuse a declaration cluster.toml does not render now, and nothing is made", async (t) => {
  const { root, edit, run, dryRun, made, left } = await machine(t);
  edit(servedEdit);
  for (const start of [run, dryRun]) {
    await assert.rejects(start(), (error) => {
      assert.ok(error instanceof PreconditionError);
      assert.deepEqual([error.message, error.exitCode], [staleDeclaration(root), 1]);
      return true;
    });
  }
  assert.deepEqual([made, left()], [[], []]);
});

test("a run and its dry run refuse a lock that is not cluster.toml's, whose backends the gateway would serve", async (t) => {
  const { edit, run, dryRun, made, left } = await machine(t);
  edit((doc) => { delete doc.inputs.mache; });
  for (const start of [run, dryRun]) {
    await assert.rejects(start(), (error) => {
      assert.ok(error instanceof PreconditionError);
      assert.match(error.message, /cluster\.lock\.toml is not the lock of its cluster\.toml:\n  - input "mache": /);
      return true;
    });
  }
  assert.deepEqual([made, left()], [[], []]);
});

test("an edit that changes nothing the gateway serves stops neither", async (t) => {
  const { edit, run, dryRun, made } = await machine(t);
  edit(unservedEdit);
  assert.equal((await dryRun()).target.name, DEFAULT_TARGET);
  assert.deepEqual(made, []);
  await run();
  assert.deepEqual(made, ["an authority", "a receipt signer"]);
});
