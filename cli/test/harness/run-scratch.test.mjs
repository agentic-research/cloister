// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The agent's scratch directory: its TMPDIR, a directory of the run's own
// beneath the system's temporary directory, made when the agent starts and
// removed once it has ended (ADR-0042, amended 2026-12-21). It was
// `.harness-scratch` in the checkout, which every run shared and none removed,
// inside the tree that serves the run.
//
// The agent writes that tree, and what it starts can outlive it, so the
// removal follows no link it finds there: a link to a directory the operator
// keeps is removed, and the directory is not.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { launchSession, PreconditionError } from "../../lib/harness/launch.mjs";
import {
  makeScratch, removeScratch, SCRATCH_PREFIX, scratchPath,
} from "../../lib/harness/run-filesystem.mjs";
import { DEFAULT_TARGET, loadHarnessConfig } from "../../lib/harness/targets.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SHIPPED = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));

/** A directory of the test's own, removed when it ends. */
function scratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A stand-in for a process a run starts: it ends when it is told to, or when
 * it is sent a signal it ends on. It signals nothing real.
 */
function stand_in({ pid = 4242, endsOn = ["SIGTERM", "SIGKILL"] } = {}) {
  const child = Object.assign(new EventEmitter(), {
    pid: /** @type {number | undefined} */ (pid),
    exitCode: /** @type {number | null} */ (null),
    signalCode: /** @type {string | null} */ (null),
    /** @type {string[]} */
    signals: [],
    kill(signal = "SIGTERM") {
      child.signals.push(signal);
      if (endsOn.includes(signal)) child.end(null, signal);
      return true;
    },
    end(code = /** @type {number | null} */ (0), signal = /** @type {string | null} */ (null)) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.exitCode = code;
      child.signalCode = signal;
      child.emit("exit", code, signal);
    },
  });
  return child;
}

/** A tree for the agent's scratch, holding a file, a directory and a link to `victim`. */
function writtenScratch(t, victim) {
  const dir = scratchPath(scratch(t, "run-scratch-tmp-"));
  makeScratch(dir, mkdirSync);
  mkdirSync(join(dir, "nested"));
  writeFileSync(join(dir, "nested", "file"), "written by the agent");
  symlinkSync(victim, join(dir, "nested", "link"));
  return dir;
}

test("a run's scratch directory is its own: beneath the temporary directory, new each run, its user's alone", (t) => {
  const temporary = scratch(t, "run-scratch-tmp-");
  const first = scratchPath(temporary);
  const second = scratchPath(temporary);
  assert.equal(dirname(first), realpathSync.native(temporary), "beneath the temporary directory, resolved");
  assert.ok(basename(first).startsWith(SCRATCH_PREFIX), first);
  assert.notEqual(first, second, "each run names one of its own");
  makeScratch(first, mkdirSync);
  const mode = statSync(first).mode;
  assert.equal(mode & 0o077, 0, "no other user may read or write it");
  assert.equal(mode & 0o700, 0o700);
});

test("a path someone placed first is refused, not written into", (t) => {
  const victim = scratch(t, "run-scratch-victim-");
  const planted = scratchPath(scratch(t, "run-scratch-tmp-"));
  symlinkSync(victim, planted);
  assert.throws(
    () => makeScratch(planted, mkdirSync),
    (error) => error instanceof PreconditionError && error.exitCode === 2 && error.message.includes("(EEXIST)"),
  );
});

test("a temporary directory that cannot be resolved is named", () => {
  assert.throws(
    () => scratchPath("/nonexistent-temporary-directory"),
    (error) => error instanceof PreconditionError &&
      error.message.startsWith("the system's temporary directory /nonexistent-temporary-directory cannot be resolved (ENOENT)"),
  );
});

test("the scratch directory is removed once the agent has ended, and no link in it is followed", async (t) => {
  const victim = scratch(t, "run-scratch-victim-");
  writeFileSync(join(victim, "kept"), "the operator's");
  const dir = writtenScratch(t, victim);
  const agent = stand_in();
  const logged = [];
  const removing = removeScratch(dir, agent, { log: (line) => logged.push(line) });
  // It waits for the agent, so nothing still writes the tree.
  await new Promise((done) => setImmediate(done));
  assert.ok(existsSync(dir), "removed while the agent still ran");
  agent.end(0);
  await removing;
  assert.equal(existsSync(dir), false);
  assert.equal(readFileSync(join(victim, "kept"), "utf8"), "the operator's");
  assert.deepEqual(logged, []);
});

test("an agent that does not end is sent KILL, and its tree is left, and named, if it still has not", async (t) => {
  const victim = scratch(t, "run-scratch-victim-");
  const killed = stand_in({ endsOn: ["SIGKILL"] });
  const dir = writtenScratch(t, victim);
  await removeScratch(dir, killed, { log: (line) => assert.fail(line), graceMs: 10 });
  assert.deepEqual(killed.signals, ["SIGKILL"]);
  assert.equal(existsSync(dir), false);

  const stubborn = stand_in({ endsOn: [] });
  const left = writtenScratch(t, victim);
  const logged = [];
  await removeScratch(left, stubborn, { log: (line) => logged.push(line), graceMs: 10 });
  assert.deepEqual(stubborn.signals, ["SIGKILL"]);
  assert.ok(existsSync(left), "a tree something still writes is not walked");
  assert.deepEqual(logged, [`cloister — the agent has not ended, so its scratch directory is left at ${left}`]);
});

test("an agent that never started is not waited for, and a removal that fails is named", async (t) => {
  const victim = scratch(t, "run-scratch-victim-");
  const dir = writtenScratch(t, victim);
  const logged = [];
  // One that never started has no pid, and never ends.
  const never = stand_in({ endsOn: [] });
  never.pid = undefined;
  await removeScratch(dir, never, {
    log: (line) => logged.push(line),
    removeTree: () => ({ status: 1 }),
  });
  assert.deepEqual(logged, [`cloister — the run's scratch directory ${dir} was not removed: rm exited 1`]);
});

test("a directory a run did not make is never removed", async (t) => {
  const kept = scratch(t, "run-scratch-kept-");
  await assert.rejects(
    removeScratch(kept, null, { log: () => {}, removeTree: () => assert.fail("removed") }),
    /is not a run's scratch directory/,
  );
  assert.ok(existsSync(kept));
});

// ── a session makes the scratch it grants, and removes it ─────────────────

/** A confined session's plan and setup, on a machine of the test's own. */
function confinedSession(t) {
  const root = scratch(t, "run-scratch-root-");
  const repo = scratch(t, "run-scratch-repo-");
  const scratchDir = scratchPath(scratch(t, "run-scratch-tmp-"));
  const target = SHIPPED.targets.find((row) => row.name === DEFAULT_TARGET);
  const devVars = join(root, ".dev.vars");
  writeFileSync(devVars, "written by setup");
  const plan = {
    root,
    target,
    auth: { mode: "audit" },
    shimPort: "8799",
    baseUrl: "http://127.0.0.1:8799/vault/proxy/fixture",
    confinementManifest: {},
    companions: [],
    sandbox: {
      provider: "nono",
      confineBin: "/nonexistent-cloister/libexec/cloister-harness",
      workdirs: [repo],
      installDir: null,
      skillStore: null,
      scratchDir,
      configFile: join(root, "fixture-state.json"),
      stateDir: join(root, "fixture-state"),
      filesystem: { grants: [], deny: [] },
      harnessBin: "/nonexistent-harness/bin/harness",
      harnessArgs: [],
    },
  };
  const artifacts = {
    identity: {
      certDerB64Url: "cert", masterPubB64Std: "master", peerFp: "fp", epoch: 1,
      ephemeralPrivSeedB64Url: "seed", ephemeralPubB64Url: "pub",
    },
    ephemeralPaths: [devVars],
  };
  /** @type {{command: string, args: string[], options: any, child: ReturnType<typeof stand_in>}[]} */
  const started = [];
  const deps = {
    env: {},
    errLog: () => {},
    spawn: (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {any} */ options) => {
      const child = stand_in({ pid: 5000 + started.length });
      started.push({ command, args, options, child });
      return child;
    },
    startLocalRouter: () => stand_in({ pid: 4999 }),
    assertPortsFree: () => {},
    waitForHealth: async () => {},
    waitForPort: async () => {},
    killProcessGroup: () => {},
  };
  return { plan, artifacts, deps, started, devVars, scratchDir };
}

test("a confined session makes the scratch it grants, points TMPDIR at it, and removes it when the agent ends", async (t) => {
  const { plan, artifacts, deps, started, devVars, scratchDir } = confinedSession(t);
  const session = await launchSession(plan, artifacts, deps);
  assert.ok(statSync(scratchDir).isDirectory(), "made before the agent starts");
  const confined = started.find(({ command }) => command === plan.sandbox.confineBin);
  assert.ok(confined, "the agent was started");
  const policy = JSON.parse(readFileSync(confined.args[0], "utf8"));
  assert.equal(policy.env_set.TMPDIR, scratchDir);
  confined.child.end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
  assert.equal(existsSync(scratchDir), false, "removed once the agent has ended");
  assert.equal(existsSync(devVars), false);
  assert.equal(existsSync(confined.args[0]), false, "the policy is removed too");
});

test("a session that cannot start its agent ends, and removes what it made", async (t) => {
  const { plan, artifacts, deps, started, devVars, scratchDir } = confinedSession(t);
  const said = [];
  const session = await launchSession(plan, artifacts, { ...deps, errLog: (line) => said.push(line) });
  const confined = started.find(({ command }) => command === plan.sandbox.confineBin);
  // What the system says of a program it cannot start: an error, and no exit.
  confined.child.pid = undefined;
  confined.child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
  assert.deepEqual(await session.done, { code: 1, signal: null });
  assert.ok(said.includes("cloister — the confined harness could not start: spawn ENOENT"), said.join("\n"));
  assert.equal(existsSync(scratchDir), false);
  assert.equal(existsSync(devVars), false);
});

test("a start that fails part way stops what it started and removes what it wrote", async (t) => {
  const { plan, artifacts, deps, devVars, scratchDir } = confinedSession(t);
  /** @type {unknown[]} */
  const stopped = [];
  const failed = new Error("cloister did not come up");
  await assert.rejects(
    launchSession(plan, artifacts, {
      ...deps,
      killProcessGroup: (/** @type {unknown} */ child) => { stopped.push(child); },
      waitForHealth: async () => { throw failed; },
    }),
    (error) => error === failed,
  );
  assert.ok(stopped.some((child) => child && /** @type {any} */ (child).pid === 4999), "the router it started is stopped");
  assert.equal(existsSync(devVars), false, "what setup wrote is removed");
  assert.equal(existsSync(scratchDir), false, "no scratch is made for an agent that never starts");
});

test("a scratch path someone placed first refuses the session, which stops what it started", async (t) => {
  const { plan, artifacts, deps, started, devVars, scratchDir } = confinedSession(t);
  const victim = scratch(t, "run-scratch-victim-");
  symlinkSync(victim, scratchDir);
  await assert.rejects(launchSession(plan, artifacts, deps), (error) => error instanceof PreconditionError);
  assert.equal(started.some(({ command }) => command === plan.sandbox.confineBin), false, "no agent started");
  assert.equal(existsSync(devVars), false);
  assert.ok(existsSync(victim), "the directory the link names is not removed");
});
