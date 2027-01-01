// SPDX-License-Identifier: AGPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { GATEWAY_VARIABLES, launchSession } from "../../lib/harness/launch.mjs";
import { wranglerEnvironment } from "../../lib/harness/environment.mjs";
import { LocalDevError, startLocalRouter } from "../../lib/dev/router.mjs";
import { ENV_FILE_SETTINGS } from "../../lib/dev/wrangler-env-files.mjs";
import { standInAuthority, standInReceiptSigner, testDirectory } from "../fixtures/run-session.mjs";
import { sendNoSignals } from "../fixtures/stand-ins.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function withoutComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

function fakeChild() {
  return {
    pid: 1234,
    kill() {},
    on() {},
    once() {},
  };
}

test("normal CLI execution names neither Task nor source-tree tools", () => {
  const launchSource = withoutComments(
    readFileSync(resolve(ROOT, "cli/lib/harness/launch.mjs"), "utf8"),
  );
  assert.doesNotMatch(launchSource, /spawn\(["']task["']/);
  assert.doesNotMatch(launchSource, /tools\/harness-shim/);
  assert.doesNotMatch(launchSource, /tools\/harness-sandbox\/target/);
});

test("launchSession starts the local router as the checkout's wrangler, run by its bin with this Node and named its config and the run's files", async (t) => {
  sendNoSignals(t);
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push([command, args, options]);
    return fakeChild();
  };
  const plan = {
    root: ROOT,
    shimPort: 8799,
    auth: { mode: "custody" },
    target: {
      name: "fixture",
      baseUrlEnv: "FIXTURE_BASE_URL",
      stripEnv: [],
      apiKeyEnv: "FIXTURE_KEY",
      entryPoint: "fixture",
    },
    baseUrl: "http://127.0.0.1:8799",
    sandbox: null,
    // The Workers a launch starts beside cloister, read when it is planned.
    companions: [],
  };
  const runDir = testDirectory(t, "cli-runtime-boundary-run-");
  const artifacts = {
    // The run's authority, whose key, epoch and fingerprint the shim holds the
    // gateway's receipts to.
    authority: standInAuthority(),
    identity: {
      certDerB64Url: "cert",
      ephemeralPrivSeedB64Url: "seed",
      ephemeralPubB64Url: "pub",
    },
    runDir,
    // Never read: the router is started through the seam below.
    variablesPath: join(runDir, GATEWAY_VARIABLES),
    wrangler: { tmpDir: join(runDir, "tmp"), registryDir: join(runDir, "registry") },
    receiptSigner: standInReceiptSigner(),
  };

  /** @type {string[]} */
  const asked = [];
  const session = await launchSession(plan, artifacts, {
    spawn,
    // The operator's environment: a run gives wrangler what it states for it.
    env: { HOME: "/home/fixture", PATH: "/usr/bin", FAKE_SECRET: "fixture-not-a-secret" },
    // Exercise the real first-party router function with test-owned config
    // seams; a unit test must not require the developer's ignored .env.local.
    startLocalRouter: (options) => startLocalRouter({
      ...options,
      existsSync: () => true,
      assertConfigSourcesSafe: () => {},
      wranglerBin: () => ({ bin: "/fixture/wrangler/bin/wrangler.js", version: "0.0.0-fixture" }),
    }),
    assertPortsFree: () => {},
    waitForHealth: async (url) => { asked.push(url); },
    waitForPort: async () => {},
    stopGroup: async () => "ended",
    errLog: () => {},
  });
  await session.shutdown();

  // wrangler reads the checkout's wrangler.toml, serves at the port the run
  // asks its health at, binds the checkout's .env.local, then what the run
  // gives it, and is run by its bin with this Node.
  assert.deepEqual(asked, ["http://127.0.0.1:8787/health"]);
  assert.deepEqual(calls[0].slice(0, 2), [
    process.execPath,
    [
      "/fixture/wrangler/bin/wrangler.js", "dev", "--config", resolve(ROOT, "wrangler.toml"), "--port", "8787",
      "--env-file", resolve(ROOT, ".env.local"), "--env-file", artifacts.variablesPath,
    ],
  ]);
  assert.equal(calls[0][2].cwd, ROOT);
  assert.equal(calls[0][2].stdio, "inherit");
  assert.equal(calls[0][2].detached, true);
  // What the run states for a wrangler, and the settings that it bind the
  // files it is named alone: no other variable of the operator's.
  assert.deepEqual(calls[0][2].env, {
    ...wranglerEnvironment({ HOME: "/home/fixture", PATH: "/usr/bin" }, artifacts.wrangler),
    ...ENV_FILE_SETTINGS,
  });
  assert.equal(calls.some(([command]) => command === "task"), false);
});

test("startLocalRouter names the checkout's wrangler.toml, its port and .env.local to the checkout's wrangler, run by its bin with this Node, and runs the safety check", () => {
  const calls = [];
  /** @type {string[]} */
  const checked = [];
  /** @type {string[]} */
  const looked = [];
  const child = startLocalRouter({
    root: "/tmp/cloister-fixture",
    // The shell's own settings, which the launch pins: wrangler reads each
    // from its environment.
    env: { BASE: "kept", CLOUDFLARE_INCLUDE_PROCESS_ENV: "true", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" },
    existsSync: () => true,
    assertConfigSourcesSafe: (/** @type {string} */ root) => { checked.push(root); },
    wranglerBin: (/** @type {string} */ dir) => {
      looked.push(dir);
      return { bin: "/fixture/wrangler/bin/wrangler.js", version: "0.0.0-fixture" };
    },
    spawn: (...args) => { calls.push(args); return fakeChild(); },
  });

  assert.equal(child.pid, 1234);
  assert.deepEqual(checked, ["/tmp/cloister-fixture"]);
  assert.deepEqual(looked, ["/tmp/cloister-fixture"]);
  assert.deepEqual(calls[0].slice(0, 2), [
    process.execPath,
    [
      "/fixture/wrangler/bin/wrangler.js", "dev", "--config", "/tmp/cloister-fixture/wrangler.toml", "--port", "8787",
      "--env-file", "/tmp/cloister-fixture/.env.local",
    ],
  ]);
  // .env.local is wrangler's to read: the environment it is started with
  // holds the caller's variables and the settings, as the launch pins them.
  assert.deepEqual(calls[0][2].env, {
    BASE: "kept", CLOUDFLARE_INCLUDE_PROCESS_ENV: "false", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "true",
    X_LOCAL_EXPLORER: "false", X_LOCAL_OBSERVABILITY: "false",
  });
});

test("startLocalRouter has the Worker's port answer as the Worker alone, unless the shell it is given turns wrangler's explorer on", () => {
  // And what the explorer shows of past requests is kept where it is on,
  // unless the shell says otherwise of that alone.
  for (const [shell, explorer, record] of /** @type {const} */ ([
    [{}, "false", "false"],
    [{ X_LOCAL_EXPLORER: "true" }, "true", "true"],
    [{ X_LOCAL_EXPLORER: "true", X_LOCAL_OBSERVABILITY: "false" }, "true", "false"],
    [{ X_LOCAL_OBSERVABILITY: "true" }, "false", "true"],
  ])) {
    /** @type {any[]} */
    const calls = [];
    startLocalRouter({
      root: "/tmp/cloister-fixture",
      env: shell,
      existsSync: () => true,
      assertConfigSourcesSafe: () => {},
      wranglerBin: () => ({ bin: "/fixture/wrangler/bin/wrangler.js", version: "0.0.0-fixture" }),
      spawn: (...args) => { calls.push(args); return fakeChild(); },
    });
    const { X_LOCAL_EXPLORER, X_LOCAL_OBSERVABILITY } = calls[0][2].env;
    assert.deepEqual([X_LOCAL_EXPLORER, X_LOCAL_OBSERVABILITY], [explorer, record], JSON.stringify(shell));
  }
});

test("startLocalRouter refuses a checkout with no .env.local, and starts nothing", () => {
  const calls = [];
  assert.throws(
    () => startLocalRouter({
      root: "/tmp/cloister-fixture",
      env: {},
      existsSync: () => false,
      assertConfigSourcesSafe: () => {},
      wranglerBin: () => assert.fail("no wrangler is looked for before .env.local is"),
      spawn: (...args) => { calls.push(args); return fakeChild(); },
    }),
    (error) => error instanceof LocalDevError && error.message === ".env.local is missing.\nRun: cloister dev bootstrap",
  );
  assert.deepEqual(calls, []);
});

test("startLocalRouter refuses a checkout with no wrangler installed, after the safety check, and starts nothing", () => {
  const calls = [];
  /** @type {string[]} */
  const checked = [];
  assert.throws(
    () => startLocalRouter({
      root: "/tmp/cloister-fixture",
      env: {},
      existsSync: () => true,
      assertConfigSourcesSafe: (/** @type {string} */ root) => { checked.push(root); },
      wranglerBin: () => null,
      spawn: (...args) => { calls.push(args); return fakeChild(); },
    }),
    (error) => error instanceof LocalDevError &&
      error.message === "wrangler is not installed in /tmp/cloister-fixture.\nRun: cloister install",
  );
  assert.deepEqual(checked, ["/tmp/cloister-fixture"]);
  assert.deepEqual(calls, []);
});
