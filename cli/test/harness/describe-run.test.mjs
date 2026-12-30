// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a run would launch and admit, said without running it: `describeRun`,
// which `cloister run --dry-run` prints (ADR-0061, amended 2026-12-20).
//
// It reads the declaration with the function a run reads it with, and each
// declared skill with the function a run reads it with. These hold the two to
// each other: it refuses what a run refuses of the declaration, in the same
// words, and it describes the directory a run is granted.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { KEPT_EVERYWHERE } from "../../lib/harness/environment.mjs";
import { describeRun, LaunchUsageError, resolvePlan } from "../../lib/harness/launch.mjs";
import { digestSkillDir } from "../../lib/harness/skills.mjs";
import { DEFAULT_TARGET, loadHarnessConfig } from "../../lib/harness/targets.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
/** The shipped harness targets and the services they name. */
const SHIPPED = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));
const OTHER = SHIPPED.targets.find((target) => target.name !== DEFAULT_TARGET);
const NO_SUCH_PIN = `sha256:${"0".repeat(64)}`;

/** A home directory of the test's own, with `held` in a state directory's skills. */
function homeDir(t, stateDir, held = []) {
  const home = mkdtempSync(join(tmpdir(), "describe-run-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const name of held) {
    mkdirSync(join(home, stateDir, "skills", name), { recursive: true });
    writeFileSync(join(home, stateDir, "skills", name, "SKILL.md"), name);
  }
  return home;
}

/** What nothing that only describes a run may call. */
const INERT = {
  writeFileSync: () => assert.fail("describing a run writes nothing"),
  spawn: () => assert.fail("describing a run starts nothing"),
  mkdirSync: () => assert.fail("describing a run makes nothing"),
  // What the machine grants every confined run, and the Workers that serve
  // beside the gateway, are the test's: none of either.
  systemGrants: () => ({ readDirectories: [], readWriteDirectories: [], readFiles: [] }),
  companionWorkers: () => [],
};

/** A confined run's request for a repository of the test's own, and a harness at a path a plan only names. */
function confined(t) {
  const repo = mkdtempSync(join(tmpdir(), "describe-run-repo-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  return { provider: "nono", workdirs: [repo], harnessBin: "/opt/harness/bin/harness" };
}

const declaring = (skills, config = SHIPPED) => async () => ({ ...config, skills });

test("a confined run is described by the declared target's state directory and each declared skill's state", async (t) => {
  const target = SHIPPED.targets.find((row) => row.name === DEFAULT_TARGET);
  const home = homeDir(t, target.stateDir, ["held", "moved", "extra"]);
  const skillsDir = join(home, target.stateDir, "skills");
  const pin = digestSkillDir(join(skillsDir, "held"));
  const described = await describeRun({ root: "/nowhere", targetName: null, shimPort: "8799", sandbox: confined(t) }, {
    ...INERT,
    env: {},
    homedir: () => home,
    // The run's scratch goes beneath the system's temporary directory.
    tmpdir: () => home,
    loadHarnessConfig: declaring([
      { name: "held", digest: pin },
      { name: "moved", digest: NO_SUCH_PIN },
      { name: "gone", digest: "" },
    ]),
  });
  assert.equal(described.target, target);
  assert.deepEqual(described.confined, {
    stateDir: join(home, target.stateDir),
    configFile: `${join(home, target.stateDir)}.json`,
    // Named by the run that makes it, so the dry run names where.
    scratch: join(realpathSync.native(home), "cloister-run-<id>"),
    skillsDir,
    skills: {
      declared: [
        { name: "held", pin, digest: pin, state: "pinned" },
        { name: "moved", pin: NO_SUCH_PIN, digest: digestSkillDir(join(skillsDir, "moved")), state: "CHANGED" },
        { name: "gone", pin: "", digest: "", state: "ABSENT" },
      ],
      undeclared: ["extra"],
    },
    // The one port the agent may dial, and nothing the run withholds is reached.
    shimPort: 8799,
    withheld: null,
    // What the harness's environment holds in each mode its target declares:
    // the subscription token is kept in audit alone.
    environment: Object.fromEntries(target.authModes.map((mode) => [mode, {
      keep: [...KEPT_EVERYWHERE, ...(mode === "audit" ? [target.subscriptionTokenEnv] : [])],
      set: [target.baseUrlEnv, "TMPDIR", "TMP", "TEMP"],
    }])),
  });
});

test("the directories described are the ones a run is granted", async (t) => {
  // `resolvePlan` resolves the sandbox a run is confined to. Both take the
  // state directory from the declared target, under the same home, and the
  // scratch directory from the same temporary directory.
  const home = homeDir(t, OTHER.stateDir, ["held"]);
  const deps = {
    ...INERT,
    env: {},
    homedir: () => home,
    tmpdir: () => home,
    loadHarnessConfig: declaring([]),
    exists: () => true,
    // The harness's executable and the confinement helper are the machine's.
    realpathSync: (/** @type {string} */ path) => path,
    resolveNativeHelper: () => "/opt/cloister/libexec/cloister-harness",
  };
  const root = mkdtempSync(join(tmpdir(), "describe-run-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sandbox = confined(t);
  const plan = await resolvePlan({
    root,
    targetName: OTHER.name,
    setupOnly: true,
    credentialEnv: { [OTHER.apiKeyEnv]: "a-key-for-the-test" },
    shimPort: "8799",
    sandbox,
  }, deps);
  const described = await describeRun({ root, targetName: OTHER.name, setupOnly: true, shimPort: "8799", sandbox }, deps);
  assert.equal(described.confined.stateDir, plan.sandbox.stateDir);
  assert.equal(described.confined.configFile, plan.sandbox.configFile);
  assert.equal(described.confined.stateDir, join(home, OTHER.stateDir));
  assert.equal(dirname(described.confined.scratch), dirname(plan.sandbox.scratchDir));
});

test("an environment that moves the harness's state is refused by a run and its dry run, in the same words", async (t) => {
  // The harness keeps its state in the directory its target declares, which a
  // run grants and whose skills it verifies, and is given no variable that
  // moves it. Started there for an operator whose state is elsewhere, it would
  // run on another login and other skills, so a run refuses (ADR-0061, amended
  // 2026-12-22).
  const home = homeDir(t, OTHER.stateDir);
  const elsewhere = join(home, "elsewhere");
  const deps = {
    ...INERT,
    env: { [OTHER.stateDirEnv]: elsewhere },
    homedir: () => home,
    tmpdir: () => home,
    loadHarnessConfig: declaring([]),
    exists: () => true,
    realpathSync: (/** @type {string} */ path) => path,
    resolveNativeHelper: () => "/opt/cloister/libexec/cloister-harness",
  };
  const sandbox = confined(t);
  /** @type {string[]} */
  const words = [];
  const refused = (/** @type {any} */ error) => {
    words.push(error.message);
    return error instanceof LaunchUsageError && error.message.startsWith(`${OTHER.stateDirEnv} is set`);
  };
  await assert.rejects(describeRun({ root: "/nowhere", targetName: OTHER.name, shimPort: "8799", sandbox }, deps), refused);
  await assert.rejects(resolvePlan({
    root: "/nowhere", targetName: OTHER.name, setupOnly: true, shimPort: "8799",
    credentialEnv: { [OTHER.apiKeyEnv]: "a-key-for-the-test" }, sandbox,
  }, deps), refused);
  assert.equal(words[0], words[1], "a dry run refuses in the run's words");
  assert.ok(words[0].includes(join(home, OTHER.stateDir)), "it names the directory a run grants");
  assert.ok(!words[0].includes(elsewhere), "and not the value it refuses");
  // An empty value names no directory.
  const described = await describeRun(
    { root: "/nowhere", targetName: OTHER.name, shimPort: "8799", sandbox },
    { ...deps, env: { [OTHER.stateDirEnv]: "" } },
  );
  assert.equal(described.confined?.stateDir, join(home, OTHER.stateDir));
});

test("the harness named, or HARNESS_TARGET, selects the target as a run selects it", async (t) => {
  const home = homeDir(t, OTHER.stateDir);
  const deps = { ...INERT, homedir: () => home, loadHarnessConfig: declaring([]) };
  const named = await describeRun({ root: "/nowhere", targetName: OTHER.name, shimPort: "8799", sandbox: confined(t) }, { ...deps, env: {} });
  assert.equal(named.target.name, OTHER.name);
  assert.equal(named.confined.skillsDir, join(home, OTHER.stateDir, "skills"));
  const fromEnv = await describeRun(
    { root: "/nowhere", targetName: null, shimPort: "8799", sandbox: confined(t) },
    { ...deps, env: { HARNESS_TARGET: OTHER.name } },
  );
  assert.equal(fromEnv.target.name, OTHER.name);
});

test("an unconfined run verifies no skill, so none is read", async () => {
  const described = await describeRun({ root: "/nowhere", targetName: null, shimPort: "8799", sandbox: null }, {
    ...INERT,
    env: {},
    homedir: () => assert.fail("an unconfined run is granted no state directory"),
    readdirSync: () => assert.fail("an unconfined run verifies no skill"),
    loadHarnessConfig: declaring([{ name: "gone", digest: NO_SUCH_PIN }]),
  });
  assert.equal(described.target.name, DEFAULT_TARGET);
  assert.equal(described.confined, null);
});

test("it refuses what a run refuses of the declaration, in the same words", async (t) => {
  const custodyOnly = SHIPPED.targets.find((target) => !target.authModes.includes("audit"));
  assert.ok(custodyOnly, "the shipped declaration has a target with no audit mode");
  const cases = [
    { name: "a harness no target declares", request: { targetName: "nope" }, config: SHIPPED, refusal: /^unknown harness target "nope" \(declared: / },
    {
      name: "a target whose service is not declared",
      request: { targetName: null },
      config: { ...SHIPPED, services: [] },
      refusal: /names service .*, which no \[\[gateway\.vaultProxyServices\]\] entry declares/,
    },
    {
      name: "a target that declares custody, whose service names no binding for its key",
      request: { targetName: custodyOnly.name },
      config: { ...SHIPPED, services: SHIPPED.services.map((service) => ({ ...service, credentialBinding: "" })) },
      refusal: /declares custody, and its service .* names no credentialBinding, the binding the vault reads its key from/,
    },
    { name: "no target declared", request: { targetName: null }, config: { ...SHIPPED, targets: [] }, refusal: /^no harness targets declared/ },
    {
      name: "--audit on a target that declares no audit mode",
      request: { targetName: custodyOnly.name, wantsAudit: true },
      config: SHIPPED,
      refusal: /does not support --audit \(declared modes: custody\)/,
    },
    {
      name: "a shim port that is no TCP port",
      request: { targetName: null, shimPort: "0" },
      config: SHIPPED,
      refusal: /^--shim-port must be a TCP port from 1 to 65535 written in decimal digits with no leading zero, got "0"$/,
    },
  ];
  const root = mkdtempSync(join(tmpdir(), "describe-run-refused-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const { name, request, config, refusal } of cases) {
    const deps = { ...INERT, env: {}, homedir: () => root, loadHarnessConfig: declaring([], config), exists: () => true };
    const described = await describeRun({ root, shimPort: "8799", sandbox: confined(t), ...request }, deps).then(
      () => assert.fail(`${name}: described`),
      (error) => error,
    );
    assert.ok(described instanceof LaunchUsageError, `${name}: ${described}`);
    assert.match(described.message, refusal, name);
    const run = await resolvePlan({ root, setupOnly: true, credentialEnv: {}, shimPort: "8799", sandbox: null, ...request }, deps).then(
      () => assert.fail(`${name}: a run resolved`),
      (error) => error,
    );
    assert.ok(run instanceof LaunchUsageError, `${name}: ${run}`);
    assert.equal(described.message, run.message, `${name}: the dry run and the run refuse in the same words`);
  }
});

test("a declared certificate lifetime no longer than a signed request may take to arrive is refused, by a run and its dry run alike", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "describe-run-lifetime-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  /** @param {number} seconds */
  const deps = (seconds) => ({
    ...INERT,
    env: {},
    homedir: () => root,
    loadHarnessConfig: declaring([], { ...SHIPPED, policy: { ...SHIPPED.policy, maxCertLifetimeSeconds: seconds } }),
  });
  const request = { root, targetName: null, shimPort: "8799", sandbox: null };
  const run = { ...request, setupOnly: true, credentialEnv: {} };
  const refused = (/** @type {unknown} */ error) => {
    assert.ok(error instanceof LaunchUsageError, String(error));
    assert.equal(
      error.message,
      "the gateway's maximum certificate lifetime ([gateway.policy].maxCertLifetimeSeconds) is 60 s, " +
        "and the shim signs only with a certificate that stays valid for the 60 s a signed request may take " +
        "to reach the gateway: declare more than 60.",
    );
    return true;
  };
  await assert.rejects(describeRun(request, deps(60)), refused);
  await assert.rejects(resolvePlan(run, deps(60)), refused);
  assert.equal((await describeRun(request, deps(61))).confined, null);
  assert.equal((await resolvePlan(run, deps(61))).certificateLifetimeSeconds, 61);
});

test("an unconfined dry run reads the shim's port, as an unconfined run does", async () => {
  const deps = { ...INERT, env: {}, loadHarnessConfig: declaring([]) };
  const request = { root: "/nowhere", targetName: null, sandbox: null };
  await assert.rejects(
    describeRun({ ...request, shimPort: "08799" }, deps),
    (error) => error instanceof LaunchUsageError && error.message.startsWith("--shim-port must be"),
  );
  assert.equal((await describeRun({ ...request, shimPort: "9123" }, deps)).confined, null);
});

test("a cluster.toml the parser refuses is refused with its path, by the reader a run uses", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "describe-run-toml-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "cluster.toml"), "bundles = [\n");
  await assert.rejects(
    describeRun({ root, targetName: null, shimPort: "8799", sandbox: confined(t) }, { ...INERT, env: {}, homedir: () => root }),
    (error) => error instanceof LaunchUsageError && error.message.startsWith(`${join(root, "cluster.toml")}: `),
  );
});
