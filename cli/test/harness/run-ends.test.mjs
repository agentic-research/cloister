// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How a run ends (cli/lib/harness/launch.mjs). A run owns what it starts until
// all of it has ended, and removes what it wrote, however it ends: the
// harness ends, the router or the shim ends first, a child cannot start, or
// the run is asked to stop. Its status is the harness's, or a signal's as a
// shell gives one, so a script can tell a run that finished from one stopped.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { listenForStop, StopRequested } from "../../lib/child-processes.mjs";
import { STOP_SIGNALS } from "../../lib/stop-signals.mjs";
import {
  HARNESS_SHIM, launch, launchSession, mintIdentity, PreconditionError, readIdentity,
} from "../../lib/harness/launch.mjs";
import { loadHarnessConfig } from "../../lib/harness/targets.mjs";
import { confinedSession, testDirectory } from "../fixtures/run-session.mjs";
import { sendNoSignals, standIn } from "../fixtures/stand-ins.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SHIPPED = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));

/** An identity as the minter writes one. */
const IDENTITY = Object.freeze({
  certDerB64Url: "cert", masterPubB64Std: "master", peerFp: "fp", epoch: 1,
  ephemeralPrivSeedB64Url: "seed", ephemeralPubB64Url: "pub",
});

/** Resolves once every callback already queued has run: what was going to happen now has. */
const settled = () => new Promise((done) => setImmediate(done));

/** Whether `promise` has settled by now. */
async function hasSettled(promise) {
  let yes = false;
  void promise.then(() => { yes = true; }, () => { yes = true; });
  await settled();
  return yes;
}

/** A wait that ends only when the run ends it, as a start's waits do. */
const waitsForTheEnd = (/** @type {string} */ _url, /** @type {number} */ _ms, /** @type {AbortSignal} */ signal) =>
  new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

/** The confined harness a session started. */
const harnessOf = (/** @type {any} */ plan, /** @type {any[]} */ started) =>
  started.find(({ command }) => command === plan.sandbox.confineBin)?.child;

/** The harness shim a session started. */
const shimOf = (/** @type {any[]} */ started) =>
  started.find(({ command }) => command === process.execPath)?.child;

// ── the session ──────────────────────────────────────────────────────────

test("the run's status is the harness's, and everything else it started is stopped", async (t) => {
  const { plan, artifacts, deps, started, router, runDir, scratchDir } = confinedSession(t);
  const session = await launchSession(plan, artifacts, deps);
  harnessOf(plan, started).end(3);
  assert.deepEqual(await session.done, { code: 3, signal: null });
  assert.deepEqual(router.signals, ["SIGTERM"]);
  assert.deepEqual(shimOf(started).signals, ["SIGTERM"]);
  assert.equal(existsSync(runDir), false);
  assert.equal(existsSync(scratchDir), false);
});

test("the shim is started at the plan's port, as the text String writes of it, and the run waits on that port", async (t) => {
  const { plan, artifacts, deps, started } = confinedSession(t);
  plan.shimPort = 9123;
  /** @type {string[]} */
  const waited = [];
  const session = await launchSession(plan, artifacts, {
    ...deps,
    waitForPort: async (/** @type {string} */ url) => { waited.push(url); },
  });
  const shim = started.find(({ command }) => command === process.execPath);
  assert.deepEqual(shim?.args, [HARNESS_SHIM]);
  assert.equal(shim?.options.env.HARNESS_SHIM_PORT, "9123");
  assert.deepEqual(waited, ["http://127.0.0.1:9123/"]);
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
});

test("a harness a signal ended gives the run that signal's status, as a shell gives a command's", async (t) => {
  const { plan, artifacts, deps, started } = confinedSession(t);
  const session = await launchSession(plan, artifacts, deps);
  harnessOf(plan, started).end(null, "SIGINT");
  assert.deepEqual(await session.done, { code: 130, signal: "SIGINT" });
});

for (const which of ["the router (wrangler dev)", "the harness shim"]) {
  test(`${which} ending first ends the run with 1, says so, and stops the harness`, async (t) => {
    const { plan, artifacts, deps, started, router, runDir, scratchDir } = confinedSession(t);
    const said = [];
    const session = await launchSession(plan, artifacts, { ...deps, errLog: (line) => said.push(line) });
    (which === "the harness shim" ? shimOf(started) : router).end(1);
    assert.deepEqual(await session.done, { code: 1, signal: null });
    assert.ok(said.includes(`cloister — ${which} exited 1, so the run cannot go on; stopping it`), said.join("\n"));
    assert.deepEqual(harnessOf(plan, started).signals, ["SIGTERM"]);
    assert.equal(existsSync(runDir), false);
    assert.equal(existsSync(scratchDir), false);
  });
}

test("a companion Worker that ends costs the routes its binding serves, not the run", async (t) => {
  const companionDir = testDirectory(t, "run-ends-companion-");
  const { plan, artifacts, deps, started } = confinedSession(t, {
    companions: [{ binding: "FIXTURE", service: "fixture-worker", envVar: "FIXTURE_DIR", port: 8790, dir: companionDir }],
  });
  const said = [];
  const session = await launchSession(plan, artifacts, { ...deps, errLog: (line) => said.push(line) });
  const companion = started.find(({ command }) => command === "pnpm").child;
  companion.end(1);
  assert.equal(await hasSettled(session.done), false, "the run goes on");
  assert.ok(
    said.includes("cloister — companion Worker fixture-worker exited 1; the routes its binding serves are [not connected]"),
    said.join("\n"),
  );
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
});

test("a stop ends the run with the stop's status, once what it started is stopped and what it wrote is removed", async (t) => {
  const { plan, artifacts, deps, started, router, runDir, scratchDir } = confinedSession(t);
  const stop = new AbortController();
  const session = await launchSession(plan, artifacts, { ...deps, stop: stop.signal });
  const policy = harnessOf(plan, started) && started.find(({ command }) => command === plan.sandbox.confineBin).args[0];
  stop.abort(new StopRequested("SIGTERM"));
  assert.deepEqual(await session.done, { code: 143, signal: "SIGTERM" });
  assert.deepEqual(harnessOf(plan, started).signals, ["SIGTERM"]);
  assert.deepEqual(router.signals, ["SIGTERM"]);
  for (const path of [runDir, policy, scratchDir]) assert.equal(existsSync(path), false, path);
});

test("a stop during the start ends the start, which throws the stop, with what it started stopped", async (t) => {
  const { plan, artifacts, deps, started, router, runDir } = confinedSession(t);
  const stop = new AbortController();
  const starting = launchSession(plan, artifacts, { ...deps, stop: stop.signal, waitForHealth: waitsForTheEnd });
  const asked = new StopRequested("SIGINT");
  stop.abort(asked);
  await assert.rejects(starting, (error) => error === asked);
  assert.deepEqual(router.signals, ["SIGTERM"]);
  assert.equal(harnessOf(plan, started), undefined, "no harness is started");
  assert.equal(existsSync(runDir), false);
});

test("a child that cannot start ends the start, which says why", async (t) => {
  const { plan, artifacts, deps, router, runDir } = confinedSession(t);
  const starting = launchSession(plan, artifacts, { ...deps, waitForHealth: waitsForTheEnd });
  // What the system says of a program it cannot start: an error, and no exit.
  router.pid = undefined;
  router.emit("error", Object.assign(new Error("spawn pnpm ENOENT"), { code: "ENOENT" }));
  await assert.rejects(starting, /^Error: the router \(wrangler dev\) could not start: spawn pnpm ENOENT$/);
  assert.equal(existsSync(runDir), false);
});

test("a signal a started child could not be sent is reported, however often, and the run goes on", async (t) => {
  const { plan, artifacts, deps, started } = confinedSession(t);
  const said = [];
  const session = await launchSession(plan, artifacts, { ...deps, errLog: (line) => said.push(line) });
  const shim = started.find(({ command }) => command === process.execPath).child;
  // What the system says of a signal it could not send a process it started.
  for (let i = 0; i < 2; i += 1) shim.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
  assert.equal(await hasSettled(session.done), false, "the run goes on");
  assert.equal(said.filter((line) => line === "cloister — the harness shim: kill EPERM").length, 2, said.join("\n"));
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
});

test("a port taken when the session starts is refused, with what the run wrote removed and nothing started", async (t) => {
  const { plan, artifacts, deps, started, router, runDir } = confinedSession(t);
  const taken = new PreconditionError("port 8787 is in use");
  await assert.rejects(
    launchSession(plan, artifacts, { ...deps, assertPortsFree: () => { throw taken; } }),
    (error) => error === taken,
  );
  assert.deepEqual(started, []);
  assert.deepEqual(router.signals, []);
  assert.equal(existsSync(runDir), false);
});

test("a run ends once: every caller of shutdown awaits the one teardown", async (t) => {
  const { plan, artifacts, deps, started } = confinedSession(t);
  let stops = 0;
  const session = await launchSession(plan, artifacts, {
    ...deps,
    stopGroup: async (child) => { stops += 1; child.kill("SIGTERM"); return "ended"; },
  });
  const first = session.shutdown();
  assert.equal(session.shutdown({ code: 7, signal: null }), first);
  await first;
  assert.deepEqual(await session.done, { code: 0, signal: null });
  assert.equal(stops, 2, "the router and the shim, each asked once");
  assert.deepEqual(harnessOf(plan, started).signals, ["SIGTERM"]);
});

test("what the run wrote is removed while its processes end, not after", async (t) => {
  const { plan, artifacts, deps, started, runDir, scratchDir } = confinedSession(t);
  /** @type {(how: string) => void} */
  let release = () => {};
  const held = new Promise((done) => { release = done; });
  const session = await launchSession(plan, artifacts, { ...deps, stopGroup: () => held });
  const policy = started.find(({ command }) => command === plan.sandbox.confineBin).args[0];
  void session.shutdown();
  await settled();
  assert.equal(existsSync(runDir), false);
  assert.equal(existsSync(policy), false);
  assert.equal(existsSync(scratchDir), false, "the agent has ended, so its scratch goes");
  assert.equal(await hasSettled(session.done), false, "the router and the shim have not ended yet");
  release("ended");
  assert.deepEqual(await session.done, { code: 0, signal: null });
});

test("a step of the teardown that fails is reported, and the run still ends, with what it wrote removed", async (t) => {
  const { plan, artifacts, deps, started, runDir } = confinedSession(t);
  const said = [];
  const session = await launchSession(plan, artifacts, {
    ...deps,
    errLog: (line) => said.push(line),
    stopGroup: () => { throw new Error("no such group"); },
  });
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 1, signal: null });
  assert.ok(said.includes("cloister — stopping the run failed: no such group"), said.join("\n"));
  assert.equal(existsSync(runDir), false);
});

// ── the run, from the plan ───────────────────────────────────────────────

/**
 * A run on a machine of the test's own, confined, whose processes are
 * stand-ins, and which hears a stop from `signals` rather than the test's
 * process.
 */
function machine(t) {
  const root = testDirectory(t, "run-ends-root-");
  const home = testDirectory(t, "run-ends-home-");
  const repo = testDirectory(t, "run-ends-repo-");
  const signals = new EventEmitter();
  /** @type {{command: string, args: string[], child: ReturnType<typeof standIn>}[]} */
  const started = [];
  const router = standIn({ pid: 4999 });
  const said = [];
  const deps = {
    env: {},
    homedir: () => home,
    tmpdir: () => testDirectory(t, "run-ends-tmp-"),
    systemGrants: () => ({ readDirectories: [], readWriteDirectories: [], readFiles: [] }),
    loadHarnessConfig: async () => ({ ...SHIPPED, skills: [] }),
    companionWorkers: () => [],
    exists: () => true,
    resolveNativeHelper: () => "/usr/bin/true",
    execFileSync: (/** @type {string} */ file) => {
      if (file === "which") return "/usr/bin/true\n";
      throw new Error(`a plan runs only which, not ${file}`);
    },
    errLog: (/** @type {string} */ line) => { said.push(line); },
    listenForStop: (/** @type {object} */ options) => listenForStop({ ...options, signals, streams: [] }),
    assertPortsFree: () => {},
    ensureWorkerArtifacts: async () => {},
    mintIdentity: async () => ({ ...IDENTITY }),
    spawn: (/** @type {string} */ command, /** @type {string[]} */ args) => {
      const child = standIn({ pid: 5000 + started.length });
      started.push({ command, args, child });
      return child;
    },
    startLocalRouter: () => router,
    waitForHealth: async () => {},
    waitForPort: async () => {},
    stopGroup: async (/** @type {ReturnType<typeof standIn>} */ child) => { child.kill("SIGTERM"); return "ended"; },
  };
  sendNoSignals(t);
  const request = {
    root, targetName: "claude-code", setupOnly: false, wantsAudit: true, credentialEnv: {},
    sandbox: { provider: "nono", workdirs: [repo], label: "--repo" },
  };
  const manifest = join(root, ".harness-confinement.json");
  // Where each run makes a directory of its own (`resolveInstallLayout`), in
  // the test's home: the run is given no CLOISTER_STATE_DIR.
  const runs = join(home, ".local/state/cloister/harness-runs");
  /** The run directories left where runs make them. */
  const runsLeft = () => (existsSync(runs) ? readdirSync(runs) : []);
  /** Whether the run still listens to any signal it hears a stop by. */
  const listening = () => STOP_SIGNALS.some((signal) => signals.listenerCount(signal) > 0);
  return { root, request, deps, signals, started, router, said, manifest, runs, runsLeft, listening };
}

test("a stop while the identity is minted ends the mint and the run, and leaves nothing the run wrote", async (t) => {
  const { request, deps, signals, said, manifest, runsLeft, listening } = machine(t);
  /** @type {() => void} */
  let minting = () => {};
  const mintStarted = new Promise((done) => { minting = done; });
  const running = launch(request, {
    ...deps,
    mintIdentity: ({ stop }) => {
      minting();
      return new Promise((_, reject) => stop.addEventListener("abort", () => reject(stop.reason), { once: true }));
    },
  });
  await mintStarted;
  assert.ok(existsSync(manifest), "the minter reads the manifest");
  signals.emit("SIGINT");
  await assert.rejects(running, (error) => error instanceof StopRequested && error.exitCode === 130);
  assert.ok(said.includes("cloister — stopped by SIGINT; stopping the run"), said.join("\n"));
  assert.equal(existsSync(manifest), false);
  assert.deepEqual(runsLeft(), []);
  assert.equal(listening(), false, "the run no longer listens");
});

test("a mint that fails leaves no manifest and writes no identity", async (t) => {
  const { request, deps, manifest, runsLeft, listening } = machine(t);
  await assert.rejects(
    launch(request, { ...deps, mintIdentity: async () => { throw new Error("the minter failed"); } }),
    /^Error: the minter failed$/,
  );
  assert.equal(existsSync(manifest), false);
  assert.deepEqual(runsLeft(), []);
  assert.equal(listening(), false);
});

test("a port taken before the mint refuses the run, which mints and writes nothing", async (t) => {
  const { request, deps, manifest, listening } = machine(t);
  const taken = new PreconditionError("port 8787 is in use");
  await assert.rejects(
    launch(request, {
      ...deps,
      assertPortsFree: () => { throw taken; },
      mintIdentity: async () => assert.fail("minted"),
    }),
    (error) => error === taken,
  );
  assert.equal(existsSync(manifest), false);
  assert.equal(listening(), false);
});

test("while the confined harness runs the terminal's keys are its own, and SIGHUP stops the run", async (t) => {
  const { request, deps, signals, started, router, runsLeft, listening } = machine(t);
  const { session } = await launch(request, deps);
  const harness = started.find(({ command }) => command === "/usr/bin/true").child;
  // ^C and ^\ reach the harness from the terminal, as they reach cloister:
  // they are the harness's to act on, and the run goes on.
  signals.emit("SIGINT");
  signals.emit("SIGQUIT");
  assert.equal(await hasSettled(session.done), false);
  assert.deepEqual(harness.signals, []);
  signals.emit("SIGHUP");
  assert.deepEqual(await session.done, { code: 129, signal: "SIGHUP" });
  assert.deepEqual(harness.signals, ["SIGTERM"]);
  assert.deepEqual(router.signals, ["SIGTERM"]);
  assert.deepEqual(runsLeft(), []);
  assert.equal(listening(), false);
});

test("before the harness runs, ^C stops the run", async (t) => {
  const { request, deps, signals, router, listening } = machine(t);
  const running = launch(request, { ...deps, waitForHealth: waitsForTheEnd });
  await settled();
  signals.emit("SIGINT");
  await assert.rejects(running, (error) => error instanceof StopRequested && error.signal === "SIGINT");
  assert.deepEqual(router.signals, ["SIGTERM"]);
  assert.equal(listening(), false);
});

test("--setup-only mints and writes the gateway's variables, then removes them and the manifest, and stops listening", async (t) => {
  const { request, deps, said, manifest, runs, runsLeft, listening } = machine(t);
  const { session } = await launch({ ...request, setupOnly: true }, deps);
  assert.equal(session, null);
  assert.ok(said.some((line) => line.startsWith(`cloister — wrote the gateway's variables in ${runs}/`)), said.join("\n"));
  assert.deepEqual(runsLeft(), []);
  assert.equal(existsSync(manifest), false);
  assert.equal(listening(), false);
});

// ── the mint ─────────────────────────────────────────────────────────────

/** Runs `script` with Node where the mint runs cargo, recording what it was asked. */
function minterStandIn(/** @type {string} */ script, /** @type {any[]} */ calls) {
  return (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {any} */ options) => {
    calls.push({ command, args, options });
    return nodeSpawn(process.execPath, ["-e", script], options);
  };
}

test("the minter runs in rs/, in a process group of its own, given the manifest, and its output is the identity", async (t) => {
  const root = testDirectory(t, "run-ends-mint-");
  mkdirSync(join(root, "rs"));
  const manifestPath = join(root, ".harness-confinement.json");
  const calls = [];
  const script = `process.stdout.write(JSON.stringify({
    certDerB64Url: "cert", masterPubB64Std: process.cwd(), peerFp: process.env.CLOISTER_CONFINEMENT_MANIFEST,
    epoch: 1, ephemeralPrivSeedB64Url: "seed", ephemeralPubB64Url: "pub", scope: "harness", notAfter: 2,
  }))`;
  const identity = await mintIdentity({ root, manifestPath, env: {}, spawn: minterStandIn(script, calls) });
  assert.deepEqual(calls.map(({ command, args }) => [command, args]), [
    ["cargo", ["run", "-q", "-p", "cloister-cas", "--example", "mint-dev-cert"]],
  ]);
  assert.equal(calls[0].options.detached, true);
  assert.deepEqual(identity, {
    ...IDENTITY, masterPubB64Std: realpathSync(join(root, "rs")), peerFp: manifestPath,
  }, "the fields a run reads, and only those");
});

test("an unconfined run's minter is given no manifest, even one the environment names", async (t) => {
  // --no-sandbox confines nothing, so its identity commits to nothing: a
  // variable the operator's shell holds would commit it to a file no sandbox
  // applies.
  const root = testDirectory(t, "run-ends-mint-");
  mkdirSync(join(root, "rs"));
  const script = `process.stdout.write(JSON.stringify({
    certDerB64Url: "cert", masterPubB64Std: "master", peerFp: process.env.CLOISTER_CONFINEMENT_MANIFEST ?? "unset",
    epoch: 1, ephemeralPrivSeedB64Url: "seed", ephemeralPubB64Url: "pub", scope: "harness", notAfter: 2,
  }))`;
  const identity = await mintIdentity({
    root, manifestPath: null, env: { CLOISTER_CONFINEMENT_MANIFEST: join(root, "elsewhere.json") },
    spawn: minterStandIn(script, []),
  });
  assert.equal(identity.peerFp, "unset");
});

test("a minter that fails is reported by its status, and what it printed is not repeated", async (t) => {
  const root = testDirectory(t, "run-ends-mint-");
  mkdirSync(join(root, "rs"));
  const script = `process.stdout.write("printed-before-failing"); process.exitCode = 3;`;
  await assert.rejects(
    mintIdentity({ root, manifestPath: join(root, "m.json"), env: {}, spawn: minterStandIn(script, []) }),
    (error) => error instanceof Error &&
      error.message === "minting the run's identity failed (cargo exited 3)",
  );
});

test("the minter's output is read as the identity, and a refusal never repeats any of it", () => {
  const secret = "a-private-seed-the-refusal-must-not-repeat";
  for (const output of [`{"ephemeralPrivSeedB64Url": "${secret}"`, `${secret}`]) {
    assert.throws(() => readIdentity(output), (error) =>
      error instanceof Error && !error.message.includes(secret) && /is not JSON/.test(error.message));
  }
  assert.throws(
    () => readIdentity(JSON.stringify({ ...IDENTITY, ephemeralPrivSeedB64Url: secret, peerFp: 7, epoch: -1 })),
    (error) => error instanceof Error && !error.message.includes(secret) &&
      error.message.startsWith("the minter's output has no usable peerFp, epoch "),
  );
  assert.throws(() => readIdentity("null"), /no usable peerFp, masterPubB64Std, certDerB64Url/);
  assert.deepEqual(readIdentity(JSON.stringify({ ...IDENTITY, scope: "harness" })), IDENTITY);
});
