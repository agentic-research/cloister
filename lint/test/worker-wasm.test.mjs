// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A task that bundles the Worker provides the wasm modules it imports.
//
// The Worker imports wasm modules that no checkout tracks.
// src/wire/signet-verify.ts imports LLO's leyline_sign.wasm, which llo:wasm
// fetches. src/wire/cas-hash.ts imports cloister_cas.wasm, which rs:cas:wasm
// builds. wrangler, vitest's Workers pool and the image build bundle them, and
// each stops at the first import that is not there. The smoke-e2e job found
// cloister_cas.wasm only while it shared a cargo cache with the jobs that built
// it. It failed once each job kept its own cache.
//
// `worker:wasm` provides every module. The CLI lists the same modules
// (WORKER_WASM, cli/lib/dev/worker-artifacts.mjs), and its test holds that
// list to src/'s imports. This test holds worker:wasm to that list, and each
// task that bundles the Worker to the modules.

import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { WORKER_WASM } from "../../cli/lib/dev/worker-artifacts.mjs";
import { taskGraph, tasksRun } from "../lib/taskfiles.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const MODULES = WORKER_WASM.map((m) => m.path).sort();

// Tasks that bundle the Worker inside a script or the image build, so no
// command of theirs names wrangler or vitest. `dev` and `harness:dev` are not
// here: they run the CLI, which provides the modules itself
// (ensureWorkerArtifacts).
const BUNDLES_INSIDE = ["apk", "bench:cold-start", "build:local", "smoke"];

/** Whether a command runs wrangler or vitest, as a word of its own. */
const runsBundler = (cmd) => cmd.split(/\s+/).some((word) => word === "wrangler" || word === "vitest");

/** Each task that bundles the Worker: those whose commands run a bundler, and BUNDLES_INSIDE. */
function bundlers(graph) {
  const found = [...graph].filter(([, task]) => task.cmds.some(runsBundler)).map(([name]) => name);
  return [...new Set([...found, ...BUNDLES_INSIDE])].sort();
}

test("worker:wasm provides each module the Worker imports, and nothing else", () => {
  const graph = taskGraph(ROOT);
  const provider = graph.get("worker:wasm");
  assert.ok(provider, "no task is named worker:wasm");
  const provided = [...new Set(provider.deps.flatMap((name) => graph.get(name)?.generates ?? []))].sort();
  assert.deepEqual(provided, MODULES);
});

test("each task that bundles the Worker runs a task that provides each module", () => {
  const graph = taskGraph(ROOT);
  const problems = [];
  for (const name of bundlers(graph)) {
    if (!graph.has(name)) {
      problems.push(`${name} is no task: remove it from BUNDLES_INSIDE`);
      continue;
    }
    const provided = new Set([...tasksRun(graph, name)].flatMap((n) => graph.get(n)?.generates ?? []));
    for (const path of MODULES.filter((p) => !provided.has(p))) {
      problems.push(`${name} bundles the Worker and runs nothing that provides ${path}: add worker:wasm to its deps`);
    }
  }
  assert.deepEqual(problems, []);
});

test("a task that bundles the Worker and lists its sources lists each module", () => {
  // Task skips a task whose sources are unchanged, so a module rebuilt
  // since its last run must be among them, or it bundles the old one.
  const graph = taskGraph(ROOT);
  const problems = [];
  for (const name of bundlers(graph)) {
    const task = graph.get(name);
    if (!task || task.sources.length === 0) continue;
    for (const path of MODULES.filter((p) => !task.sources.includes(p))) {
      problems.push(`${name} lists its sources but not ${path}, which it bundles`);
    }
  }
  assert.deepEqual(problems, []);
});

test("the checks read real tasks", () => {
  const graph = taskGraph(ROOT);
  const found = bundlers(graph);
  for (const name of ["build", "test", "test:watch", "bench:all", "smoke"]) {
    assert.ok(found.includes(name), `${name} is not read as a task that bundles the Worker`);
  }
  assert.ok(!found.includes("worker:wasm"));
  assert.ok(MODULES.length >= 2, `expected the Worker to import its wasm modules, saw ${MODULES}`);
  // A namespaced include's task, its reference to a task of its own file, and
  // a path under its directory.
  const casWasm = graph.get("rs:cas:wasm");
  assert.deepEqual(casWasm?.generates, ["rs/target/wasm32-unknown-unknown/release/cloister_cas.wasm"]);
  assert.ok(graph.get("rs:test")?.calls.includes("rs:cas:wasm"));
  assert.equal(runsBundler("pnpm exec wrangler build"), true);
  assert.equal(runsBundler("node lint/x.mjs wrangler.toml"), false);
});
