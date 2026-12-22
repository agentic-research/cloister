// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0071 §1 with REAL processes and REAL signals: `cloister cluster up`
// stops what it started on every way it can be asked to stop. The fakes in
// compose-up.test.mjs show what `up` decides; these show that a real `up`
// hears each signal, is not ended by it, and that what it starts ends. `up`
// runs as `bin/cloister.mjs` in a process group of its own, with
// fixtures/compose-up/fake-compose.mjs as compose and fake-engine.mjs as the
// engine (COMPOSE_CMD, CONTAINER_CMD).
//
// Run with: node --test cli/test/cluster/compose-up-process.test.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { generateClusterArtifacts } from "../../lib/cluster/generate.mjs";

const HERE = import.meta.dirname;
const CLOISTER = join(HERE, "../../../bin/cloister.mjs");
const FAKES = join(HERE, "fixtures/compose-up");

const DECLARATION =
  '[metadata]\nname = "shop"\nversion = "0.1.0"\n\n[[bundles]]\nname = "router"\nkind = "external"\ntier = "cluster"\n\n' +
  '[bundles.external]\nimage = "cloister:0.1.0"\n';

/** A word a POSIX shell reads as `text`. */
const shellWord = (text) => `'${text.replaceAll("'", () => "'\\''")}'`;

/**
 * Start `cloister cluster up` on a cluster directory of its own, with `env`
 * for the fakes and `args` after `up`. It leads a process group of its own,
 * which compose joins, as a terminal's job does.
 */
async function startUp({ env = {}, args = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-compose-up-proc-"));
  // COMPOSE_CMD is split on whitespace, and CONTAINER_CMD names one program.
  assert.doesNotMatch(dir, /\s/, "the test's directory is a word a command line can hold");
  const root = join(dir, "cluster");
  const state = join(dir, "state");
  const runTmp = join(dir, "tmp");
  for (const made of [root, state, runTmp]) mkdirSync(made);
  writeFileSync(join(root, "cluster.toml"), DECLARATION);
  await generateClusterArtifacts({ root, env: {}, warn: () => {} });
  const wrapper = (name, script) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(join(FAKES, script))} "$@"\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const compose = wrapper("compose", "fake-compose.mjs");
  const composeLog = join(dir, "compose.log");
  const engineLog = join(dir, "engine.log");
  writeFileSync(composeLog, "");
  writeFileSync(engineLog, "");
  const child = spawn(process.execPath, [CLOISTER, "cluster", "up", "--dir", root, ...args], {
    env: {
      ...process.env,
      COMPOSE_CMD: compose,
      CONTAINER_CMD: wrapper("engine", "fake-engine.mjs"),
      FAKE_STATE_DIR: state,
      FAKE_COMPOSE_LOG: composeLog,
      FAKE_ENGINE_LOG: engineLog,
      TMPDIR: runTmp,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (d) => { out.stdout += d; });
  child.stderr.on("data", (d) => { out.stderr += d; });
  const exit = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  /** How `up` ended; fails, saying what it said, when it has not within fifteen seconds. */
  const exited = async () => {
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`up did not end\n--- up said:\n${out.stdout}${out.stderr}`)), 15_000);
    });
    try {
      return await Promise.race([exit, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  const composeEvents = () => readFileSync(composeLog, "utf8");
  const engineEvents = () => readFileSync(engineLog, "utf8");
  /** Resolves once `read()` matches `pattern`; fails, saying what was seen, after ten seconds. */
  const waitFor = async (read, pattern) => {
    const deadline = Date.now() + 10_000;
    while (!pattern.test(read())) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${pattern}\n${read()}\n--- up said:\n${out.stdout}${out.stderr}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const file = join(root, "cluster.compose.yaml");
  return {
    child, out, exited, waitFor, composeEvents, engineEvents, state,
    shown: (verb) => `${compose} -f ${file} ${verb}`,
    composePid: () => Number(/^up (\d+) start$/m.exec(composeEvents())?.[1]),
    runFiles: () => readdirSync(runTmp).filter((name) => name.startsWith("cloister-up-")),
    cleanup: () => {
      // Node signals a child it has reaped no longer.
      child.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const lines = (text, pattern) => text.split("\n").filter((line) => pattern.test(line));

test("SIGTERM, SIGHUP or SIGQUIT sent to up alone stops the cluster with compose stop, never signalling compose; up ends with 128 plus its number", async () => {
  for (const [signal, status] of [["SIGTERM", 143], ["SIGHUP", 129], ["SIGQUIT", 131]]) {
    const up = await startUp();
    try {
      await up.waitFor(up.composeEvents, /^up \d+ start$/m);
      up.child.kill(signal);
      const ended = await up.exited();
      assert.deepEqual(ended, { code: status, signal: null }, `${signal}\n${up.out.stderr}`);
      assert.match(up.out.stderr, new RegExp(`${signal}: stopping the cluster: `), signal);
      const events = up.composeEvents();
      assert.equal(lines(events, /^stop \d+ end$/).length, 1, `${signal}: stopped once\n${events}`);
      assert.equal(lines(events, /^up \d+ end$/).length, 1, `${signal}: compose ended\n${events}`);
      assert.deepEqual(lines(events, /^up \d+ SIG/), [], `${signal}: compose was not signalled`);
      assert.deepEqual(up.runFiles(), [], `${signal}: up removed its run's files`);
    } finally {
      up.cleanup();
    }
  }
});

test("Ctrl-C reaches compose and up both: compose stops the cluster, up stops what it left, and ends with 130", async () => {
  const up = await startUp({ env: { FAKE_GRACE_HOLD: "1" } });
  try {
    await up.waitFor(up.composeEvents, /^up \d+ start$/m);
    process.kill(-up.child.pid, "SIGINT");
    await up.waitFor(() => up.out.stderr, /SIGINT: compose stops the cluster on Ctrl-C; waiting for compose \(pid \d+\)/);
    assert.deepEqual(lines(up.composeEvents(), /^stop /), [], "up leaves the stop to compose while compose runs");
    writeFileSync(join(up.state, "release"), "");
    const ended = await up.exited();
    assert.deepEqual(ended, { code: 130, signal: null }, up.out.stderr);
    const events = up.composeEvents();
    assert.equal(lines(events, /^up \d+ SIGINT$/).length, 1, `compose heard Ctrl-C once\n${events}`);
    assert.equal(lines(events, /^stop \d+ end$/).length, 1, `up stopped what compose left\n${events}`);
    assert.match(up.out.stderr, /compose has ended: stopping the cluster: /);
    assert.deepEqual(up.runFiles(), []);
  } finally {
    up.cleanup();
  }
});

test("a SIGINT sent to up alone waits for compose; a second stops the cluster, and up ends with 130", async () => {
  const up = await startUp();
  try {
    await up.waitFor(up.composeEvents, /^up \d+ start$/m);
    up.child.kill("SIGINT");
    await up.waitFor(() => up.out.stderr, /SIGINT: compose stops the cluster on Ctrl-C; waiting/);
    up.child.kill("SIGINT");
    const ended = await up.exited();
    assert.deepEqual(ended, { code: 130, signal: null }, up.out.stderr);
    assert.match(up.out.stderr, new RegExp(`SIGINT again: stopping the cluster: ${up.shown("stop")}`));
    const events = up.composeEvents();
    assert.equal(lines(events, /^stop \d+ end$/).length, 1, events);
    assert.deepEqual(lines(events, /^up \d+ SIG/), []);
  } finally {
    up.cleanup();
  }
});

test("a third signal kills the cluster and ends up's own stop; up ends with 1", async () => {
  const up = await startUp({ env: { FAKE_STOP_HOLD: "1" } });
  try {
    await up.waitFor(up.composeEvents, /^up \d+ start$/m);
    up.child.kill("SIGTERM");
    await up.waitFor(up.composeEvents, /^stop \d+ start$/m);
    up.child.kill("SIGTERM");
    await up.waitFor(() => up.out.stderr, /A third signal kills the cluster/);
    up.child.kill("SIGTERM");
    const ended = await up.exited();
    assert.deepEqual(ended, { code: 1, signal: null }, up.out.stderr);
    assert.match(up.out.stderr, /killed the cluster$/m);
    const events = up.composeEvents();
    assert.equal(lines(events, /^kill \d+ end$/).length, 1, events);
    assert.equal(lines(events, /^stop \d+ (SIGTERM|end)$/).length, 1, `up's own stop ended\n${events}`);
    assert.equal(lines(events, /^up \d+ end$/).length, 1, `compose ended\n${events}`);
    assert.deepEqual(up.runFiles(), []);
  } finally {
    up.cleanup();
  }
});

test("a stop while the engine is asked ends the engine command and starts nothing; up ends with 143", async () => {
  const up = await startUp({ env: { FAKE_ENGINE_HOLD: "ps" } });
  try {
    await up.waitFor(up.engineEvents, /^ps \d+ held$/m);
    up.child.kill("SIGTERM");
    const ended = await up.exited();
    assert.deepEqual(ended, { code: 143, signal: null }, up.out.stderr);
    assert.match(up.out.stderr, /SIGTERM: stopping; nothing was started/);
    assert.equal(lines(up.engineEvents(), /^ps \d+ SIGTERM$/).length, 1, "the engine command was stopped by its group");
    assert.equal(up.composeEvents(), "", "compose was never started");
    assert.deepEqual(up.runFiles(), []);
  } finally {
    up.cleanup();
  }
});

test("up -d: a stop waits for compose to end and leaves what it started running; up ends with 143", async () => {
  const up = await startUp({ args: ["-d"], env: { FAKE_DETACH_MS: "1000" } });
  try {
    await up.waitFor(up.composeEvents, /^up-d \d+ start$/m);
    up.child.kill("SIGTERM");
    await up.waitFor(() => up.out.stderr, /SIGTERM: waiting for compose \(pid \d+\) to end/);
    const ended = await up.exited();
    assert.deepEqual(ended, { code: 143, signal: null }, up.out.stderr);
    const events = up.composeEvents();
    assert.equal(lines(events, /^up-d \d+ end$/).length, 1, events);
    assert.deepEqual(lines(events, /^(stop|kill) /), [], "nothing was stopped");
    assert.equal(existsSync(join(up.state, "running")), true);
    assert.equal(existsSync(join(up.state, "stopped")), false);
  } finally {
    up.cleanup();
  }
});

test("a compose that a signal ended is followed by compose stop; up ends with 137", async () => {
  const up = await startUp();
  try {
    await up.waitFor(up.composeEvents, /^up \d+ start$/m);
    // What the system does to compose, not what up was asked: up hears nothing.
    process.kill(up.composePid(), "SIGKILL");
    const ended = await up.exited();
    assert.deepEqual(ended, { code: 137, signal: null }, up.out.stderr);
    assert.match(up.out.stderr, /compose was ended by SIGKILL: stopping the cluster: /);
    assert.equal(lines(up.composeEvents(), /^stop \d+ end$/).length, 1);
    assert.deepEqual(up.runFiles(), []);
  } finally {
    up.cleanup();
  }
});
