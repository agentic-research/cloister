// SPDX-License-Identifier: AGPL-3.0-or-later

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { main, waitForChild } from "../../commands/dev.mjs";
import { StopRequested, listenForStop } from "../../lib/child-processes.mjs";
import { STOP_SIGNALS } from "../../lib/stop-signals.mjs";
import { main as cli } from "../../index.mjs";
import { checkoutProblem } from "../../lib/dev/checkout.mjs";
import { COMMANDS } from "../../surface.mjs";
import { clusterCopy, servedEdit, staleDeclaration } from "../fixtures/cluster-copy.mjs";

/** This repository: a Cloister checkout. */
const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** A directory holding the given files, removed after the test. */
function directory(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-dev-dir-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

/**
 * What the dev commands hear a stop from, in a test: the signals of an
 * emitter of its own, and no standard stream.
 */
function heard() {
  const signals = new EventEmitter();
  return { signals, listenForStop: (options) => listenForStop({ ...options, signals, streams: [] }) };
}

test("dev bootstrap works on the checkout it is named, and exits with bootstrap's status", async () => {
  for (const status of [0, 1]) {
    const calls = [];
    const { signals, listenForStop: listen } = heard();
    const code = await main(["bootstrap", "--dir", CHECKOUT], {
      listenForStop: listen,
      bootstrapLocalDev: async (options) => {
        calls.push(options);
        assert.equal(signals.listenerCount("SIGINT"), 1, "bootstrap runs while a stop is heard");
        return { status };
      },
      log: () => {},
      errLog: () => {},
      env: { FIXTURE: "1" },
    });
    assert.equal(code, status);
    assert.equal(calls[0].root, CHECKOUT);
    assert.deepEqual(calls[0].env, { FIXTURE: "1" });
    assert.equal(calls[0].stop.aborted, false);
    assert.equal(signals.listenerCount("SIGINT"), 0, "the stop is no longer heard once bootstrap has ended");
  }
});

test("a stop while dev bootstrap runs ends it with the stop's status", async () => {
  const { signals, listenForStop: listen } = heard();
  const errors = [];
  const code = await main(["bootstrap", "--dir", CHECKOUT], {
    listenForStop: listen,
    bootstrapLocalDev: async ({ stop }) => {
      signals.emit("SIGTERM", "SIGTERM");
      stop.throwIfAborted();
      assert.fail("a stop it was asked for ends bootstrap");
    },
    log: () => {},
    errLog: (line) => errors.push(line),
  });
  assert.equal(code, new StopRequested("SIGTERM").exitCode);
  assert.deepEqual(errors, [`cloister dev bootstrap: ${new StopRequested("SIGTERM").message}; stopping`]);
});

test("dev serve starts the first-party router and waits for its exit", async (t) => {
  const { dir } = await clusterCopy(t);
  const child = { pid: 42 };
  const { signals, listenForStop: listen } = heard();
  let started;
  let ensured;
  const code = await main(["serve", "--dir", dir], {
    listenForStop: listen,
    ensureWorkerArtifacts: async (options) => { ensured = options; },
    startLocalRouter: (options) => { started = options; return child; },
    waitForChild: async (value, { stop }) => {
      assert.equal(value, child);
      // Every stop signal is heard while the router runs, and handed to the wait.
      assert.deepEqual(STOP_SIGNALS.map((signal) => signals.listenerCount(signal)), STOP_SIGNALS.map(() => 1));
      assert.equal(stop.aborted, false);
      return 7;
    },
    log: () => {},
    errLog: () => {},
    env: {},
  });
  assert.equal(started.root, dir);
  // The Worker's wasm must be provided BEFORE the router starts (cloister-1b92fa).
  assert.equal(ensured.root, dir);
  assert.equal(code, 7);
  assert.deepEqual(STOP_SIGNALS.map((signal) => signals.listenerCount(signal)), STOP_SIGNALS.map(() => 0));
});

test("dev serve builds and starts nothing where the declaration its Worker serves is not what cluster.toml renders now (ADR-0090 §4)", async (t) => {
  const { dir, edit } = await clusterCopy(t);
  edit(servedEdit);
  const errors = [];
  const code = await main(["serve", "--dir", dir], {
    ensureWorkerArtifacts: () => assert.fail("the wasm is built"),
    startLocalRouter: () => assert.fail("the router starts"),
    log: () => {},
    errLog: (line) => errors.push(line),
    env: {},
  });
  assert.deepEqual([code, errors], [1, [`cloister dev serve: ${staleDeclaration(dir)}`]]);
  // `dev wasm` starts no gateway, so it asks nothing of the declaration.
  const built = [];
  assert.equal(await main(["wasm", "--dir", dir], {
    ensureWorkerArtifacts: async ({ root }) => { built.push(root); },
    log: () => {},
    errLog: (line) => assert.fail(line),
    env: {},
  }), 0);
  assert.deepEqual(built, [dir]);
});

/** A router stand-in, with no id: a stop asks it itself (cli/lib/child-processes.mjs). */
function router() {
  return Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    kill: () => true,
    end(code, signal) {
      this.exitCode = code;
      this.signalCode = signal;
      this.emit("exit", code, signal);
    },
  });
}

test("dev serve, asked to stop, stops the router's group and ends with the stop's status once it has ended", async () => {
  const child = router();
  const stop = new AbortController();
  const stopped = [];
  const waited = waitForChild(child, {
    stop: stop.signal,
    stopGroup: async (value) => { stopped.push(value); return "ended"; },
  });
  stop.abort(new StopRequested("SIGTERM"));
  // The router's own exit after the stop changes nothing: the stop decides.
  child.end(null, "SIGTERM");
  assert.equal(await waited, 143);
  assert.deepEqual(stopped, [child]);
});

test("dev serve ends with 1 when the router had to be killed, or did not end", async () => {
  for (const how of ["killed", "running"]) {
    const child = router();
    const stop = new AbortController();
    const errors = [];
    const waited = waitForChild(child, { stop: stop.signal, stopGroup: async () => how, errLog: (m) => errors.push(m) });
    stop.abort(new StopRequested("SIGINT"));
    assert.equal(await waited, 1, how);
    assert.equal(errors.length, how === "running" ? 1 : 0, errors.join("\n"));
  }
});

test("a router that ends by itself gives dev serve its status, and 1 when a signal ended it", async () => {
  const exits = [[3, null, 3], [0, null, 0], [null, "SIGKILL", 1]];
  for (const [code, signal, expected] of exits) {
    const child = router();
    const stop = new AbortController();
    const waited = waitForChild(child, { stop: stop.signal, stopGroup: async () => assert.fail("nothing to stop") });
    child.end(code, signal);
    assert.equal(await waited, expected);
    // A stop after the router has ended stops nothing.
    stop.abort(new StopRequested("SIGTERM"));
  }
});

test("a stop before the router starts: dev serve and dev wasm start nothing and end with the stop's status", async (t) => {
  const { dir } = await clusterCopy(t);
  for (const [subcommand, expected] of [["serve", 128 + 15], ["wasm", 128 + 15]]) {
    const { signals, listenForStop: listen } = heard();
    const errors = [];
    const code = await main([subcommand, "--dir", dir], {
      listenForStop: listen,
      ensureWorkerArtifacts: ({ stop }) => new Promise((_resolve, reject) => {
        stop.addEventListener("abort", () => reject(stop.reason));
        signals.emit("SIGTERM", "SIGTERM");
      }),
      startLocalRouter: () => assert.fail("started after the stop"),
      log: () => {},
      errLog: (m) => errors.push(m),
      env: {},
    });
    assert.equal(code, expected, subcommand);
    assert.deepEqual(errors, [`cloister dev ${subcommand}: stopped by SIGTERM; stopping`]);
    assert.deepEqual(STOP_SIGNALS.map((signal) => signals.listenerCount(signal)), STOP_SIGNALS.map(() => 0));
  }
});

// Each task that bundles the Worker runs `dev wasm` (worker:wasm,
// lint/test/worker-wasm.test.mjs), so the Taskfile and `dev serve` provide the
// modules through one function.
test("dev wasm provides the Worker's wasm modules and starts nothing", async () => {
  let ensured;
  const code = await main(["wasm", "--dir", CHECKOUT], {
    listenForStop: heard().listenForStop,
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
    listenForStop: heard().listenForStop,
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
