// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a run gives the gateway (ADR-0042, amended 2026-12-22). `wrangler dev`
// is named the checkout's `.env.local` and then the run's own file, a later
// file's value over an earlier one's (cli/lib/dev/wrangler-env-files.mjs), so
// the run writes every dev-mode name the gateway reads, an unused one empty,
// and `.env.local` sets none of them for a run. Each value is written as the
// gateway reads it, in a file of the run's own, readable by the operator
// alone, in a directory outside the checkout that no grant of a confined run
// reaches.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isDevModeName } from "../../../lint/binding-parity.mjs";
import { envReads } from "../../../lint/lib/env-reads.mjs";
import { EnvFileError, envFileText } from "../../lib/dev/wrangler-env-files.mjs";
import { GATEWAY_VARIABLES, performSetup, resolvePlan, runVariables, WRANGLER_REGISTRY, WRANGLER_TMP } from "../../lib/harness/launch.mjs";
import { loadHarnessConfig } from "../../lib/harness/targets.mjs";
import { LaunchUsageError, PreconditionError } from "../../lib/harness/types.mjs";
import { testDirectory } from "../fixtures/run-session.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SHIPPED = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));

/**
 * A run's authority as setup makes one (cli/lib/harness/dev-authority.mjs):
 * the values the gateway is given, and a run's setup issues no certificate.
 */
const AUTHORITY = Object.freeze({
  masterPubB64Std: "bWFzdGVy", peerFp: "0f1e2d3c", epoch: 7, lifetimeSeconds: 300,
  issue: () => assert.fail("setup issues no certificate"),
});

/** A key a run is given, as an operator's shell holds one: never a real one. */
const KEY = "fixture-value-not-a-key";

// Read from the declaration, so no provider is named here.
const AUDIT = SHIPPED.targets.find((target) => target.authModes.includes("audit"));
const CUSTODY = SHIPPED.targets.find((target) => target.authModes.includes("custody"));

/**
 * A machine a run is planned on: a checkout and a home of the test's own. The
 * run is unconfined and given no CLOISTER_STATE_DIR, so it keeps its
 * directory in the test's home.
 */
function machine(t) {
  const root = testDirectory(t, "run-variables-root-");
  const home = testDirectory(t, "run-variables-home-");
  const deps = {
    env: {},
    homedir: () => home,
    loadHarnessConfig: async () => ({ ...SHIPPED, skills: [] }),
    companionWorkers: () => [],
    exists: () => true,
    errLog: () => {},
    devAuthority: async () => ({ ...AUTHORITY }),
  };
  const runs = join(home, ".local/state/cloister/harness-runs");
  const runsLeft = () => (existsSync(runs) ? readdirSync(runs) : []);
  /** A run of `target` in `mode`, the custody one given `key`. */
  const request = (target, mode, key = KEY) => ({
    root, targetName: target.name, setupOnly: true, wantsAudit: mode === "audit",
    credentialEnv: mode === "audit" ? {} : { [target.apiKeyEnv]: key }, sandbox: null,
  });
  return { root, deps, runs, runsLeft, request };
}

test("a run writes every dev-mode name the gateway reads, and no other", async (t) => {
  assert.ok(AUDIT && CUSTODY, "the shipped declaration has a target in each mode");
  const { deps, request } = machine(t);
  // The names, as TypeScript's checker finds the gateway's code reading them.
  const read = [...envReads(ROOT).reads.keys()].filter(isDevModeName).sort();
  assert.ok(read.includes("CLOISTER_MODE") && read.length > 1, read.join(", "));
  for (const [target, mode] of [[AUDIT, "audit"], [CUSTODY, "custody"]]) {
    const plan = await resolvePlan(request(target, mode), deps);
    assert.equal(plan.auth.mode, mode);
    assert.deepEqual(Object.keys(runVariables(plan, AUTHORITY)).sort(), read, mode);
  }
});

test("each value is written as the gateway reads it, and one a mode does not use is empty, which the gateway reads as unset", async (t) => {
  const { deps, request } = machine(t);
  const audit = await resolvePlan(request(AUDIT, "audit"), deps);
  assert.deepEqual(runVariables(audit, AUTHORITY), {
    CLOISTER_MODE: "dev",
    DEV_CA_MASTER: AUTHORITY.masterPubB64Std,
    DEV_CA_EPOCH: "7",
    DEV_ALLOWED_SUBS: AUTHORITY.peerFp,
    DEV_PASSTHROUGH_SERVICES: AUDIT.service,
    DEV_VAULT_SEED: "",
  });
  const custody = await resolvePlan(request(CUSTODY, "custody"), deps);
  const { DEV_VAULT_SEED: seed, ...rest } = runVariables(custody, AUTHORITY);
  assert.deepEqual(rest, {
    CLOISTER_MODE: "dev",
    DEV_CA_MASTER: AUTHORITY.masterPubB64Std,
    DEV_CA_EPOCH: "7",
    DEV_ALLOWED_SUBS: AUTHORITY.peerFp,
    DEV_PASSTHROUGH_SERVICES: "",
  });
  // The gateway parses the seed as JSON (`#maybeDevSeed`, src/vault-store.ts).
  assert.deepEqual(JSON.parse(seed), {
    peerFp: AUTHORITY.peerFp,
    service: CUSTODY.service,
    upstream: custody.service.upstreamBaseUrl,
    credential: KEY,
    allowedSubs: [AUTHORITY.peerFp],
  });
});

test("setup writes them in a file of the run's own, 0600 in a 0700 directory beneath the runs directory, beside the directories its wranglers are given, and nothing in the checkout", async (t) => {
  const { root, deps, runs, request } = machine(t);
  const plan = await resolvePlan(request(CUSTODY, "custody"), deps);
  assert.equal(dirname(plan.runDir), runs);
  assert.ok(relative(root, plan.runDir).startsWith(".."), "the run's directory is outside the checkout");
  assert.equal(existsSync(plan.runDir), false, "a plan makes nothing");
  const artifacts = await performSetup(plan, deps);
  assert.equal(artifacts.runDir, plan.runDir);
  assert.equal(artifacts.variablesPath, join(plan.runDir, GATEWAY_VARIABLES));
  assert.deepEqual(artifacts.wrangler, {
    tmpDir: join(plan.runDir, WRANGLER_TMP),
    registryDir: join(plan.runDir, WRANGLER_REGISTRY),
  });
  assert.deepEqual(artifacts.ephemeralPaths, [plan.runDir], "teardown removes the run's directory whole");
  assert.equal(statSync(runs).mode & 0o777, 0o700);
  assert.equal(statSync(plan.runDir).mode & 0o777, 0o700);
  assert.equal(statSync(artifacts.variablesPath).mode & 0o777, 0o600);
  for (const dir of [artifacts.wrangler.tmpDir, artifacts.wrangler.registryDir]) {
    assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
    assert.deepEqual(readdirSync(dir), [], `${dir} is made empty`);
  }
  assert.equal(readFileSync(artifacts.variablesPath, "utf8"), envFileText(runVariables(plan, AUTHORITY)));
  assert.deepEqual(readdirSync(plan.runDir).sort(), [GATEWAY_VARIABLES, WRANGLER_REGISTRY, WRANGLER_TMP].sort());
  assert.deepEqual(readdirSync(root), [], "nothing is written in the checkout");
});

test("a value the file cannot carry is refused when the run is planned, before anything is minted, naming the variable and never the value", async (t) => {
  const { deps, request, runsLeft } = machine(t);
  // The key reaches the file inside the seed's JSON, which escapes every
  // control character, but no quote.
  const key = "fixture-quote-'-and-`";
  await assert.rejects(
    resolvePlan(request(CUSTODY, "custody", key), { ...deps, devAuthority: () => assert.fail("a plan makes no authority") }),
    (error) => error instanceof LaunchUsageError &&
      error.message.startsWith("the run cannot write what it gives the gateway: DEV_VAULT_SEED holds both") &&
      !error.message.includes("fixture-quote"),
  );
  assert.deepEqual(runsLeft(), []);
});

test("a .dev.vars in the checkout refuses a run before anything is minted, naming the file and nothing in it", async (t) => {
  const { root, deps, request, runsLeft } = machine(t);
  writeFileSync(join(root, ".dev.vars"), `FIXTURE_NAME='${KEY}'\n`);
  const refused = await resolvePlan(request(AUDIT, "audit"), { ...deps, devAuthority: () => assert.fail("a plan makes no authority") })
    .then(() => assert.fail("a run beside a .dev.vars was not refused"), (error) => error);
  assert.ok(refused instanceof PreconditionError && !(refused instanceof LaunchUsageError), String(refused));
  assert.equal(refused.exitCode, 1);
  assert.ok(refused.message.includes(join(root, ".dev.vars")), refused.message);
  assert.ok(refused.message.endsWith("(checked BEFORE minting, so nothing has been written and no cert exists yet)"), refused.message);
  assert.ok(!refused.message.includes(KEY) && !refused.message.includes("FIXTURE_NAME"), "nothing in the file is printed");
  assert.deepEqual(runsLeft(), []);
});

test("a value the authority gives that the file cannot carry ends the setup, and the run leaves nothing", async (t) => {
  const { deps, request, runsLeft } = machine(t);
  const plan = await resolvePlan(request(AUDIT, "audit"), deps);
  await assert.rejects(
    performSetup(plan, { ...deps, devAuthority: async () => ({ ...AUTHORITY, peerFp: "fp\0" }) }),
    (error) => error instanceof EnvFileError && error.message.startsWith("DEV_ALLOWED_SUBS holds a NUL"),
  );
  assert.deepEqual(runsLeft(), []);
});

test("a write that fails once the run's directory is made removes the directory", async (t) => {
  const { deps, request, runsLeft } = machine(t);
  const plan = await resolvePlan(request(AUDIT, "audit"), deps);
  const full = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  await assert.rejects(
    performSetup(plan, { ...deps, writeFileSync: () => { throw full; } }),
    (error) => error === full,
  );
  assert.deepEqual(runsLeft(), []);
});
