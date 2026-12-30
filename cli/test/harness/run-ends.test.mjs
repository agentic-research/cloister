// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How a run ends (cli/lib/harness/launch.mjs). A run owns what it starts until
// all of it has ended, and removes what it wrote, however it ends: the
// harness ends, the router or the shim ends first, a child cannot start, or
// the run is asked to stop. Its status is the harness's, or a signal's as a
// shell gives one, so a script can tell a run that finished from one stopped.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CERTIFICATE_REQUEST } from "../../../src/harness-shim/certificate-protocol.ts";
import { listenForStop, StopRequested } from "../../lib/child-processes.mjs";
import { CAS_WASM } from "../../lib/dev/worker-artifacts.mjs";
import { STOP_SIGNALS } from "../../lib/stop-signals.mjs";
import { WRANGLER_RUN_SETTINGS } from "../../lib/harness/environment.mjs";
import { HARNESS_SHIM, launch, launchSession, PreconditionError, SANDBOX_POLICY } from "../../lib/harness/launch.mjs";
import { loadHarnessConfig } from "../../lib/harness/targets.mjs";
import { receiptKey } from "../../../lint/test/fixtures/receipting-gateway.mjs";
import { keptBy, logOf } from "../fixtures/kept-receipts.mjs";
import { confinedSession, standInAuthority, standInReceiptSigner, testDirectory } from "../fixtures/run-session.mjs";
import { nodeProgram, sendNoSignals, standIn } from "../fixtures/stand-ins.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SHIPPED = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));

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

/** Whether a process a session started is its harness shim. */
const isShim = (/** @type {{command: string, args: string[]}} */ { command, args }) =>
  command === process.execPath && args[0] === HARNESS_SHIM;

/** The harness shim a session started. */
const shimOf = (/** @type {any[]} */ started) => started.find(isShim)?.child;

/** What a run said of its receipt log. */
const ofReceipts = (/** @type {string[]} */ said) => said.filter((line) => line.includes("receipts"));

/** What a run says of a log it keeps: where it is, and the command that checks it, by the key the run gave its shim. */
const saidOfKept = (/** @type {any} */ plan, /** @type {any[]} */ started) => [
  `cloister — the receipts the harness shim verified are kept in ${plan.receiptLog}.`,
  "cloister — check them at any later time with: " +
    `cloister receipts verify ${plan.receiptLog} --key ${started.find(isShim).options.env.HARNESS_SHIM_RECEIPT_KEY}`,
];

/** The `wrangler dev` a session started for a companion Worker in `dir`, by the bin the fixture names. */
const companionIn = (/** @type {any[]} */ started, /** @type {string} */ dir) =>
  started.find(({ command, args }) => command === process.execPath && args[0] === join(dir, "node_modules/wrangler/bin/wrangler.js"));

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
  assert.equal(artifacts.receiptSigner.closed, 1, "the run's receipt signer is stopped");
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
  const shim = started.find(isShim);
  assert.deepEqual(shim?.args, [HARNESS_SHIM]);
  assert.equal(shim?.options.env.HARNESS_SHIM_PORT, "9123");
  assert.deepEqual(waited, ["http://127.0.0.1:9123/"]);
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
});

test("the policy the sandbox reads is a file of the run's own directory, for the operator alone to read, and the session writes no other", async (t) => {
  const { plan, artifacts, deps, started, runDir } = confinedSession(t);
  /** @type {{path: string, options: object}[]} */
  const written = [];
  const session = await launchSession(plan, artifacts, {
    ...deps,
    writeFileSync: (path, text, options) => { written.push({ path, options }); writeFileSync(path, text, options); },
  });
  const policy = join(runDir, SANDBOX_POLICY);
  assert.deepEqual(started.find(({ command }) => command === plan.sandbox.confineBin)?.args, [policy]);
  assert.deepEqual(written, [{ path: policy, options: { mode: 0o600, flag: "wx" } }]);
  assert.equal(statSync(policy).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(plan.root), [], "nothing is written in the checkout");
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

/**
 * A companion Worker's directory, holding the config wrangler is named there
 * (cli/lib/dev/wrangler-config.mjs).
 *
 * @param {import("node:test").TestContext} t
 */
function companionDirectory(t) {
  const dir = testDirectory(t, "run-ends-companion-");
  writeFileSync(join(dir, "wrangler.toml"), "");
  return dir;
}

test("a companion Worker that ends costs the routes its binding serves, not the run", async (t) => {
  const companionDir = companionDirectory(t);
  const { plan, artifacts, deps, started } = confinedSession(t, {
    companions: [{ binding: "FIXTURE", service: "fixture-worker", envVar: "FIXTURE_DIR", port: 8790, dir: companionDir }],
  });
  const said = [];
  const session = await launchSession(plan, artifacts, { ...deps, errLog: (line) => said.push(line) });
  const companion = companionIn(started, companionDir).child;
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
  assert.equal(artifacts.receiptSigner.closed, 1, "the run's receipt signer is stopped");
});

test("a stop during the start ends the start, which throws the stop, with what it started stopped", async (t) => {
  const { plan, artifacts, deps, started, router, runDir } = confinedSession(t);
  const stop = new AbortController();
  const starting = launchSession(plan, artifacts, { ...deps, stop: stop.signal, waitForHealth: waitsForTheEnd });
  // The router is started, and the run waits for it.
  await settled();
  const asked = new StopRequested("SIGINT");
  stop.abort(asked);
  await assert.rejects(starting, (error) => error === asked);
  assert.deepEqual(router.signals, ["SIGTERM"]);
  assert.equal(harnessOf(plan, started), undefined, "no harness is started");
  assert.equal(existsSync(runDir), false);
  assert.equal(artifacts.receiptSigner.closed, 1, "the run's receipt signer is stopped");
});

test("a run asked to stop while its sandbox's certificate is issued writes no policy and starts no harness", async (t) => {
  const { plan, artifacts, deps, started, runDir, scratchDir } = confinedSession(t);
  const stop = new AbortController();
  const asked = new StopRequested("SIGTERM");
  const { issue } = artifacts.authority;
  artifacts.authority.issue = async () => {
    stop.abort(asked);
    // The run ends, and removes what it wrote, while the certificate is made.
    await settled();
    return issue();
  };
  /** @type {string[]} */
  const written = [];
  await assert.rejects(
    launchSession(plan, artifacts, {
      ...deps,
      stop: stop.signal,
      writeFileSync: (path, ...rest) => { written.push(path); writeFileSync(path, ...rest); },
    }),
    (error) => error === asked,
  );
  assert.deepEqual(readdirSync(plan.root), [], "nothing is left in the checkout");
  assert.deepEqual(written, []);
  assert.equal(harnessOf(plan, started), undefined, "no harness is started");
  for (const dir of [runDir, scratchDir]) assert.equal(existsSync(dir), false, dir);
});

test("a child that cannot start ends the start, which says why", async (t) => {
  const { plan, artifacts, deps, router, runDir } = confinedSession(t);
  const starting = launchSession(plan, artifacts, { ...deps, waitForHealth: waitsForTheEnd });
  await settled();
  // What the system says of a program it cannot start: an error, and no exit.
  router.pid = undefined;
  router.emit("error", Object.assign(new Error("spawn node ENOENT"), { code: "ENOENT" }));
  await assert.rejects(starting, { name: "Error", message: "the router (wrangler dev) could not start: spawn node ENOENT" });
  assert.equal(existsSync(runDir), false);
  assert.equal(artifacts.receiptSigner.closed, 1, "the run's receipt signer is stopped");
});

test("a signal a started child could not be sent is reported, however often, and the run goes on", async (t) => {
  const { plan, artifacts, deps, started } = confinedSession(t);
  const said = [];
  const session = await launchSession(plan, artifacts, { ...deps, errLog: (line) => said.push(line) });
  const shim = shimOf(started);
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
    launchSession(plan, artifacts, { ...deps, assertPortsFree: async () => { throw taken; } }),
    (error) => error === taken,
  );
  assert.deepEqual(started, []);
  assert.deepEqual(router.signals, []);
  assert.equal(existsSync(runDir), false);
  assert.equal(artifacts.receiptSigner.closed, 1, "the run's receipt signer is stopped");
});

test("the ports a session asks about are the gateway's, the shim's and each companion's it starts", async (t) => {
  const companionDir = testDirectory(t, "run-ends-companion-");
  const { plan, artifacts, deps } = confinedSession(t, {
    companions: [
      { binding: "FIXTURE", service: "fixture-worker", envVar: "FIXTURE_DIR", port: 8810, dir: companionDir },
      { binding: "ABSENT", service: "absent-worker", envVar: "ABSENT_DIR", port: 8811, dir: null },
    ],
  });
  plan.shimPort = 9123;
  /** @type {number[][]} */
  const asked = [];
  const session = await launchSession(plan, artifacts, { ...deps, assertPortsFree: async (ports) => { asked.push(ports); } });
  assert.deepEqual(asked, [[8787, 9123, 8810]]);
  await session.shutdown();
});

test("a run asked to stop while its ports are asked about starts nothing", async (t) => {
  const { plan, artifacts, deps, started, router, runDir } = confinedSession(t);
  const stop = new AbortController();
  const asked = new StopRequested("SIGTERM");
  let routers = 0;
  await assert.rejects(
    launchSession(plan, artifacts, {
      ...deps,
      stop: stop.signal,
      startLocalRouter: () => { routers += 1; return router; },
      assertPortsFree: async () => { stop.abort(asked); },
    }),
    (error) => error === asked,
  );
  assert.equal(routers, 0, "the router is not started");
  assert.deepEqual(started, []);
  assert.deepEqual(router.signals, []);
  assert.equal(existsSync(runDir), false);
  assert.equal(artifacts.receiptSigner.closed, 1, "the run's receipt signer is stopped");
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
  assert.equal(artifacts.receiptSigner.closed, 1, "the run's receipt signer is stopped once");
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

test("what a process still ending writes in the run's directory goes too, once it has ended", async (t) => {
  const { plan, artifacts, deps, started, router, runDir } = confinedSession(t);
  /** @type {boolean[]} */
  const goneFirst = [];
  const session = await launchSession(plan, artifacts, {
    ...deps,
    stopGroup: async (child) => {
      await settled();
      if (child === router) {
        goneFirst.push(!existsSync(runDir));
        // A wrangler asked to end as it starts can register its Worker first.
        mkdirSync(artifacts.wrangler.registryDir, { recursive: true });
        writeFileSync(join(artifacts.wrangler.registryDir, "fixture"), "{}");
      }
      child.kill("SIGTERM");
      return "ended";
    },
  });
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
  assert.deepEqual(goneFirst, [true], "removed while the run's processes end");
  assert.equal(existsSync(runDir), false);
});

for (const [refusals, stays] of /** @type {const} */ ([[1, false], [2, true]])) {
  test(`a removal of the run's directory that fails ${stays ? "again once the run's processes have ended is said, once" : "while the run's processes end is made again once they have, and nothing is said of it"}`, async (t) => {
    const { plan, artifacts, deps, started, runDir } = confinedSession(t);
    /** @type {string[]} */
    const said = [];
    /** @type {string[]} */
    const asked = [];
    const session = await launchSession(plan, artifacts, {
      ...deps,
      errLog: (line) => said.push(line),
      rmSync: (path, options) => {
        asked.push(path);
        // What a removal says of a directory something wrote in as it ran.
        if (asked.length <= refusals) throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" });
        rmSync(path, options);
      },
    });
    harnessOf(plan, started).end(0);
    assert.deepEqual(await session.done, { code: 0, signal: null });
    assert.deepEqual(asked, [runDir, runDir]);
    assert.equal(existsSync(runDir), stays);
    assert.deepEqual(
      said.filter((line) => line.includes("was not removed")),
      stays ? [`cloister — ${runDir} was not removed: ENOTEMPTY: directory not empty`] : [],
    );
  });
}

test("a step of the teardown that fails is reported, and the run still ends, with what it wrote removed", async (t) => {
  const { plan, artifacts, deps, started, runDir } = confinedSession(t);
  const said = [];
  const session = await launchSession(plan, artifacts, {
    ...deps,
    errLog: (line) => said.push(line),
    stopGroup: () => { throw new Error("no such group"); },
  });
  // The shim kept a receipt before the run ended.
  writeFileSync(plan.receiptLog, "kept\n", { mode: 0o600 });
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 1, signal: null });
  assert.ok(said.includes("cloister — stopping the run failed: no such group"), said.join("\n"));
  assert.equal(existsSync(runDir), false);
  // Whatever else failed, the run says where the receipts are, and keeps them.
  assert.deepEqual(ofReceipts(said), saidOfKept(plan, started));
  assert.equal(readFileSync(plan.receiptLog, "utf8"), "kept\n");
});

// ── the receipts the shim kept ───────────────────────────────────────────

test("the receipts the shim kept stay where the run named them, as the shim wrote them, and the run says where once the shim has stopped", async (t) => {
  const { plan, artifacts, deps, started } = confinedSession(t);
  /** @type {string[]} */
  const said = [];
  const session = await launchSession(plan, artifacts, { ...deps, errLog: (line) => said.push(line) });
  // The shim makes the log and keeps each receipt it verifies there
  // (src/harness-shim/receipt-log.ts); a stand-in leaves what it would.
  const kept = `${JSON.stringify({ version: "cloister/kept-receipt/v1" })}\n`;
  writeFileSync(plan.receiptLog, kept, { mode: 0o600 });
  assert.deepEqual(ofReceipts(said), [], "nothing is said of the log while the run runs");
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
  assert.equal(readFileSync(plan.receiptLog, "utf8"), kept);
  assert.deepEqual(ofReceipts(said), saidOfKept(plan, started));
});

test("the command the run prints checks the log it kept, through a shell, whatever the log's path holds", async (t) => {
  const { plan, artifacts, deps, started } = confinedSession(t);
  // A key that signs, in place of the stand-in authority's text for one.
  const key = await receiptKey();
  artifacts.authority.masterPubB64Std = key.publicKey;
  plan.receiptLog = join(dirname(plan.receiptLog), "the run's $log.jsonl");
  /** @type {string[]} */
  const said = [];
  const session = await launchSession(plan, artifacts, { ...deps, errLog: (line) => said.push(line) });
  writeFileSync(plan.receiptLog, logOf(await keptBy(key)), { mode: 0o600 });
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
  const [, line] = ofReceipts(said);
  const bin = testDirectory(t, "cloister-on-path-");
  nodeProgram(join(bin, "cloister"), join(ROOT, "bin/cloister.mjs"));
  const checked = spawnSync("sh", ["-c", line.slice(line.indexOf("cloister receipts verify"))], {
    env: { PATH: `${bin}:${process.env.PATH}` },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /^verified 1 of 1 lines: signed by sha256:/);
});

test("a log that holds no receipt goes once the shim has ended, and the directory runs keep their receipts in stays", async (t) => {
  const { plan, artifacts, deps, started } = confinedSession(t);
  /** @type {string[]} */
  const said = [];
  const session = await launchSession(plan, artifacts, { ...deps, errLog: (line) => said.push(line) });
  writeFileSync(plan.receiptLog, "", { mode: 0o600 });
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
  assert.equal(existsSync(plan.receiptLog), false);
  assert.equal(existsSync(dirname(plan.receiptLog)), true);
  assert.deepEqual(ofReceipts(said), []);
});

test("a shim that made no log leaves nothing to say of one", async (t) => {
  const { plan, artifacts, deps, started } = confinedSession(t);
  /** @type {string[]} */
  const said = [];
  const session = await launchSession(plan, artifacts, { ...deps, errLog: (line) => said.push(line) });
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
  assert.equal(existsSync(plan.receiptLog), false);
  assert.deepEqual(ofReceipts(said), []);
});

test("a shim that has not ended may still write its log, so the run keeps the log, empty or not, and says where", async (t) => {
  const { plan, artifacts, deps, started } = confinedSession(t);
  /** @type {string[]} */
  const said = [];
  const session = await launchSession(plan, artifacts, {
    ...deps,
    errLog: (line) => said.push(line),
    // The shim's group has not ended after SIGKILL; every other child ends.
    stopGroup: async (/** @type {ReturnType<typeof standIn>} */ child) => {
      child.kill("SIGTERM");
      return child === shimOf(started) ? "running" : "ended";
    },
  });
  writeFileSync(plan.receiptLog, "", { mode: 0o600 });
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
  assert.equal(readFileSync(plan.receiptLog, "utf8"), "");
  assert.deepEqual(ofReceipts(said), saidOfKept(plan, started));
});

test("a log whose size cannot be read is left as it is, and the run says where it is and why", async (t) => {
  const { plan, artifacts, deps, started } = confinedSession(t);
  /** @type {string[]} */
  const said = [];
  const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const session = await launchSession(plan, artifacts, {
    ...deps,
    errLog: (line) => said.push(line),
    statSync: (/** @type {string} */ path) => {
      assert.equal(path, plan.receiptLog);
      throw denied;
    },
  });
  writeFileSync(plan.receiptLog, "", { mode: 0o600 });
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
  assert.equal(existsSync(plan.receiptLog), true);
  assert.deepEqual(ofReceipts(said), [
    `cloister — the receipts the harness shim verified are in ${plan.receiptLog}, which could not be read (EACCES).`,
  ]);
});

// ── the run, from the plan ───────────────────────────────────────────────

/**
 * A run on a machine of the test's own, confined, whose processes are
 * stand-ins, and which hears a stop from `signals` rather than the test's
 * process. `authorities` lists each authority the run made, and `ensured`
 * what each ask for the Worker's modules named.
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
  /** @type {{lifetimeSeconds: number, confinementDigest: Uint8Array | null, authority: ReturnType<typeof standInAuthority>}[]} */
  const authorities = [];
  /** @type {(string[] | "all")[]} */
  const ensured = [];
  /** Each receipt signer a run started, each counting its stops. @type {ReturnType<typeof standInReceiptSigner>[]} */
  const signers = [];
  const deps = {
    env: {},
    homedir: () => home,
    tmpdir: () => testDirectory(t, "run-ends-tmp-"),
    serveReceiptSigner: async () => {
      const signer = standInReceiptSigner();
      signers.push(signer);
      return signer;
    },
    systemGrants: () => ({ readDirectories: [], readWriteDirectories: [], readFiles: [] }),
    loadHarnessConfig: async () => ({ ...SHIPPED, skills: [] }),
    companionWorkers: () => [],
    exists: () => true,
    resolveNativeHelper: () => "/usr/bin/true",
    errLog: (/** @type {string} */ line) => { said.push(line); },
    listenForStop: (/** @type {object} */ options) => listenForStop({ ...options, signals, streams: [] }),
    assertPortsFree: () => {},
    ensureWorkerArtifacts: async (/** @type {{modules?: {path: string}[]}} */ { modules }) => {
      ensured.push(modules ? modules.map(({ path }) => path) : "all");
    },
    confinementDigest: async () => new Uint8Array(32).fill(7),
    devAuthority: async (/** @type {{lifetimeSeconds: number, confinementDigest: Uint8Array | null}} */ options) => {
      const authority = standInAuthority();
      authorities.push({ ...options, authority });
      return authority;
    },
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
    root, targetName: "claude-code", setupOnly: false, wantsAudit: true, credentialEnv: {}, shimPort: "8799",
    sandbox: { provider: "nono", workdirs: [repo], harnessBin: "/usr/bin/true" },
  };
  // Where each run makes a directory of its own (`resolveInstallLayout`), in
  // the test's home: the run is given no CLOISTER_STATE_DIR.
  const runs = join(home, ".local/state/cloister/harness-runs");
  /** The run directories left where runs make them. */
  const runsLeft = () => (existsSync(runs) ? readdirSync(runs) : []);
  /** Whether the run still listens to any signal it hears a stop by. */
  const listening = () => STOP_SIGNALS.some((signal) => signals.listenerCount(signal) > 0);
  /** How many times each receipt signer a run started was stopped. */
  const signerStops = () => signers.map(({ closed }) => closed);
  return { root, request, deps, signals, started, router, said, authorities, ensured, runs, runsLeft, listening, signerStops };
}

test("a confined run's authority issues for the gateway's declared lifetime, committing to the manifest's digest", async (t) => {
  const { request, deps, signals, started, authorities, signerStops } = machine(t);
  const { session } = await launch(request, deps);
  assert.deepEqual(authorities.map(({ lifetimeSeconds, confinementDigest }) => ({ lifetimeSeconds, confinementDigest })), [
    { lifetimeSeconds: SHIPPED.policy.maxCertLifetimeSeconds, confinementDigest: new Uint8Array(32).fill(7) },
  ]);
  assert.deepEqual(signerStops(), [0], "the run serves its authority's receipt signer while it runs");
  signals.emit("SIGHUP");
  assert.deepEqual(await session.done, { code: 129, signal: "SIGHUP" });
  assert.equal(started.length > 0, true);
  assert.deepEqual(signerStops(), [1], "and stops it when it ends");
});

test("an unconfined run's authority commits to no manifest", async (t) => {
  const { request, deps, signals, authorities } = machine(t);
  const { session } = await launch({ ...request, sandbox: null }, {
    ...deps,
    confinementDigest: async () => assert.fail("an unconfined run hashes no manifest"),
  });
  assert.deepEqual(authorities.map(({ confinementDigest }) => confinementDigest), [null]);
  signals.emit("SIGHUP");
  assert.deepEqual(await session.done, { code: 129, signal: "SIGHUP" });
});

test("a stop while the run's authority is made ends the run before it writes anything", async (t) => {
  const { request, deps, signals, said, runsLeft, listening, signerStops } = machine(t);
  /** @type {() => void} */
  let making = () => {};
  const makingStarted = new Promise((done) => { making = done; });
  /** @type {(authority: ReturnType<typeof standInAuthority>) => void} */
  let made = () => {};
  const running = launch(request, {
    ...deps,
    devAuthority: () => {
      making();
      return new Promise((done) => { made = done; });
    },
  });
  await makingStarted;
  signals.emit("SIGINT");
  made(standInAuthority());
  await assert.rejects(running, (error) => error instanceof StopRequested && error.exitCode === 130);
  assert.ok(said.includes("cloister — stopped by SIGINT; stopping the run"), said.join("\n"));
  assert.deepEqual(runsLeft(), []);
  assert.deepEqual(signerStops(), [], "no receipt signer is started");
  assert.equal(listening(), false, "the run no longer listens");
});

test("an authority that cannot be made ends the run, which writes nothing", async (t) => {
  const { request, deps, runsLeft, listening } = machine(t);
  await assert.rejects(
    launch(request, { ...deps, devAuthority: async () => { throw new Error("the authority failed"); } }),
    { name: "Error", message: "the authority failed" },
  );
  assert.deepEqual(runsLeft(), []);
  assert.equal(listening(), false);
});

test("a port taken before setup refuses the run, which makes no authority and writes nothing", async (t) => {
  const { request, deps, runsLeft, listening } = machine(t);
  const taken = new PreconditionError("port 8787 is in use");
  await assert.rejects(
    launch(request, {
      ...deps,
      assertPortsFree: async () => { throw taken; },
      ensureWorkerArtifacts: async () => assert.fail("the Worker's modules were fetched"),
      devAuthority: async () => assert.fail("an authority was made"),
    }),
    (error) => error === taken,
  );
  assert.deepEqual(runsLeft(), []);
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

test("--setup-only makes the run's authority, which issues a certificate, writes the gateway's variables, then removes them and stops listening", async (t) => {
  const { request, deps, said, authorities, ensured, runs, runsLeft, listening, signerStops } = machine(t);
  const { session } = await launch({ ...request, setupOnly: true }, deps);
  assert.equal(session, null);
  assert.ok(said.some((line) => line.startsWith(`cloister — wrote the gateway's variables in ${runs}/`)), said.join("\n"));
  assert.ok(said.includes(
    "cloister — --setup-only: the run's authority issued a certificate and the gateway's variables " +
    "were written, then removed; nothing is launched.",
  ), said.join("\n"));
  assert.deepEqual(authorities.map(({ authority }) => authority.issued), [1]);
  // It starts no Worker, but its certificates commit to its manifest's
  // digest, which the CAS module computes.
  assert.deepEqual(ensured, [[CAS_WASM.path]]);
  assert.deepEqual(runsLeft(), []);
  assert.equal(listening(), false);
  assert.deepEqual(signerStops(), [1], "its receipt signer, which no gateway asks, is stopped");
});

test("--setup-only removes what it wrote when its authority issues no certificate", async (t) => {
  const { request, deps, runsLeft, listening, signerStops } = machine(t);
  const refusing = { ...standInAuthority(), issue: async () => { throw new RangeError("no certificate"); } };
  await assert.rejects(
    launch({ ...request, setupOnly: true }, { ...deps, devAuthority: async () => refusing }),
    { name: "RangeError", message: "no certificate" },
  );
  assert.deepEqual(runsLeft(), []);
  assert.equal(listening(), false);
  assert.deepEqual(signerStops(), [1], "its receipt signer is stopped");
});

test("an unconfined --setup-only run builds no module: it hashes no manifest", async (t) => {
  const { request, deps, ensured } = machine(t);
  await launch({ ...request, setupOnly: true, sandbox: null }, deps);
  assert.deepEqual(ensured, []);
});

// ── the shim's certificates ──────────────────────────────────────────────

test("the shim is started with an IPC channel, and each certificate it asks for is one the run's authority issues then", async (t) => {
  const { plan, artifacts, deps, started } = confinedSession(t);
  const session = await launchSession(plan, artifacts, deps);
  const { options, child } = started.find(isShim);
  assert.deepEqual(options.stdio, ["ignore", "inherit", "inherit", "ipc"]);
  // The sandbox's commitment is the authority's first certificate.
  const issuedBefore = artifacts.authority.issued;
  child.emit("message", CERTIFICATE_REQUEST);
  child.emit("message", CERTIFICATE_REQUEST);
  await settled();
  assert.deepEqual(child.sent, [
    { certificate: { certB64: `cert-${issuedBefore + 1}`, privSeedB64: "seed-not-a-secret", pubKeyB64: "key-not-a-key" } },
    { certificate: { certB64: `cert-${issuedBefore + 2}`, privSeedB64: "seed-not-a-secret", pubKeyB64: "key-not-a-key" } },
  ]);
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
});

for (const [mode, preserved] of [["audit", { HARNESS_SHIM_PRESERVE_AUTH: "1" }], ["custody", {}]]) {
  test(`in ${mode} mode the shim is given the run's settings and none of the operator's: its certificates are the run's, and so is the key it checks receipts against`, async (t) => {
    const { plan, artifacts, deps, started } = confinedSession(t);
    plan.auth = { mode };
    const session = await launchSession(plan, artifacts, {
      ...deps,
      env: {
        HOME: "/home/operator",
        PATH: "/usr/bin",
        FAKE_SECRET: "fixture-not-a-secret",
        NODE_OPTIONS: "--require /operator/preload.cjs",
        HARNESS_SHIM_CERTIFICATE_COMMAND: "/operator/bin/certificates",
        HARNESS_SHIM_PRESERVE_AUTH: "1",
        HARNESS_SHIM_SURFACES: "mcp,vault,oci",
        HARNESS_SHIM_PORT: "1",
        CLOISTER_BASE_URL: "https://elsewhere.example",
        HARNESS_SHIM_RECEIPT_KEY: "operator-key-not-a-key",
        HARNESS_SHIM_RECEIPT_EPOCH: "7",
        HARNESS_SHIM_RECEIPT_ACTOR_FP: `sha256:${"ab".repeat(32)}`,
        HARNESS_SHIM_RECEIPT_LOG: "/operator/receipts.jsonl",
      },
    });
    const { options } = started.find(isShim);
    // Its settings, which are all it reads: no variable of the operator's,
    // not even one every process keeps.
    // The receipts of the gateway's answers are signed by the run's authority,
    // and the shim keeps each it verifies in the log the run names for it.
    assert.deepEqual(options.env, {
      HARNESS_SHIM_PORT: "8799",
      CLOISTER_BASE_URL: "http://127.0.0.1:8787",
      HARNESS_SHIM_RECEIPT_KEY: "master",
      HARNESS_SHIM_RECEIPT_EPOCH: "1",
      HARNESS_SHIM_RECEIPT_ACTOR_FP: `sha256:${"09".repeat(32)}`,
      HARNESS_SHIM_RECEIPT_LOG: plan.receiptLog,
      ...preserved,
    });
    harnessOf(plan, started).end(0);
    assert.deepEqual(await session.done, { code: 0, signal: null });
  });
}

// ── what each process the run starts is given ────────────────────────────

/** An operator's environment: what every process keeps, and what none is given. */
const OPERATOR_ENV = Object.freeze({
  HOME: "/home/operator",
  PATH: "/usr/bin:/bin",
  LANG: "",
  TERM: "xterm-256color",
  XDG_CONFIG_HOME: "/home/operator/.config-elsewhere",
  SSL_CERT_FILE: "/etc/operator/certificates.pem",
  SSL_CERT_DIR: "",
  FAKE_SECRET: "fixture-not-a-secret",
  CLOUDFLARE_ENV: "staging",
  CLOUDFLARE_API_TOKEN: "fixture-not-a-token",
  MINIFLARE_WORKERD_PATH: "/operator/bin/workerd",
  MINIFLARE_WORKERD_CONFIG_DEBUG: "/operator/workerd-config.txt",
  WORKERD_ALL_AUTOGATES: "1",
  WRANGLER_REGISTRY_PATH: "/home/operator/.wrangler-registry",
  WRANGLER_SEND_METRICS: "true",
  NODE_OPTIONS: "--require /operator/preload.cjs",
  TMPDIR: "/operator/tmp",
});

test("the confinement helper is given the variables its policy keeps that the operator's environment holds, as it holds them, and no other", async (t) => {
  const { plan, artifacts, deps, started } = confinedSession(t);
  const token = plan.target.subscriptionTokenEnv;
  assert.notEqual(token, "", "the shipped target reads a subscription token, which audit keeps");
  const session = await launchSession(plan, artifacts, {
    ...deps,
    env: { ...OPERATOR_ENV, [token]: "fixture-subscription-not-a-token", [plan.target.apiKeyEnv]: "fixture-not-a-key" },
  });
  const helper = started.find(({ command }) => command === plan.sandbox.confineBin);
  // An empty value is kept as empty, as cloister-harness keeps one.
  assert.deepEqual(helper.options.env, {
    HOME: "/home/operator",
    PATH: "/usr/bin:/bin",
    LANG: "",
    TERM: "xterm-256color",
    [token]: "fixture-subscription-not-a-token",
  });
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
});

test("each wrangler dev the run starts, the gateway's and a companion's, is given what the run states for it and no other variable of the operator's", async (t) => {
  const companionDir = companionDirectory(t);
  const { plan, artifacts, deps, started } = confinedSession(t, {
    companions: [{ binding: "FIXTURE", service: "fixture-worker", envVar: "FIXTURE_DIR", port: 8790, dir: companionDir }],
  });
  /** @type {any} */
  let routerOptions = null;
  const session = await launchSession(plan, artifacts, {
    ...deps,
    env: OPERATOR_ENV,
    startLocalRouter: (/** @type {any} */ options) => { routerOptions = options; return deps.startLocalRouter(); },
  });
  const stated = {
    HOME: "/home/operator",
    PATH: "/usr/bin:/bin",
    LANG: "",
    TERM: "xterm-256color",
    XDG_CONFIG_HOME: "/home/operator/.config-elsewhere",
    // Set and not empty, so the workerd it starts trusts what it names.
    SSL_CERT_FILE: "/etc/operator/certificates.pem",
    TMPDIR: artifacts.wrangler.tmpDir,
    TMP: artifacts.wrangler.tmpDir,
    TEMP: artifacts.wrangler.tmpDir,
    WRANGLER_REGISTRY_PATH: artifacts.wrangler.registryDir,
    ...WRANGLER_RUN_SETTINGS,
  };
  const companion = companionIn(started, companionDir);
  // Named the config its directory holds, so wrangler reads none from a
  // directory above, and where to listen.
  assert.deepEqual(companion.args, [
    join(companionDir, "node_modules/wrangler/bin/wrangler.js"), "dev", "--config", join(companionDir, "wrangler.toml"),
    "--ip", "127.0.0.1", "--port", "8790",
  ]);
  assert.equal(companion.options.cwd, companionDir);
  assert.deepEqual(companion.options.env, stated);
  // The router's launcher adds the settings that it bind the run's files
  // (cli/test/runtime/cli-runtime-boundary.test.mjs).
  assert.deepEqual(routerOptions.env, stated);
  assert.deepEqual(routerOptions.envFiles, [artifacts.variablesPath]);
  harnessOf(plan, started).end(0);
  assert.deepEqual(await session.done, { code: 0, signal: null });
});

// The last release that takes no flag for its debugger, and the first that does.
for (const [version, told] of [
  ["4.60.0", ["--ip", "127.0.0.1"]],
  ["4.61.0", ["--ip", "127.0.0.1", "--inspector-ip", "127.0.0.1"]],
]) {
  test(`a companion Worker is told to listen on this host's loopback, whatever its config says, and its debugger too where its wrangler takes the flag: wrangler ${version}`, async (t) => {
    const companionDir = companionDirectory(t);
    const { plan, artifacts, deps, started } = confinedSession(t, {
      companions: [{ binding: "FIXTURE", service: "fixture-worker", envVar: "FIXTURE_DIR", port: 8790, dir: companionDir }],
    });
    const session = await launchSession(plan, artifacts, {
      ...deps, wranglerBin: (/** @type {string} */ dir) => ({ ...deps.wranglerBin(dir), version }),
    });
    assert.deepEqual(companionIn(started, companionDir).args.slice(1), [
      "dev", "--config", join(companionDir, "wrangler.toml"), ...told, "--port", "8790",
    ]);
    harnessOf(plan, started).end(0);
    assert.deepEqual(await session.done, { code: 0, signal: null });
  });
}

const NOT_FATAL = "  Not fatal — it costs the routes that binding serves, nothing else.";
for (const [why, wranglerBin, reason] of [
  ["has no wrangler installed", () => null,
    (dir) => `no wrangler is installed in ${dir}.\n  Install its dependencies there to have this run start it.\n${NOT_FATAL}`],
  ["has a wrangler whose manifest cannot be read", () => { throw new Error("fixture manifest names no command"); },
    (dir) => `the wrangler in ${dir} could not be read (fixture manifest names no command).\n${NOT_FATAL}`],
]) {
  test(`a companion Worker whose directory ${why} is reported, not started, and the run goes on`, async (t) => {
    const companionDir = companionDirectory(t);
    const { plan, artifacts, deps, started } = confinedSession(t, {
      companions: [{ binding: "FIXTURE", service: "fixture-worker", envVar: "FIXTURE_DIR", port: 8790, dir: companionDir }],
    });
    const said = [];
    /** @type {string[]} */
    const looked = [];
    const session = await launchSession(plan, artifacts, {
      ...deps,
      errLog: (line) => said.push(line),
      wranglerBin: (/** @type {string} */ dir) => { looked.push(dir); return wranglerBin(); },
    });
    assert.deepEqual(looked, [companionDir]);
    assert.equal(started.some(({ args }) => args.includes("dev")), false, "no wrangler dev is started");
    assert.ok(said.includes(
      `cloister — env.FIXTURE (fixture-worker) will report [not connected]: ${reason(companionDir)}`,
    ), said.join("\n"));
    assert.ok(shimOf(started), "the run goes on");
    harnessOf(plan, started).end(0);
    assert.deepEqual(await session.done, { code: 0, signal: null });
  });
}

/** The message stat refuses `path` with. */
function statRefusal(/** @type {string} */ path) {
  try {
    statSync(path);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error(`${path} was read`);
}

for (const [why, write, reason] of [
  ["holds no wrangler config", () => {},
    (/** @type {string} */ dir) => `${dir} holds no wrangler config (wrangler.json, wrangler.jsonc, wrangler.toml).\n` +
      `  Write the config wrangler serves it with there to have this run start it.\n${NOT_FATAL}`],
  // A link to itself, which stat cannot follow, as root or not.
  ["holds a config that cannot be read", (/** @type {string} */ dir) => symlinkSync("wrangler.json", join(dir, "wrangler.json")),
    (/** @type {string} */ dir) => `the wrangler config in ${dir} could not be read (${statRefusal(join(dir, "wrangler.json"))}).\n${NOT_FATAL}`],
]) {
  test(`a companion Worker whose directory ${why} is reported, not started, its wrangler not looked for, and the run goes on`, async (t) => {
    const companionDir = testDirectory(t, "run-ends-companion-");
    write(companionDir);
    const { plan, artifacts, deps, started } = confinedSession(t, {
      companions: [{ binding: "FIXTURE", service: "fixture-worker", envVar: "FIXTURE_DIR", port: 8790, dir: companionDir }],
    });
    const said = [];
    const session = await launchSession(plan, artifacts, {
      ...deps,
      errLog: (line) => said.push(line),
      wranglerBin: () => assert.fail("no wrangler is looked for in a directory with no config to name"),
    });
    assert.equal(started.some(({ args }) => args.includes("dev")), false, "no wrangler dev is started");
    assert.ok(said.includes(
      `cloister — env.FIXTURE (fixture-worker) will report [not connected]: ${reason(companionDir)}`,
    ), said.join("\n"));
    assert.ok(shimOf(started), "the run goes on");
    harnessOf(plan, started).end(0);
    assert.deepEqual(await session.done, { code: 0, signal: null });
  });
}
