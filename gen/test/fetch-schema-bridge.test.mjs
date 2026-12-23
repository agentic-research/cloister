// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for fetch-schema-bridge (cloister-9170d0): the lock this checkout
// ships, and the script the repository's tasks and CI run.
//
// The fetch itself, and each way it refuses, is the CLI's:
// cli/test/runtime/llo-release.test.mjs.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { assetTarget, readLock } from "../../cli/lib/runtime/llo-release.mjs";
import { taskGraph } from "../../lint/lib/taskfiles.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const LOCK = readLock(ROOT);
const SCRIPT = "gen/fetch-schema-bridge.mjs";

/** The script, run as a task runs it: from the checkout's root, by its relative name. */
function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" });
}

// ── One fetch a run ───────────────────────────────────────────────────────

test("one task fetches the generators, once a run, and each task that runs one waits for it", () => {
  // `task lint` starts several drift checks at once, and each depends on the
  // task that fetches the generators. Task ran it once for each until it was
  // declared `run: once`, so one run asked the release for each generator
  // several times at once, and one failed answer failed the gate.
  const graph = taskGraph(ROOT);
  const fetcher = graph.get("schema-bridge:build");
  assert.ok(fetcher, "no task is named schema-bridge:build");
  assert.equal(fetcher.run, "once", "schema-bridge:build must be `run: once`, so a run fetches each generator once");
  assert.ok(fetcher.cmds.length > 0);
  for (const cmd of fetcher.cmds) assert.ok(cmd.startsWith(`node ${SCRIPT} `), `${cmd} is not a fetch of a generator`);
  const waiting = [];
  const problems = [];
  for (const [name, task] of graph) {
    if (name === "schema-bridge:build" || !task.cmds.some((cmd) => cmd.includes(SCRIPT))) continue;
    if (task.deps.includes("schema-bridge:build")) waiting.push(name);
    else problems.push(`${name} runs ${SCRIPT} and does not depend on schema-bridge:build`);
  }
  assert.deepEqual(problems, []);
  // The drift checks run a generator: the test reads real tasks.
  for (const name of ["cluster:zod:check-drift", "cloister:zod:check-drift"]) {
    assert.ok(waiting.includes(name), `${name} is not read as a task that runs a generator`);
  }
});

// ── The lockfile is real and complete ─────────────────────────────────────

test("every generator cloister uses is pinned for every published target", () => {
  const targets = ["darwin-amd64", "darwin-arm64", "linux-amd64", "linux-arm64"];
  for (const name of ["capnpc-schema-bridge-zod", "capnpc-schema-bridge-go", "capnpc-schema-bridge-jsonschema"]) {
    for (const t of targets) {
      const d = LOCK.binaries?.[name]?.[t];
      assert.ok(/^[0-9a-f]{64}$/.test(d ?? ""), `${name}/${t} needs a sha256, got ${d}`);
    }
  }
});

test("the pinned version is a concrete tag, not a floating ref", () => {
  // "latest" or a branch name would reintroduce the mutable-tag problem the
  // digests exist to close.
  assert.match(LOCK.version, /^v\d+\.\d+\.\d+$/);
});

// ── wasm32 modules (cloister-dbe9c3) ──────────────────────────────────────

/** Every `rs/target/llo-wasm/<name>.wasm` the Worker source imports. */
function workerWasmImports() {
  const out = new Set();
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".ts")) {
        for (const m of readFileSync(p, "utf8").matchAll(/rs\/target\/llo-wasm\/([\w.-]+\.wasm)/g)) out.add(m[1]);
      }
    }
  };
  walk(resolve(ROOT, "src"));
  return [...out];
}

test("every LLO wasm module the Worker imports has a pinned digest", () => {
  // The import path is what the bundler resolves; the lock is what verifies it.
  // A new import with no pin would make `cloister dev wasm` never fetch it, and the
  // build would fall back to whatever stale file happened to be on disk.
  const imported = workerWasmImports();
  assert.ok(imported.includes("leyline_sign.wasm"), `expected signet-verify.ts to import leyline_sign.wasm, saw ${imported}`);
  for (const name of imported) {
    assert.match(LOCK.wasm?.[name] ?? "", /^[0-9a-f]{64}$/, `${name} is imported but not pinned under "wasm"`);
  }
});

// ── The script ────────────────────────────────────────────────────────────
//
// A task reads the generator's path from the script's standard output, inside
// `$(…)`, so what it prints there is a path and nothing else, and a refusal
// is an exit status with its reason on standard error.

test("the script refuses a name this checkout does not pin, and prints no path", () => {
  const binary = run(["capnpc-schema-bridge-not-pinned"]);
  assert.equal(binary.status, 1);
  assert.equal(binary.stdout, "");
  assert.match(binary.stderr, /capnpc-schema-bridge-not-pinned has no pinned digest for /);

  const wasm = run(["--wasm", "leyline_unpinned.wasm"]);
  assert.equal(wasm.status, 1);
  assert.equal(wasm.stdout, "");
  assert.match(wasm.stderr, /leyline_unpinned\.wasm has no pinned digest under "wasm"/);
});

test("the script prints the path of this checkout's verified generator", (t) => {
  // Skips when cold: the first fetch is a network operation and this suite
  // must not require one.
  const cached = resolve(ROOT, "rs/target/schema-bridge", LOCK.version, "capnpc-schema-bridge-zod");
  if (!LOCK.binaries["capnpc-schema-bridge-zod"]?.[assetTarget()] || !existsSync(cached)) {
    t.skip("generator not fetched yet on this host");
    return;
  }
  // No name is the zod generator, which most tasks ask for.
  for (const args of [["capnpc-schema-bridge-zod"], []]) {
    const got = run(args);
    assert.equal(got.status, 0, got.stderr);
    assert.equal(got.stdout, `${cached}\n`);
  }
});
