// SPDX-License-Identifier: AGPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { launchSession } from "../../lib/harness/launch.mjs";
import { LocalDevError, startLocalRouter } from "../../lib/dev/router.mjs";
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

test("launchSession starts the local router directly through pnpm", async (t) => {
  sendNoSignals(t);
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push([command, args, options]);
    return fakeChild();
  };
  const plan = {
    root: ROOT,
    shimPort: "8799",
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
  const artifacts = {
    identity: {
      certDerB64Url: "cert",
      ephemeralPrivSeedB64Url: "seed",
      ephemeralPubB64Url: "pub",
    },
    // Never read: the router is started through the seam below.
    variablesPath: "/run/fixture/gateway.env",
    ephemeralPaths: [],
  };

  const session = await launchSession(plan, artifacts, {
    spawn,
    // Exercise the real first-party router function with test-owned config
    // seams; a unit test must not require the developer's ignored .env.local.
    startLocalRouter: (options) => startLocalRouter({
      ...options,
      existsSync: () => true,
      assertConfigSourcesSafe: () => {},
    }),
    assertPortsFree: () => {},
    waitForHealth: async () => {},
    waitForPort: async () => {},
    stopGroup: async () => "ended",
    errLog: () => {},
  });
  await session.shutdown();

  // wrangler binds the checkout's .env.local, then what the run gives it.
  assert.deepEqual(calls[0].slice(0, 2), [
    "pnpm",
    ["exec", "wrangler", "dev", "--env-file", resolve(ROOT, ".env.local"), "--env-file", "/run/fixture/gateway.env"],
  ]);
  assert.equal(calls[0][2].cwd, ROOT);
  assert.equal(calls[0][2].stdio, "inherit");
  assert.equal(calls[0][2].detached, true);
  assert.equal(calls.some(([command]) => command === "task"), false);
});

test("startLocalRouter names .env.local to wrangler, without a shell, and runs the safety check", () => {
  const calls = [];
  /** @type {string[]} */
  const checked = [];
  const child = startLocalRouter({
    root: "/tmp/cloister-fixture",
    // The shell's own settings, which the launch pins: wrangler reads each
    // from its environment.
    env: {
      BASE: "kept", CLOUDFLARE_INCLUDE_PROCESS_ENV: "true", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
      DOTENV_KEY: "dotenv://:key_fixture@dotenv.local/vault/.env.vault?environment=development",
    },
    existsSync: () => true,
    assertConfigSourcesSafe: (/** @type {string} */ root) => { checked.push(root); },
    spawn: (...args) => { calls.push(args); return fakeChild(); },
  });

  assert.equal(child.pid, 1234);
  assert.deepEqual(checked, ["/tmp/cloister-fixture"]);
  assert.deepEqual(calls[0].slice(0, 2), ["pnpm", ["exec", "wrangler", "dev", "--env-file", "/tmp/cloister-fixture/.env.local"]]);
  // .env.local is wrangler's to read: the environment it is started with
  // holds the caller's variables and the settings, as the launch pins them.
  assert.deepEqual(calls[0][2].env, {
    BASE: "kept", CLOUDFLARE_INCLUDE_PROCESS_ENV: "false", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "true", DOTENV_KEY: "",
  });
});

test("startLocalRouter refuses a checkout with no .env.local, and starts nothing", () => {
  const calls = [];
  assert.throws(
    () => startLocalRouter({
      root: "/tmp/cloister-fixture",
      env: {},
      existsSync: (/** @type {string} */ path) => path !== "/tmp/cloister-fixture/.env.local",
      assertConfigSourcesSafe: () => {},
      spawn: (...args) => { calls.push(args); return fakeChild(); },
    }),
    (error) => error instanceof LocalDevError && error.message === ".env.local is missing.\nRun: cloister dev bootstrap",
  );
  assert.deepEqual(calls, []);
});

test("Vitest reuses the real Wrangler config from a directory of its own, so it binds none of the operator's env files", () => {
  const link = resolve(ROOT, "test/wrangler.vitest.toml");
  assert.equal(lstatSync(link).isSymbolicLink(), true, "test config must remain a single-source symlink");
  assert.equal(readlinkSync(link), "../wrangler.toml");
  const config = readFileSync(resolve(ROOT, "vitest.config.ts"), "utf8");
  assert.match(config, /test\/wrangler\.vitest\.toml/);
});
