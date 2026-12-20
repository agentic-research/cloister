// SPDX-License-Identifier: AGPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { main } from "../../commands/dev.mjs";
import { main as cli } from "../../index.mjs";
import { checkoutProblem } from "../../lib/dev/checkout.mjs";
import { COMMANDS } from "../../surface.mjs";

/** This repository: a Cloister checkout. */
const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** A directory holding the given files, removed after the test. */
function directory(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-dev-dir-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

test("dev bootstrap accepts an explicit checkout directory", async () => {
  const calls = [];
  const code = await main(["bootstrap", "--dir", CHECKOUT], {
    bootstrapLocalDev: async (options) => calls.push(options),
    log: () => {},
    errLog: () => {},
    env: { FIXTURE: "1" },
  });
  assert.equal(code, 0);
  assert.equal(calls[0].root, CHECKOUT);
  assert.deepEqual(calls[0].env, { FIXTURE: "1" });
});

test("dev serve starts the first-party router and waits for its exit", async () => {
  const child = { pid: 42 };
  let started;
  let ensured;
  const code = await main(["serve", "--dir", CHECKOUT], {
    ensureWorkerArtifacts: async (options) => { ensured = options; },
    startLocalRouter: (options) => { started = options; return child; },
    waitForChild: async (value) => {
      assert.equal(value, child);
      return 7;
    },
    log: () => {},
    errLog: () => {},
    env: {},
  });
  assert.equal(started.root, CHECKOUT);
  // The Worker's wasm must be provided BEFORE the router starts (cloister-1b92fa).
  assert.equal(ensured.root, CHECKOUT);
  assert.equal(code, 7);
});

// Each task that bundles the Worker runs `dev wasm` (worker:wasm,
// lint/test/worker-wasm.test.mjs), so the Taskfile and `dev serve` provide the
// modules through one function.
test("dev wasm provides the Worker's wasm modules and starts nothing", async () => {
  let ensured;
  const code = await main(["wasm", "--dir", CHECKOUT], {
    ensureWorkerArtifacts: async (options) => { ensured = options; },
    startLocalRouter: () => assert.fail("dev wasm starts no router"),
    log: () => {},
    errLog: () => {},
    env: { FIXTURE: "1" },
  });
  assert.equal(code, 0);
  assert.equal(ensured.root, CHECKOUT);
  assert.deepEqual(ensured.env, { FIXTURE: "1" });
});

test("dev wasm fails, naming the module, when one cannot be provided", async () => {
  const errors = [];
  const code = await main(["wasm", "--dir", CHECKOUT], {
    ensureWorkerArtifacts: async () => { throw new Error("building rs/target/wasm32-unknown-unknown/release/cloister_cas.wasm failed"); },
    log: () => {},
    errLog: (m) => errors.push(m),
    env: {},
  });
  assert.equal(code, 1);
  assert.match(errors.join("\n"), /^cloister dev: building \S+cloister_cas\.wasm failed/);
});

test("dev test invokes one deterministic first-party runner", async () => {
  const calls = [];
  const code = await main(["test", "--dir", CHECKOUT], {
    runNodeTests: (options) => {
      calls.push(options);
      return 9;
    },
    log: () => {},
    errLog: () => {},
    env: { FIXTURE: "1" },
  });
  assert.equal(code, 9);
  assert.equal(calls[0].root, CHECKOUT);
  assert.deepEqual(calls[0].env, { FIXTURE: "1" });
});

test("dev test waits for the run: its status is the command's, and so is an error it ends with", async () => {
  const errors = [];
  const deps = { log: () => {}, errLog: (line) => errors.push(line) };
  const later = (settle) => new Promise((resolveLater, reject) => setImmediate(() => settle(resolveLater, reject)));
  assert.equal(await main(["test", "--dir", CHECKOUT], { ...deps, runNodeTests: () => later((done) => done(130)) }), 130);
  assert.equal(
    await main(["test", "--dir", CHECKOUT], {
      ...deps,
      runNodeTests: () => later((_done, fail) => fail(new Error("spawn node ENOENT"))),
    }),
    1,
  );
  assert.deepEqual(errors, ["cloister dev: spawn node ENOENT"]);
});

test("a checkout is a directory whose package.json names the package this CLI's checkout names", (t) => {
  assert.equal(checkoutProblem(CHECKOUT), null);
  const cluster = directory(t, { "cluster.toml": "" });
  assert.equal(checkoutProblem(cluster), `${cluster} is not a Cloister checkout: it has no package.json`);
  const other = directory(t, { "package.json": JSON.stringify({ name: "my-worker" }) });
  assert.equal(
    checkoutProblem(other),
    `${other} is not a Cloister checkout: its package.json names "my-worker", and a checkout's names "cloister"`,
  );
  // A CLI whose own checkout names no package recognises none, rather than
  // every directory that has no package.json either.
  const unnamed = directory(t, { "package.json": "{}" });
  assert.throws(() => checkoutProblem(cluster, unnamed), /names no package, so a checkout cannot be recognised/);
});

test("every command declared to work on a checkout refuses a cluster directory, and writes nothing there", async (t) => {
  const declared = COMMANDS.filter((c) => c.worksIn === "checkout");
  assert.deepEqual(declared.map((c) => c.name), ["dev bootstrap", "dev serve", "dev wasm", "dev test"]);
  for (const command of declared) {
    const cluster = directory(t, { "cluster.toml": "" });
    let stderr = "";
    const code = await cli([...command.name.split(" "), "--dir", cluster], {
      stdout: { write: () => true },
      stderr: { write: (s) => { stderr += s; return true; } },
      env: { NO_COLOR: "1" },
    });
    assert.equal(code, 2, `${command.name}: ${stderr}`);
    assert.match(stderr, new RegExp(`cloister ${command.name}: ${cluster} is not a Cloister checkout: it has no package\\.json`));
    assert.match(stderr, /A cluster directory runs with `cloister cluster up`/);
    assert.deepEqual(readdirSync(cluster), ["cluster.toml"], `${command.name} wrote into the cluster directory`);
    assert.equal(existsSync(join(cluster, ".env.local")), false);
  }
});

test("dev help has no bootstrap, wasm, router, or test side effects", async () => {
  let sideEffects = 0;
  const output = [];
  const code = await main(["--help"], {
    bootstrapLocalDev: async () => { sideEffects++; },
    ensureWorkerArtifacts: async () => { sideEffects++; },
    startLocalRouter: () => { sideEffects++; },
    runNodeTests: () => { sideEffects++; },
    log: (line) => output.push(line),
    errLog: () => {},
  });
  assert.equal(code, 0);
  assert.equal(sideEffects, 0);
  assert.match(output.join("\n"), /cloister dev bootstrap/);
  assert.match(output.join("\n"), /cloister dev serve/);
  assert.match(output.join("\n"), /cloister dev wasm/);
  assert.match(output.join("\n"), /cloister dev test/);
});

test("`cloister dev` with no dev command names the dev commands, and exits 2", async () => {
  const errors = [];
  assert.equal(await main([], { log: () => assert.fail("not on stdout"), errLog: (line) => errors.push(line) }), 2);
  assert.match(errors.join("\n"), /Usage: cloister dev <command>[\s\S]*cloister dev bootstrap \.\.\.[\s\S]*cloister dev test \.\.\./);
});

test("a dev command takes the flags its declaration lists, each once", async () => {
  const refusals = [
    [["bootstrap", "--no-such-flag"], 'unknown option "--no-such-flag" for `cloister dev bootstrap`'],
    [["serve", "--dir"], "--dir requires a value"],
    [["test", "--dir", "a", "--dir", "b"], "--dir is given more than once"],
    [["test", "stray"], 'unexpected argument "stray" for `cloister dev test`'],
    [["restart"], 'unknown dev command "restart"'],
  ];
  for (const [argv, message] of refusals) {
    const errors = [];
    const code = await main(argv, {
      bootstrapLocalDev: async () => assert.fail("nothing runs"),
      startLocalRouter: () => assert.fail("nothing runs"),
      runNodeTests: () => assert.fail("nothing runs"),
      log: () => {},
      errLog: (line) => errors.push(line),
    });
    assert.equal(code, 2, argv.join(" "));
    assert.deepEqual(errors, [`cloister dev: ${message}`], argv.join(" "));
  }
});
