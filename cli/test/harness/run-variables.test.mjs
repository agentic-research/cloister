// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a run gives the gateway (ADR-0042, amended 2026-12-22). `wrangler dev`
// is named the checkout's `.env.local` and then the run's own file, a later
// file's value over an earlier one's (cli/lib/dev/wrangler-env-files.mjs), so
// the run writes every dev-mode name the gateway reads and the binding the
// service its harness uses names for its credential, empty in audit, and
// `.env.local` sets none of them for a run. Each value is written as the
// gateway reads it, in a file of the run's own, readable by the operator
// alone, in a directory outside the checkout that no grant of a confined run
// reaches. Among them is where the run's authority signs the gateway's
// receipts, and the token it knows the gateway by (ADR-0042, amended
// 2026-12-23), so the signer is started with the authority, and stops when a
// setup that did not finish stops.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isDevModeName } from "../../../lint/binding-parity.mjs";
import { envReads } from "../../../lint/lib/env-reads.mjs";
import { EnvFileError, envFileText } from "../../lib/dev/wrangler-env-files.mjs";
import { GATEWAY_VARIABLES, performSetup, resolvePlan, runVariables, WRANGLER_REGISTRY, WRANGLER_TMP } from "../../lib/harness/launch.mjs";
import { loadHarnessConfig } from "../../lib/harness/targets.mjs";
import { LaunchUsageError, PreconditionError } from "../../lib/harness/types.mjs";
import { base64UrlEncode } from "../../../src/wire/base64.ts";
import { standInReceiptSigner, testDirectory } from "../fixtures/run-session.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SHIPPED = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));

/**
 * A run's authority as setup makes one (cli/lib/harness/dev-authority.mjs):
 * the values the gateway is given, and a run's setup issues no certificate.
 */
const AUTHORITY = Object.freeze({
  masterPubB64Std: "bWFzdGVy", peerFp: "0f1e2d3c", epoch: 7, issuedAtMs: 1_700_000_000_123, lifetimeSeconds: 300,
  issue: () => assert.fail("setup issues no certificate"),
});

/** Where a run's receipt signer listens, and its token, as the gateway is given them. */
const SIGNER = Object.freeze({ origin: "http://127.0.0.1:1", token: "fixture-not-a-token" });

/** A key a run is given, as an operator's shell holds one: never a real one. */
const KEY = "fixture-value-not-a-key";

// Read from the declaration, so no provider is named here.
const AUDIT = SHIPPED.targets.find((target) => target.authModes.includes("audit"));
const CUSTODY = SHIPPED.targets.find((target) => target.authModes.includes("custody"));
/** The binding each service the declaration lists names for its credential. */
const CREDENTIALS = SHIPPED.services.map((service) => service.credentialBinding).filter((name) => name !== "");

/**
 * A machine a run is planned on: a checkout and a home of the test's own. The
 * run is unconfined and given no CLOISTER_STATE_DIR, so it keeps its
 * directory in the test's home. Its receipt signer is a stand-in, which
 * listens nowhere and counts its stops, and `served` holds each with the
 * authority it was started for.
 */
function machine(t) {
  const root = testDirectory(t, "run-variables-root-");
  const home = testDirectory(t, "run-variables-home-");
  /** @type {{authority: object, signer: ReturnType<typeof standInReceiptSigner>}[]} */
  const served = [];
  const deps = {
    env: {},
    homedir: () => home,
    loadHarnessConfig: async () => ({ ...SHIPPED, skills: [] }),
    companionWorkers: () => [],
    exists: () => true,
    errLog: () => {},
    devAuthority: async () => ({ ...AUTHORITY }),
    serveReceiptSigner: async (authority) => {
      const signer = standInReceiptSigner();
      served.push({ authority, signer });
      return signer;
    },
  };
  const runs = join(home, ".local/state/cloister/harness-runs");
  const receipts = join(home, ".local/state/cloister/harness-receipts");
  const runsLeft = () => (existsSync(runs) ? readdirSync(runs) : []);
  /** A run of `target` in `mode`, the custody one given `key`. */
  const request = (target, mode, key = KEY) => ({
    root, targetName: target.name, setupOnly: true, wantsAudit: mode === "audit",
    credentialEnv: mode === "audit" ? {} : { [target.apiKeyEnv]: key }, shimPort: "8799", sandbox: null,
  });
  return { root, deps, runs, receipts, runsLeft, request, served };
}

test("a run writes every dev-mode name the gateway reads and the binding its harness's service names for its credential, and no other service's", async (t) => {
  assert.ok(AUDIT && CUSTODY, "the shipped declaration has a target in each mode");
  assert.ok(CREDENTIALS.length > 1, "the shipped declaration has a service beside the run's that names a binding");
  const { deps, request } = machine(t);
  // The names, as TypeScript's checker finds the gateway's code reading them.
  const read = [...envReads(ROOT).reads.keys()].filter(isDevModeName).sort();
  assert.ok(read.includes("CLOISTER_MODE") && read.length > 1, read.join(", "));
  for (const [target, mode] of [[AUDIT, "audit"], [CUSTODY, "custody"]]) {
    const plan = await resolvePlan(request(target, mode), deps);
    assert.equal(plan.auth.mode, mode);
    const { credentialBinding } = plan.service;
    assert.ok(CREDENTIALS.includes(credentialBinding), credentialBinding);
    assert.deepEqual(Object.keys(runVariables(plan, AUTHORITY, SIGNER)).sort(), [...read, credentialBinding].sort(), mode);
  }
});

test("each value is written as the gateway reads it, and in audit the binding of the credential is empty, which the vault reads as none", async (t) => {
  const { deps, request } = machine(t);
  const audit = await resolvePlan(request(AUDIT, "audit"), deps);
  assert.deepEqual(runVariables(audit, AUTHORITY, SIGNER), {
    CLOISTER_MODE: "dev",
    DEV_CA_MASTER: AUTHORITY.masterPubB64Std,
    DEV_CA_EPOCH: "7",
    DEV_CA_ISSUED_AT_MS: "1700000000123",
    DEV_RUN_SERVICE: AUDIT.service,
    DEV_RUN_PEER: AUTHORITY.peerFp,
    DEV_RUN_MODE: "audit",
    DEV_RECEIPT_SIGNER: SIGNER.origin,
    DEV_RECEIPT_SIGNER_TOKEN: SIGNER.token,
    [audit.service.credentialBinding]: "",
  });
  // In custody the vault reads the key from the binding the run's service names.
  const custody = await resolvePlan(request(CUSTODY, "custody"), deps);
  assert.deepEqual(runVariables(custody, AUTHORITY, SIGNER), {
    CLOISTER_MODE: "dev",
    DEV_CA_MASTER: AUTHORITY.masterPubB64Std,
    DEV_CA_EPOCH: "7",
    DEV_CA_ISSUED_AT_MS: "1700000000123",
    DEV_RUN_SERVICE: CUSTODY.service,
    DEV_RUN_PEER: AUTHORITY.peerFp,
    DEV_RUN_MODE: "custody",
    DEV_RECEIPT_SIGNER: SIGNER.origin,
    DEV_RECEIPT_SIGNER_TOKEN: SIGNER.token,
    [custody.service.credentialBinding]: KEY,
  });
  // A service that names no binding, as one for audit alone may, has none to write.
  const unnamed = { service: { ...audit.service, credentialBinding: "" }, auth: audit.auth };
  assert.deepEqual(
    Object.keys(runVariables(unnamed, AUTHORITY, SIGNER)),
    Object.keys(runVariables(audit, AUTHORITY, SIGNER)).filter((name) => name !== audit.service.credentialBinding),
  );
});

test("setup writes them in a file of the run's own, 0600 in a 0700 directory beneath the runs directory, beside the directories its wranglers are given, and nothing in the checkout", async (t) => {
  const { root, deps, runs, request, served } = machine(t);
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
  assert.equal(statSync(runs).mode & 0o777, 0o700);
  assert.equal(statSync(plan.runDir).mode & 0o777, 0o700);
  assert.equal(statSync(artifacts.variablesPath).mode & 0o777, 0o600);
  for (const dir of [artifacts.wrangler.tmpDir, artifacts.wrangler.registryDir]) {
    assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
    assert.deepEqual(readdirSync(dir), [], `${dir} is made empty`);
  }
  // The signer is started once, for the authority setup made, and runs on: teardown stops it.
  assert.equal(served.length, 1);
  assert.equal(served[0].authority, artifacts.authority);
  assert.equal(artifacts.receiptSigner, served[0].signer);
  assert.equal(served[0].signer.closed, 0);
  assert.equal(
    readFileSync(artifacts.variablesPath, "utf8"),
    envFileText(runVariables(plan, AUTHORITY, artifacts.receiptSigner)),
  );
  assert.deepEqual(readdirSync(plan.runDir).sort(), [GATEWAY_VARIABLES, WRANGLER_REGISTRY, WRANGLER_TMP].sort());
  assert.deepEqual(readdirSync(root), [], "nothing is written in the checkout");
});

test("setup makes the directory runs keep their receipts in, 0700, where the plan names the run's log, and the shim makes the log", async (t) => {
  const { deps, receipts, request } = machine(t);
  const plan = await resolvePlan(request(AUDIT, "audit"), deps);
  assert.equal(dirname(plan.receiptLog), receipts);
  assert.equal(basename(plan.receiptLog), `${basename(plan.runDir)}.jsonl`, "a run's log is named for the run");
  assert.equal(existsSync(receipts), false, "a plan makes nothing");
  const artifacts = await performSetup(plan, deps);
  assert.equal(statSync(receipts).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(receipts), [], "setup makes no log");
  // The log outlives the run when it holds receipts, so its directory is not
  // in the one the run removes.
  assert.ok(relative(artifacts.runDir, receipts).startsWith(".."), receipts);
});

test("a directory for receipts that cannot be made ends the setup, naming CLOISTER_STATE_DIR, and the run leaves nothing", async (t) => {
  const { deps, receipts, request, runsLeft, served } = machine(t);
  const plan = await resolvePlan(request(AUDIT, "audit"), deps);
  // A file where the directory would be.
  mkdirSync(dirname(receipts), { recursive: true });
  writeFileSync(receipts, "");
  const refused = await performSetup(plan, deps).then(() => assert.fail("the setup was not refused"), (error) => error);
  assert.ok(refused instanceof PreconditionError && !(refused instanceof LaunchUsageError), String(refused));
  assert.equal(refused.exitCode, 2);
  assert.equal(
    refused.message,
    `the directory runs keep their receipts in, ${receipts}, could not be made (EEXIST). A run makes it beneath ` +
    "cloister's state directory: set CLOISTER_STATE_DIR to a directory you can write.",
  );
  assert.deepEqual(runsLeft(), []);
  assert.deepEqual(served.map(({ signer }) => signer.closed), [1], "the signer setup started is stopped");
});

test("setup serves the authority's own receipt signer on the host's loopback address, and writes where, and its token, for the gateway", async (t) => {
  const { deps, request } = machine(t);
  const plan = await resolvePlan(request(AUDIT, "audit"), deps);
  // The run's own authority and signer, as a run makes them.
  const { devAuthority: _authority, serveReceiptSigner: _signer, ...own } = deps;
  const artifacts = await performSetup(plan, own);
  t.after(() => artifacts.receiptSigner.close());
  const { origin, token } = artifacts.receiptSigner;
  assert.equal(new URL(origin).hostname, "127.0.0.1");
  assert.equal(
    readFileSync(artifacts.variablesPath, "utf8"),
    envFileText(runVariables(plan, artifacts.authority, { origin, token })),
  );
  const facts = await fetch(`${origin}/receipt-facts`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(facts.status, 200);
  assert.deepEqual(await facts.json(), {
    actorFp: base64UrlEncode(artifacts.authority.actorFp),
    epoch: artifacts.authority.epoch,
  });
});

test("a value the file cannot carry is refused when the run is planned, before anything is minted, naming the variable and never the value", async (t) => {
  const { deps, request, runsLeft } = machine(t);
  const key = "fixture-quote-'-and-`";
  await assert.rejects(
    resolvePlan(request(CUSTODY, "custody", key), { ...deps, devAuthority: () => assert.fail("a plan makes no authority") }),
    (error) => error instanceof LaunchUsageError &&
      error.message.startsWith(`the run cannot write what it gives the gateway: ${SHIPPED.services.find((s) => s.name === CUSTODY.service).credentialBinding} holds both`) &&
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
  const { deps, request, runsLeft, served } = machine(t);
  const plan = await resolvePlan(request(AUDIT, "audit"), deps);
  await assert.rejects(
    performSetup(plan, { ...deps, devAuthority: async () => ({ ...AUTHORITY, peerFp: "fp\0" }) }),
    (error) => error instanceof EnvFileError && error.message.startsWith("DEV_RUN_PEER holds a NUL"),
  );
  assert.deepEqual(runsLeft(), []);
  assert.deepEqual(served.map(({ signer }) => signer.closed), [1], "the signer setup started is stopped");
});

test("a write that fails once the run's directory is made removes the directory", async (t) => {
  const { deps, request, runsLeft, served } = machine(t);
  const plan = await resolvePlan(request(AUDIT, "audit"), deps);
  const full = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  await assert.rejects(
    performSetup(plan, { ...deps, writeFileSync: () => { throw full; } }),
    (error) => error === full,
  );
  assert.deepEqual(runsLeft(), []);
  assert.deepEqual(served.map(({ signer }) => signer.closed), [1], "the signer setup started is stopped");
});

test("a run's directory that is there already is refused, naming CLOISTER_STATE_DIR, and left as it was", async (t) => {
  const { deps, request, served } = machine(t);
  const plan = await resolvePlan(request(AUDIT, "audit"), deps);
  mkdirSync(plan.runDir, { recursive: true });
  writeFileSync(join(plan.runDir, "kept"), "");
  const refused = await performSetup(plan, deps).then(() => assert.fail("the setup was not refused"), (error) => error);
  assert.ok(refused instanceof PreconditionError && !(refused instanceof LaunchUsageError), String(refused));
  assert.equal(
    refused.message,
    `the run's directory ${plan.runDir} could not be made (EEXIST). A run makes it beneath ` +
    "cloister's state directory: set CLOISTER_STATE_DIR to a directory you can write.",
  );
  assert.deepEqual(readdirSync(plan.runDir), ["kept"]);
  assert.deepEqual(served.map(({ signer }) => signer.closed), [1], "the signer setup started is stopped");
});

test("a signer that cannot be started ends the setup before anything is written", async (t) => {
  const { deps, request, runsLeft } = machine(t);
  const plan = await resolvePlan(request(AUDIT, "audit"), deps);
  const taken = Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" });
  await assert.rejects(
    performSetup(plan, { ...deps, serveReceiptSigner: async () => { throw taken; } }),
    (error) => error === taken,
  );
  assert.deepEqual(runsLeft(), []);
});
