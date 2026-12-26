// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0071 (amended 2026-12-22) with REAL processes and REAL signals:
// `cloister runtime run` on the compatibility runtime holds its run until the
// host runtime ends, relays every request to stop, and holds the pipe that
// stops the run when cloister is gone. cloister runs as `bin/cloister.mjs`,
// and starts cli/test/fixtures/fake-host-runtime.mjs as its host runtime
// (CLOISTER_HOST_RUNTIME_BIN), which stops as the real one does.
//
// Run with: node --test cli/test/runtime/runtime-run-process.test.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { STOP_SIGNALS, signalStatus } from "../../lib/stop-signals.mjs";
import { nodeProgram } from "../fixtures/stand-ins.mjs";

const HERE = import.meta.dirname;
const CLOISTER = join(HERE, "../../../bin/cloister.mjs");
const FAKE = join(HERE, "../fixtures/fake-host-runtime.mjs");

/** @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Resolves once `read()` matches `pattern`; fails, saying what was seen, after ten seconds. */
async function waitFor(/** @type {() => string} */ read, /** @type {RegExp} */ pattern, /** @type {() => string} */ said) {
  const deadline = Date.now() + 10_000;
  while (!pattern.test(read())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${pattern}\n${said()}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Start `cloister runtime run` on a plan of its own, with `env` for the fake
 * and `args` before the plan. It leads a process group of its own, as a
 * terminal's job does.
 *
 * @param {{env?: Record<string, string>, args?: string[], stdin?: "ignore" | "pipe", hostRuntime?: string}} [options]
 */
function startRun({ env = {}, args = [], stdin = "ignore", hostRuntime } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-runtime-run-proc-"));
  const plan = join(dir, "plan.json");
  writeFileSync(plan, JSON.stringify({ bundle: "app" }));
  const log = join(dir, "fake.log");
  writeFileSync(log, "");
  /** @type {Record<string, string | undefined>} */
  const childEnv = {
    ...process.env,
    CLOISTER_HOST_RUNTIME_BIN: hostRuntime ?? nodeProgram(join(dir, "host-runtime"), FAKE),
    FAKE_LOG: log,
    ...env,
  };
  // LLO's socket, named, makes LLO the provider.
  delete childEnv.CLOISTER_LLO_CONTROL_SOCKET;
  const child = spawn(process.execPath, [CLOISTER, "runtime", "run", ...args, plan], {
    env: childEnv,
    stdio: [stdin, "pipe", "pipe"],
    detached: true,
  });
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (d) => { out.stdout += d; });
  child.stderr.on("data", (d) => { out.stderr += d; });
  const exit = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  const fakeLog = () => readFileSync(log, "utf8");
  const said = () => `--- cloister said:\n${out.stdout}${out.stderr}--- the host runtime did:\n${fakeLog()}`;
  /** What the host runtime did, in order: `[pid, what]`. */
  const events = () => fakeLog().split("\n").filter(Boolean).map((line) => {
    const [, pid, what] = line.split(" ");
    return /** @type {[number, string]} */ ([Number(pid), what]);
  });
  /** @returns {Promise<{code: number | null, signal: string | null}>} */
  const exited = async () => {
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`cloister did not end\n${said()}`)), 15_000);
    });
    try {
      return /** @type {{code: number | null, signal: string | null}} */ (await Promise.race([exit, late]));
    } finally {
      clearTimeout(timer);
    }
  };
  // Whether the host runtime has ended: it says so as it exits, and one
  // cloister killed is gone once cloister has reaped it. One whose cloister
  // was killed is reaped by whatever adopts it, so it is read by what it said.
  const hostGone = () => {
    const seen = events();
    return seen.length === 0 || seen.some(([, what]) => what === "exit" || what === "eof") || !alive(seen[0][0]);
  };
  return {
    child, out, said, events, exited,
    /** The host runtime's pid, once it has started. */
    hostPid: () => events()[0]?.[0],
    /** Resolves once the host runtime has done what `pattern` matches. */
    did: (/** @type {RegExp} */ pattern) => waitFor(fakeLog, pattern, said),
    saidMatches: (/** @type {RegExp} */ pattern) => waitFor(() => out.stderr, pattern, said),
    cleanup: async () => {
      // Node signals a child it has reaped no longer. cloister gone, the host
      // runtime's standard input closes, which ends it.
      child.kill("SIGKILL");
      const deadline = Date.now() + 5_000;
      while (!hostGone() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// cloister ends by the signal that stopped it, but for SIGQUIT, which would
// write a core: it exits with SIGQUIT's status (`endWith`).
const ending = (signal) => (signal === "SIGQUIT" ? { code: signalStatus(signal), ended: null } : { code: null, ended: signal });

for (const signal of STOP_SIGNALS) {
  test(`${signal} sent to cloister alone reaches the host runtime, and cloister ends ${signal === "SIGQUIT" ? "with 131" : "by it"} once it has stopped`, async () => {
    const run = startRun({ env: { FAKE_STOP_MS: "200" } });
    try {
      await run.did(/ bound$/m);
      run.child.kill(signal);
      const { code, signal: ended } = await run.exited();
      assert.deepEqual({ code, ended }, ending(signal), run.said());
      // The host runtime heard the signal and ended before cloister did.
      assert.deepEqual(run.events().map(([, what]) => what), ["start", "bound", signal, "exit"], run.said());
      assert.match(run.out.stderr, new RegExp(`cloister runtime run: ${signal}: stopping the run`));
      assert.equal(alive(/** @type {number} */ (run.hostPid())), false);
    } finally {
      await run.cleanup();
    }
  });
}

test("a second request says the run is still stopping, and a third kills a host runtime that will not stop, saying what it can leave", async () => {
  const run = startRun({ env: { FAKE_APP: "ignore-stops" } });
  try {
    await run.did(/ bound$/m);
    const pid = /** @type {number} */ (run.hostPid());
    run.child.kill("SIGINT");
    await run.saidMatches(/SIGINT: stopping the run/);
    // The host runtime writes down what it hears in its own time, and the
    // third request kills it, so that waits until it has.
    await run.did(/ SIGINT$/m);
    run.child.kill("SIGINT");
    await run.saidMatches(new RegExp(`SIGINT: still stopping the run \\(host runtime pid ${pid}\\); one more signal kills the host runtime`));
    run.child.kill("SIGINT");
    const { code } = await run.exited();
    assert.equal(code, 1, run.said());
    assert.match(run.out.stderr, new RegExp(`SIGINT: killed the host runtime \\(pid ${pid}\\)\\. .*LLO 0\\.31 or later exits with its host runtime.*runtime install`, "s"));
    // cloister reaped it before it ended.
    assert.equal(alive(pid), false);
    // The first request reached it; the later ones were cloister's.
    assert.deepEqual(run.events().map(([, what]) => what), ["start", "bound", "SIGINT"], run.said());
  } finally {
    await run.cleanup();
  }
});

test("cloister killed outright stops the run all the same: the host runtime's standard input closes", async () => {
  const run = startRun();
  try {
    await run.did(/ bound$/m);
    run.child.kill("SIGKILL");
    const { signal } = await run.exited();
    assert.equal(signal, "SIGKILL");
    await run.did(/ eof$/m);
    assert.deepEqual(run.events().map(([, what]) => what), ["start", "bound", "eof"], run.said());
  } finally {
    await run.cleanup();
  }
});

test("--stop-on-stdin-eof: cloister's standard input closing stops the run, as SIGTERM does", async () => {
  const run = startRun({ args: ["--stop-on-stdin-eof"], stdin: "pipe" });
  try {
    await run.did(/ bound$/m);
    run.child.stdin?.end();
    const { code } = await run.exited();
    assert.equal(code, 143, run.said());
    assert.match(run.out.stderr, /cloister runtime run: standard input closed: stopping the run/);
    assert.deepEqual(run.events().map(([, what]) => what), ["start", "bound", "SIGTERM", "exit"], run.said());
  } finally {
    await run.cleanup();
  }
});

test("without --stop-on-stdin-eof, cloister's standard input closing changes nothing", async () => {
  const run = startRun({ env: { FAKE_APP: "exit-0", FAKE_DIE_MS: "300" }, stdin: "pipe" });
  try {
    await run.did(/ bound$/m);
    run.child.stdin?.end();
    const { code } = await run.exited();
    assert.equal(code, 0, run.said());
    assert.deepEqual(run.events().map(([, what]) => what), ["start", "bound", "exit"], run.said());
  } finally {
    await run.cleanup();
  }
});

for (const status of [0, 1, 2, 124]) {
  test(`a run that ends by itself with ${status} ends cloister with ${status}`, async () => {
    const run = startRun({ env: { FAKE_APP: `exit-${status}` } });
    try {
      const { code } = await run.exited();
      assert.equal(code, status, run.said());
      assert.doesNotMatch(run.out.stderr, /stopping/);
    } finally {
      await run.cleanup();
    }
  });
}

test("a host runtime ended by a signal nobody asked cloister for ends cloister with 128 plus its number, saying so", async () => {
  const run = startRun();
  try {
    await run.did(/ bound$/m);
    process.kill(/** @type {number} */ (run.hostPid()), "SIGKILL");
    const { code } = await run.exited();
    assert.equal(code, 137, run.said());
    assert.match(run.out.stderr, /cloister: the host runtime was ended by SIGKILL/);
  } finally {
    await run.cleanup();
  }
});

test("a host runtime that cannot be run ends cloister with 2, naming the install", async () => {
  const run = startRun({ hostRuntime: join(HERE, "no-such-host-runtime") });
  try {
    const { code } = await run.exited();
    assert.equal(code, 2, run.said());
    assert.match(run.out.stderr, /CLOISTER_HOST_RUNTIME_BIN is not executable: .*no-such-host-runtime/);
    assert.match(run.out.stderr, /Run: cloister runtime install/);
  } finally {
    await run.cleanup();
  }
});
