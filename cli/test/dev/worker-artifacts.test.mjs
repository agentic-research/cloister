// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cloister-1b92fa: `cloister run` / `cloister dev serve` started wrangler on a
// checkout where nothing had produced the Worker's wasm modules, and wrangler
// died at bundle time. ensureWorkerArtifacts is the one provider; these tests
// pin that it covers every import and fails by name rather than letting
// wrangler fail 40 lines into its own stack trace.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { StopRequested } from "../../lib/child-processes.mjs";
import { WORKER_WASM, ensureWorkerArtifacts } from "../../lib/dev/worker-artifacts.mjs";
import { main as devMain } from "../../commands/dev.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Every `.wasm` path imported under src/, resolved relative to the repo root. */
function srcWasmImports() {
  const out = new Set();
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".ts")) {
        for (const m of readFileSync(p, "utf8").matchAll(/from\s+"([^"]+\.wasm)"/g)) {
          out.add(resolve(dirname(p), m[1]).slice(ROOT.length + 1));
        }
      }
    }
  };
  walk(resolve(ROOT, "src"));
  return [...out].sort();
}

test("every wasm module the Worker imports is provided by ensureWorkerArtifacts", () => {
  const imported = srcWasmImports();
  assert.ok(imported.length >= 2, `expected the Worker to import its wasm modules, saw ${imported}`);
  const provided = new Set(WORKER_WASM.map((m) => m.path));
  for (const p of imported) {
    assert.ok(provided.has(p), `src/ imports ${p}, which nothing in the CLI provides — wrangler will die at bundle time`);
  }
});

test("every LLO-sourced module has a pinned digest", () => {
  const lock = JSON.parse(readFileSync(resolve(ROOT, "schema-bridge.lock.json"), "utf8"));
  for (const m of WORKER_WASM.filter((x) => x.source === "llo")) {
    assert.match(lock.wasm?.[m.name] ?? "", /^[0-9a-f]{64}$/, `${m.name} has no digest under "wasm"`);
  }
});

/**
 * What stands in for cargo: a child with no id, which ends with `status` when
 * it is started, or, when `status` is null, when it is asked to end. It has no
 * id, so a stop asks it itself (cli/lib/child-processes.mjs).
 */
function cargoStandIn(status) {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    stdout: null,
    asked: [],
    kill(signal) {
      child.asked.push(signal);
      setImmediate(() => { child.signalCode = signal; child.emit("exit", null, signal); child.emit("close", null, signal); });
      return true;
    },
  });
  if (status !== null) setImmediate(() => { child.exitCode = status; child.emit("exit", status, null); child.emit("close", status, null); });
  return child;
}

function fakes({ cargoStatus = 0, exists = () => true, fetchError = null } = {}) {
  const calls = { cargo: [], fetched: [], children: [] };
  return {
    calls,
    opts: {
      root: "/tmp/cloister",
      env: {},
      log: () => {},
      existsSync: exists,
      ensureWasm: async (name, options) => {
        if (fetchError) throw fetchError;
        calls.fetched.push({ name, signal: options?.signal });
        return `/x/${name}`;
      },
      spawn: (cmd, args, o) => {
        calls.cargo.push({ cmd, args, cwd: o.cwd, wrapper: o.env.RUSTC_WRAPPER, detached: o.detached });
        const child = cargoStandIn(cargoStatus);
        calls.children.push(child);
        return child;
      },
    },
  };
}

test("LLO modules are fetched and cargo modules are built, even when the file exists", async () => {
  // "Skip if present" would serve a module built from an older pin after a
  // bump; cargo's own freshness check is what makes a warm build cheap.
  const { calls, opts } = fakes();
  await ensureWorkerArtifacts(opts);
  assert.deepEqual(calls.fetched.map((f) => f.name), ["leyline_sign.wasm"]);
  assert.equal(calls.cargo.length, 1);
  assert.equal(calls.cargo[0].cmd, "cargo");
  assert.deepEqual(calls.cargo[0].args, ["build", "--release", "--target", "wasm32-unknown-unknown", "-p", "cloister-cas"]);
  assert.equal(calls.cargo[0].cwd, "/tmp/cloister/rs");
  assert.equal(calls.cargo[0].wrapper, "");
  // cargo, and every rustc it starts, in a process group of their own, which a stop ends.
  assert.equal(calls.cargo[0].detached, true);
});

test("a stop ends the build: cargo's group is asked to end, and the build throws the stop", async () => {
  const { calls, opts } = fakes({ cargoStatus: null });
  const stop = new AbortController();
  const built = ensureWorkerArtifacts({ ...opts, stop: stop.signal });
  // The download is handed the stop, so it ends with it.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.fetched[0].signal, stop.signal);
  assert.equal(calls.cargo.length, 1);
  const reason = new StopRequested("SIGTERM");
  stop.abort(reason);
  await assert.rejects(built, (error) => error === reason);
  assert.deepEqual(calls.children[0].asked, ["SIGTERM"]);
});

test("a stop asked for before the build starts nothing", async () => {
  const { calls, opts } = fakes();
  const stop = new AbortController();
  const reason = new StopRequested("SIGINT");
  stop.abort(reason);
  await assert.rejects(ensureWorkerArtifacts({ ...opts, stop: stop.signal }), (error) => error === reason);
  assert.deepEqual(calls.fetched, []);
  assert.deepEqual(calls.cargo, []);
});

test("a stop during the download is the stop, not a failed download", async () => {
  const { opts } = fakes();
  const stop = new AbortController();
  const reason = new StopRequested("SIGHUP");
  const fetching = ensureWorkerArtifacts({
    ...opts,
    stop: stop.signal,
    ensureWasm: (_name, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
    }),
  });
  stop.abort(reason);
  await assert.rejects(fetching, (error) => error === reason);
});

test("a failed cargo build is a named error that says how to fix it", async () => {
  const { opts } = fakes({ cargoStatus: 101 });
  await assert.rejects(ensureWorkerArtifacts(opts), /cloister_cas\.wasm failed \(cargo exit 101\)[\s\S]*rustup target add wasm32-unknown-unknown/);
});

test("a cargo that cannot start is a named error", async () => {
  const { opts } = fakes();
  const missing = {
    ...opts,
    spawn: () => {
      const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, stdout: null, kill: () => true });
      setImmediate(() => child.emit("error", Object.assign(new Error("spawn cargo ENOENT"), { code: "ENOENT" })));
      return child;
    },
  };
  await assert.rejects(ensureWorkerArtifacts(missing), /cloister_cas\.wasm failed \(cargo spawn cargo ENOENT\)/);
});

test("a digest failure on the LLO asset stops the start", async () => {
  const { opts } = fakes({ fetchError: new Error("schema-bridge: DIGEST MISMATCH for leyline_sign.wasm") });
  await assert.rejects(ensureWorkerArtifacts(opts), /leyline_sign\.wasm: schema-bridge: DIGEST MISMATCH/);
});

test("dev serve does not start the router when the wasm cannot be provided", async () => {
  let started = false;
  let err = "";
  const code = await devMain(["serve", "--dir", ROOT], {
    ensureWorkerArtifacts: async () => { throw new Error("building cloister_cas.wasm failed"); },
    startLocalRouter: () => { started = true; return {}; },
    waitForChild: async () => 0,
    log: () => {},
    errLog: (m) => { err += m; },
    env: {},
  });
  assert.equal(code, 1);
  assert.equal(started, false, "router started without its wasm");
  assert.match(err, /cloister_cas\.wasm failed/);
});
