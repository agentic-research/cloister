// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister runtime <command>` is parsed from its declaration in
// cli/surface.mjs before any provider is asked anything (ADR-0077 Part 3), so
// a command line is refused the same way whichever provider would run it.

import assert from "node:assert/strict";
import { test } from "node:test";

import { main as runtimeMain } from "../../commands/runtime.mjs";
import { COMMANDS } from "../../surface.mjs";
import { DEFAULT_CHANNEL_DIR } from "../../lib/cluster/connections.mjs";
import { DEFAULT_SYMLINKS } from "../../lib/runtime/rootfs-lock.mjs";

const LLO = { CLOISTER_LLO_CONTROL_SOCKET: "/run/llo.sock" };

/**
 * `cloister runtime <argv>`, its output captured. A provider the test does
 * not give is recorded in `reached` and refused, so a test sees whether a
 * command line got that far.
 */
async function runtime(argv, deps = {}) {
  const out = [];
  const err = [];
  const reached = [];
  const provider = (name) => () => {
    reached.push(name);
    throw new Error(`${name} was reached`);
  };
  const code = await runtimeMain(argv, {
    env: {},
    runHostRuntime: provider("the compatibility runtime"),
    runHostRuntimePlan: provider("the compatibility runtime"),
    runCompatibilityJson: provider("the compatibility runtime"),
    holdLloRun: provider("LLO"),
    runLloEnvelope: provider("LLO"),
    lloInspect: provider("LLO"),
    lloCollect: provider("LLO"),
    lloCancel: provider("LLO"),
    lloCleanup: provider("LLO"),
    lloProvision: provider("LLO"),
    lloCapabilities: provider("LLO"),
    lloStatus: provider("LLO"),
    ...deps,
    log: (m) => out.push(m),
    errLog: (m) => err.push(m),
  });
  return { code, out: out.join("\n"), err: err.join("\n"), reached };
}

test("a default the declaration states is the one the code applies when called without it", () => {
  const flag = (command, name) => COMMANDS.find((c) => c.name === command).flags.find((f) => f.flag === name);
  assert.equal(flag("runtime plan", "--channel-dir").default, DEFAULT_CHANNEL_DIR);
  assert.equal(flag("runtime import", "--symlinks").default, DEFAULT_SYMLINKS);
});

test("a command line is refused before any provider is asked, whichever provider is set", async () => {
  const refused = [
    ["inspect"],
    ["collect", "run-1", "extra"],
    ["cancel", "run-1"],
    ["cleanup", "--idempotency-key", "k"],
    ["doctor", "--wat"],
    ["storage", "status", "extra"],
    ["storage", "init"],
    ["plan", "mache"],
    ["import"],
    ["run"],
    ["install", "now"],
  ];
  for (const env of [{}, LLO]) {
    for (const argv of refused) {
      const r = await runtime(argv, { env });
      assert.equal(r.code, 2, `runtime ${argv.join(" ")}: ${r.err}`);
      assert.deepEqual(r.reached, [], `runtime ${argv.join(" ")}`);
    }
  }
});

test("bare `runtime` and `runtime storage` print their group's help to stderr and exit 2; an unknown command is named", async () => {
  const bare = await runtime([]);
  assert.equal(bare.code, 2);
  assert.equal(bare.out, "");
  assert.match(bare.err, /^Usage: cloister runtime <command>/);
  assert.match(bare.err, /cloister runtime plan \.\.\./);
  const storage = await runtime(["storage"]);
  assert.equal(storage.code, 2);
  assert.match(storage.err, /^Usage: cloister runtime storage <command>/);
  assert.doesNotMatch(storage.err, /cloister runtime plan/);
  const unknown = await runtime(["wat"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /^cloister runtime: unknown runtime command "wat"$/);
  const gc = await runtime(["storage", "gc"]);
  assert.equal(gc.code, 2);
  assert.match(gc.err, /^cloister runtime: unknown runtime storage command "gc"$/);
});

test("runtime run hands its plan and --stop-on-stdin-eof to the provider that is set, and ends with the run's status", async () => {
  const calls = [];
  const runHostRuntimePlan = async (plan, io) => {
    calls.push(["the compatibility runtime", plan, io.stopOnStdinEof]);
    return 143;
  };
  const holdLloRun = async (socket, envelope, io) => {
    calls.push(["LLO", socket, envelope, io.stopOnStdinEof]);
    return 130;
  };
  for (const [env, status] of [[{}, 143], [LLO, 130]]) {
    assert.equal((await runtime(["run", "/tmp/p.json"], { env, runHostRuntimePlan, holdLloRun })).code, status);
    // Before or after the plan, the switch is the run's.
    assert.equal((await runtime(["run", "/tmp/p.json", "--stop-on-stdin-eof"], { env, runHostRuntimePlan, holdLloRun })).code, status);
  }
  assert.deepEqual(calls, [
    ["the compatibility runtime", "/tmp/p.json", false],
    ["the compatibility runtime", "/tmp/p.json", true],
    ["LLO", "/run/llo.sock", "/tmp/p.json", false],
    ["LLO", "/run/llo.sock", "/tmp/p.json", true],
  ]);
  // A plan is one path: a second word is refused, where LLO's run used to
  // read the first and drop the rest.
  for (const env of [{}, LLO]) {
    const extra = await runtime(["run", "/tmp/e.json", "/tmp/f.json"], { env });
    assert.equal(extra.code, 2);
    assert.match(extra.err, /unexpected argument "\/tmp\/f\.json" for `cloister runtime run`/);
    assert.deepEqual(extra.reached, []);
  }
});

test("a run id is the command's argument, never the word a flag takes", async () => {
  const calls = [];
  const lloCancel = async (...args) => {
    calls.push(args.slice(0, 3));
    return { cancelled: true };
  };
  // This used to cancel a run named "--idempotency-key".
  const r = await runtime(["cancel", "--idempotency-key", "k", "run-1"], { env: LLO, lloCancel });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(calls, [["/run/llo.sock", "run-1", "k"]]);
  const missing = await runtime(["cancel", "run-1"], { env: LLO });
  assert.match(missing.err, /--idempotency-key is required/);
  // inspect and collect take no key: one given is refused, not ignored.
  const ignored = await runtime(["collect", "run-1", "--idempotency-key", "k"], { env: LLO });
  assert.equal(ignored.code, 2);
  assert.match(ignored.err, /unknown option "--idempotency-key" for `cloister runtime collect`/);
});

test("runtime inspect reads <after-sequence> as decimal digits, and nothing else", async () => {
  const seen = [];
  const lloInspect = async (_socket, runId, cursor) => {
    seen.push([runId, cursor]);
    return { runId, state: "running", events: [] };
  };
  assert.equal((await runtime(["inspect", "run-1"], { env: LLO, lloInspect })).code, 0);
  assert.equal((await runtime(["inspect", "run-1", "12"], { env: LLO, lloInspect })).code, 0);
  assert.deepEqual(seen, [["run-1", 0], ["run-1", 12]]);
  // Number() read each of these as a cursor: 0x10 as 16, 1e3 as 1000, " 5"
  // as 5, "" as 0.
  for (const word of ["0x10", "1e3", " 5", "", "1.5", "99999999999999999999"]) {
    const r = await runtime(["inspect", "run-1", word], { env: LLO });
    assert.equal(r.code, 2, JSON.stringify(word));
    assert.match(r.err, /<after-sequence> must be a non-negative integer/);
    assert.deepEqual(r.reached, []);
  }
  // A leading "-" is read as a flag, and no flag is declared.
  assert.equal((await runtime(["inspect", "run-1", "-1"], { env: LLO })).code, 2);
});

test("runtime storage init provisions a backend LLO names, microVm by default", async () => {
  const wrong = await runtime(["storage", "init", "--idempotency-key", "k", "--backend", "wat"], { env: LLO });
  assert.equal(wrong.code, 2);
  assert.match(wrong.err, /--backend must be one of native, microVm, not "wat"/);
  assert.deepEqual(wrong.reached, []);
  const calls = [];
  const lloProvision = async (...args) => {
    calls.push(args.slice(0, 3));
    return { provisioned: true, backendId: "libkrun/1", casRoot: "/c" };
  };
  assert.equal((await runtime(["storage", "init", "--idempotency-key", "k"], { env: LLO, lloProvision })).code, 0);
  assert.equal((await runtime(["storage", "init", "--idempotency-key", "k", "--backend", "native"], { env: LLO, lloProvision })).code, 0);
  assert.deepEqual(calls, [["/run/llo.sock", "microVm", "k"], ["/run/llo.sock", "native", "k"]]);
});
