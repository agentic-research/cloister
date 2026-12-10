// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A task that bundles the Worker provides the wasm modules it imports.
//
// The Worker imports wasm modules that no checkout tracks.
// src/wire/signet-verify.ts imports LLO's leyline_sign.wasm, fetched and
// checked against the digest schema-bridge.lock.json pins. src/wire/cas-hash.ts
// imports cloister_cas.wasm, which cargo builds. wrangler, vitest's Workers pool
// and the image build bundle them, and each stops at the first import that is
// not there. The smoke-e2e job found cloister_cas.wasm only while it shared a
// cargo cache with the jobs that built it. It failed once each job kept its
// own cache.
//
// One function provides them, ensureWorkerArtifacts
// (cli/lib/dev/worker-artifacts.mjs), and its test holds the modules it
// provides to src/'s imports. `cloister dev serve` runs it before it starts the
// Worker, and `cloister dev wasm` runs only it. The Taskfile provided them a
// second time, from tasks of its own, which this test held to the CLI's list
// by the files they said they made. `worker:wasm` runs `cloister dev wasm`
// now, and this test holds each task that bundles the Worker to running it,
// and every other task to making none of the modules.

import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { WORKER_WASM } from "../../cli/lib/dev/worker-artifacts.mjs";
import { commandFor } from "../../cli/surface.mjs";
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

test("worker:wasm runs `cloister dev wasm`, and nothing else", () => {
  const provider = taskGraph(ROOT).get("worker:wasm");
  assert.ok(provider, "no task is named worker:wasm");
  assert.deepEqual(
    { deps: provider.deps, calls: provider.calls, cmds: provider.cmds },
    { deps: [], calls: [], cmds: ["node bin/cloister.mjs dev wasm --dir ."] },
  );
  // cli/test/dev/cli-dev.test.mjs holds `dev wasm` to ensureWorkerArtifacts.
  assert.equal(commandFor(["dev", "wasm"])?.worksIn, "checkout");
});

test("no task says it makes a module the Worker imports", () => {
  // ensureWorkerArtifacts provides them. A task that makes one too provides it
  // a second time, as llo:wasm and rs:cas:wasm did, and a test of it holds
  // only what it said it made.
  const makers = [...taskGraph(ROOT)]
    .filter(([, task]) => task.generates.some((path) => MODULES.includes(path)))
    .map(([name]) => name);
  assert.deepEqual(makers, []);
});

test("each task that bundles the Worker runs worker:wasm", () => {
  const graph = taskGraph(ROOT);
  const problems = [];
  for (const name of bundlers(graph)) {
    if (!graph.has(name)) {
      problems.push(`${name} is no task: remove it from BUNDLES_INSIDE`);
      continue;
    }
    if (!tasksRun(graph, name).has("worker:wasm")) {
      problems.push(`${name} bundles the Worker and does not run worker:wasm: add it to its deps`);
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
  const hostRuntime = graph.get("rs:host-runtime:build");
  assert.deepEqual(hostRuntime?.generates, ["rs/target/release/cloister-host-runtime"]);
  assert.ok(graph.get("rs:test")?.calls.includes("rs:sign:host"));
  assert.equal(runsBundler("pnpm exec wrangler build"), true);
  assert.equal(runsBundler("node lint/x.mjs wrangler.toml"), false);
});
