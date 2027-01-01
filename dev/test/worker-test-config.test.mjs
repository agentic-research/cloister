// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The worker tests' pool takes what a vitest config gives it and nothing the
// shell or the checkout holds beside it (dev/worker-test-config.mjs). Each
// child runs the pool's calls (fixtures/worker-test-pool.mjs) with an
// environment the test writes, as a shell could: wrangler told to bind the
// `.env` files and the process's variables, Miniflare told to read
// `Request.cf` from a file, as it does before it fetches one, wrangler told
// to write its log, and a proxy named, which wrangler warns of as its module
// starts, each in a home and a temp directory of the test's own. The proxy is
// an address on this machine, so a request made through it leaves none. A
// collector for workerd's traces is named by a text that is no address: a
// workerd that reads it says so, and does not start. What a child reports is
// names, never a value.
//
// Run with:
//   node --test dev/test/worker-test-config.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";

import { WORKER_TEST_SETTINGS } from "../worker-test-config.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const POOL = join(HERE, "fixtures", "worker-test-pool.mjs");

/** The colo of the `Request.cf` the shell's file holds. */
const SHELL_COLO = "FIXTURE";

/**
 * A shell that sets what wrangler and Miniflare read, with a home and a temp
 * directory of its own, and a Wrangler config with `.env` files beside it.
 */
function shell(t) {
  const dir = mkdtempSync(join(tmpdir(), "worker-test-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const temp = join(dir, "tmp");
  const project = join(dir, "project");
  for (const path of [home, temp, project]) mkdirSync(path);
  const cf = join(dir, "cf.json");
  writeFileSync(cf, JSON.stringify({ colo: SHELL_COLO }));
  writeFileSync(join(project, "wrangler.toml"), [
    'name = "fixture"',
    'main = "worker.js"',
    'compatibility_date = "2025-01-01"',
    "send_metrics = false",
    "",
    "[vars]",
    'FROM_CONFIG = "config"',
    "",
  ].join("\n"));
  writeFileSync(join(project, ".env"), "FROM_ENV=env\n");
  writeFileSync(join(project, ".env.local"), "FROM_ENV_LOCAL=env-local\n");
  return {
    home,
    temp,
    project,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: temp,
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "true",
      CLOUDFLARE_INCLUDE_PROCESS_ENV: "true",
      CLOUDFLARE_CF_FETCH_ENABLED: "true",
      CLOUDFLARE_CF_FETCH_PATH: cf,
      NODE_ENV: "production",
      WRANGLER_WRITE_LOGS: "true",
      HTTPS_PROXY: "http://127.0.0.1:9",
      FROM_SHELL: "shell",
    },
  };
}

/** The pool's process, run with `env` and given `args`, to its end. */
const poolRun = (env, ...args) =>
  spawnSync(process.execPath, [POOL, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe", "pipe"],
    timeout: 60_000,
  });

/** What the pool's process reads, run with `env`, given `args`: its report, on descriptor 3. */
function pool(env, ...args) {
  const run = poolRun(env, ...args);
  assert.equal(run.status, 0, `the pool's process ended ${run.signal ?? run.status}: ${run.error?.message ?? run.stderr}`);
  return JSON.parse(run.output[3]);
}

/** Every file beneath `dir`, by its path from there. */
function written(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

test("wrangler binds a config's .env files and the process's variables, and writes a log, unless the settings say otherwise", (t) => {
  const fixture = shell(t);
  const config = join(fixture.project, "wrangler.toml");

  const unset = pool(fixture.env, "wrangler", config);
  for (const name of ["FROM_CONFIG", "FROM_ENV", "FROM_ENV_LOCAL", "FROM_SHELL"]) assert.ok(unset.names.includes(name), name);
  assert.ok(written(fixture.home).some((path) => path.startsWith(join(".config", ".wrangler", "logs"))), "wrangler wrote no log");

  rmSync(fixture.home, { recursive: true });
  mkdirSync(fixture.home);
  const set = pool({ ...fixture.env, ...WORKER_TEST_SETTINGS }, "wrangler", config);
  assert.deepEqual(set.names, ["FROM_CONFIG"]);
  assert.deepEqual(written(fixture.home), []);
});

test("Miniflare reads the Request.cf a shell names, under vitest's NODE_ENV too, and none under the settings", (t) => {
  const fixture = shell(t);
  const config = join(fixture.project, "wrangler.toml");
  assert.equal(pool(fixture.env, "wrangler", config).colo, SHELL_COLO);
  assert.equal(pool({ ...fixture.env, NODE_ENV: "test" }, "wrangler", config).colo, SHELL_COLO);
  assert.notEqual(pool({ ...fixture.env, ...WORKER_TEST_SETTINGS }, "wrangler", config).colo, SHELL_COLO);
});

/** A shell's variable that names a collector for traces, by a text that is no address. */
const COLLECTOR = { OTEL_EXPORTER_OTLP_ENDPOINT: "the collector of the shell" };

test("the workerd Miniflare starts reads the collector for its traces that a shell names, and none under the settings", (t) => {
  const fixture = shell(t);
  const config = join(fixture.project, "wrangler.toml");
  const unset = poolRun({ ...fixture.env, ...COLLECTOR }, "wrangler", config);
  assert.notEqual(unset.status, 0);
  assert.ok(unset.stderr.includes(`OTEL_EXPORTER_OTLP_ENDPOINT=${COLLECTOR.OTEL_EXPORTER_OTLP_ENDPOINT}: expected an http(s) URL`), unset.stderr);
  // It starts, and serves the Worker that reports.
  pool({ ...fixture.env, ...COLLECTOR, ...WORKER_TEST_SETTINGS }, "wrangler", config);
});

test("a .dev.vars beside the config is bound whatever the settings say, so the config's directory holds nothing else", (t) => {
  const fixture = shell(t);
  writeFileSync(join(fixture.project, ".dev.vars"), "FROM_DEV_VARS=dev-vars\n");
  const set = pool({ ...fixture.env, ...WORKER_TEST_SETTINGS }, "wrangler", join(fixture.project, "wrangler.toml"));
  assert.deepEqual(set.names, ["FROM_CONFIG", "FROM_DEV_VARS"]);
});

for (const file of ["vitest.config.ts", "vitest.bench.config.ts"]) {
  test(`${file} gives the pool the checkout's wrangler.toml alone in a directory made for its process, which binds its [vars] and nothing of the shell's, and leaves nothing`, (t) => {
    const fixture = shell(t);
    const read = pool({ ...fixture.env, ...COLLECTOR }, "vitest", file);

    assert.equal(dirname(dirname(read.configPath)), fixture.temp, "the config's directory is not one made in the process's temp directory");
    assert.deepEqual(read.entries, ["wrangler.toml"]);
    assert.equal(read.link, join(ROOT, "wrangler.toml"));
    assert.equal(read.remoteBindings, false);
    const vars = parseToml(readFileSync(join(ROOT, "wrangler.toml"), "utf8")).vars;
    assert.deepEqual(read.names, Object.keys(vars).sort());
    assert.notEqual(read.colo, SHELL_COLO);

    // Once the process has ended, it has left nothing: wrangler logged its
    // warning of the proxy to no file.
    assert.deepEqual(written(fixture.home), []);
    assert.deepEqual(readdirSync(fixture.temp), []);
  });
}
