// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a command starts, and how it stops it (cli/lib/child-processes.mjs).
// Where what is held is the system's (a process group, a signal no process
// hears, a write to a pipe nobody reads), the test starts real processes, each
// in a group of its own, and ends every one it started. Where it is the
// module's own bookkeeping, a stand-in does, and a stand-in with an id never
// reaches the system's kill.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  StopRequested, endedWithin, listenForStop, runInGroup, stopGroup,
} from "../lib/child-processes.mjs";
import { STOP_SIGNALS, signalStatus } from "../lib/stop-signals.mjs";

const MODULE = pathToFileURL(join(import.meta.dirname, "../lib/child-processes.mjs")).href;

/**
 * Whether a process is running. One that has ended and has not been reaped
 * still has an id, so its state is read: `Z` is a process that has ended. An
 * orphan stays one where the first process of the machine reaps nothing, as in
 * some containers.
 */
function isRunning(pid) {
  const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 10_000 });
  assert.equal(ps.error, undefined, `ps did not run: ${ps.error}`);
  const state = ps.stdout.trim();
  return state !== "" && !state.startsWith("Z");
}

/** `found()`, once it is true, or the failure `otherwise` words when `ms` have passed. */
async function eventually(found, ms, otherwise) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (found()) return;
    if (Date.now() > deadline) assert.fail(otherwise());
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A directory of the test's own, removed when it ends. */
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "child-processes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A Node program in a process group of its own, which starts one more process
 * in that group and writes both ids to `seen`. Every process it started is
 * killed when the test ends, whatever the test found.
 */
function groupWithGrandchild(t, seen, { ignoreTerm = false } = {}) {
  const program = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    ${ignoreTerm ? 'process.on("SIGTERM", () => {});' : ""}
    const grandchild = spawn(process.execPath, ["-e", ${JSON.stringify(
      `${ignoreTerm ? 'process.on("SIGTERM", () => {});' : ""} setInterval(() => {}, 1000)`,
    )}], { stdio: "ignore" });
    grandchild.on("spawn", () => writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ leader: process.pid, grandchild: grandchild.pid })));
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", program], { stdio: "ignore", detached: true });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
    if (existsSync(seen)) {
      const { grandchild } = JSON.parse(readFileSync(seen, "utf8"));
      if (isRunning(grandchild)) process.kill(grandchild, "SIGKILL");
    }
  });
  return child;
}

test("signalStatus is the status a shell gives a process the signal ended", () => {
  for (const signal of [...STOP_SIGNALS, "SIGPIPE", "SIGKILL"]) {
    assert.equal(signalStatus(signal), 128 + constants.signals[signal]);
  }
  const stop = new StopRequested("SIGTERM");
  assert.equal(stop.signal, "SIGTERM");
  assert.equal(stop.exitCode, 143);
  const lost = new StopRequested(null, { cause: Object.assign(new Error("write EIO"), { code: "EIO" }) });
  assert.equal(lost.signal, null);
  assert.equal(lost.exitCode, 1);
  assert.equal(lost.cause.code, "EIO");
});

test("stopGroup ends a process group, the processes its leader started with it", async (t) => {
  const seen = join(scratch(t), "seen.json");
  const child = groupWithGrandchild(t, seen);
  await eventually(() => existsSync(seen), 30_000, () => "the group did not start");
  const { grandchild } = JSON.parse(readFileSync(seen, "utf8"));
  assert.equal(isRunning(grandchild), true);

  assert.equal(await stopGroup(child, { graceMs: 10_000 }), "ended");
  assert.equal(child.signalCode, "SIGTERM");
  await eventually(() => !isRunning(grandchild), 10_000, () => `process ${grandchild} of the group is still running`);
});

test("stopGroup kills a group that does not end within the grace", async (t) => {
  const seen = join(scratch(t), "seen.json");
  const child = groupWithGrandchild(t, seen, { ignoreTerm: true });
  await eventually(() => existsSync(seen), 30_000, () => "the group did not start");
  const { grandchild } = JSON.parse(readFileSync(seen, "utf8"));

  assert.equal(await stopGroup(child, { graceMs: 500 }), "killed");
  assert.equal(child.signalCode, "SIGKILL");
  await eventually(() => !isRunning(grandchild), 10_000, () => `process ${grandchild} of the group is still running`);
});

test("stopGroup signals a leader's group, no group once its leader has been reaped, and asks a stand-in itself", async (t) => {
  const sent = [];
  const kill = process.kill;
  process.kill = (pid, signal) => { sent.push([pid, signal]); };
  t.after(() => { process.kill = kill; });

  // Running: the signal goes to its group (a negative id), so what its leader
  // started ends with it. A leader signalled alone leaves its children running.
  const leader = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null, kill: () => assert.fail("asked") });
  assert.equal(await stopGroup(leader, { graceMs: 0 }), "running");
  assert.deepEqual(sent.splice(0), [[-4242, "SIGTERM"], [-4242, "SIGKILL"]]);

  // Ended and reaped: its id may name another program's group by now.
  const reaped = Object.assign(new EventEmitter(), { pid: 4242, exitCode: 0, signalCode: null, kill: () => assert.fail("asked") });
  assert.equal(await stopGroup(reaped), "ended");
  const killedBySignal = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: "SIGTERM", kill: () => assert.fail("asked") });
  assert.equal(await stopGroup(killedBySignal), "ended");

  // One with no id is asked itself.
  const asked = [];
  const standIn = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: (signal) => { asked.push(signal); return true; } });
  assert.equal(await stopGroup(standIn), "ended");
  assert.deepEqual(asked, ["SIGTERM"]);
  assert.deepEqual(sent, []);
});

test("endedWithin stops listening for an exit it no longer waits for", async () => {
  const sent = [];
  const never = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null, kill: (signal) => { sent.push(signal); } });
  assert.equal(await endedWithin(never, 20), false);
  assert.equal(never.listenerCount("exit"), 0);

  const ends = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null, kill: () => {} });
  const waited = endedWithin(ends, 10_000);
  ends.emit("exit", 0, null);
  assert.equal(await waited, true);
  assert.equal(ends.listenerCount("exit"), 0);
  assert.deepEqual(sent, []);
});

test("runInGroup returns a program's status and the output it was asked for", async () => {
  const both = "process.stdout.write('made'); process.stderr.write('said'); process.exitCode = 3";
  const ran = await runInGroup(process.execPath, ["-e", both], { spawn, stdout: "capture", stderr: "capture" });
  assert.deepEqual(ran, { status: 3, signal: null, stdout: "made", stderr: "said" });
  const quiet = await runInGroup(process.execPath, ["-e", "process.stdout.write('dropped')"], { spawn });
  assert.deepEqual(quiet, { status: 0, signal: null, stdout: "", stderr: "" });
});

test("runInGroup gives a stream's text, as it arrives and whole, to a function it is given", async () => {
  // Three bytes of one character, written in two pieces: the function is given
  // the character whole.
  const program = "process.stdout.write(Buffer.from([0xe2, 0x82])); setTimeout(() => { process.stdout.write(Buffer.from([0xac])); process.stderr.write('done'); }, 50)";
  const out = [];
  const err = [];
  const ran = await runInGroup(process.execPath, ["-e", program], { spawn, stdout: (text) => out.push(text), stderr: (text) => err.push(text) });
  assert.deepEqual(ran, { status: 0, signal: null, stdout: "", stderr: "" });
  assert.equal(out.join(""), "\u20ac");
  assert.equal(err.join(""), "done");
});

test("runInGroup throws what the system says when a program cannot start", async () => {
  await assert.rejects(runInGroup(join(tmpdir(), "no-such-program-here"), [], { spawn }), { code: "ENOENT" });
});

test("runInGroup starts a program only with the function it is given", async () => {
  // The module that imports node:child_process is the one that starts a
  // process (lint:runtime-processes): this one is given the function.
  await assert.rejects(runInGroup(process.execPath, ["-e", ""], {}), TypeError);
});

test("a stop ends runInGroup's program, with every process of its group, and runInGroup throws the stop", async (t) => {
  const seen = join(scratch(t), "seen.json");
  const program = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    grandchild.on("spawn", () => writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ leader: process.pid, grandchild: grandchild.pid })));
    setInterval(() => {}, 1000);
  `;
  const stop = new AbortController();
  const started = [];
  const spawnRecorded = (command, args, options) => {
    const child = spawn(command, args, options);
    started.push(child);
    return child;
  };
  t.after(() => {
    for (const child of started) {
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
    }
    if (existsSync(seen)) {
      const { grandchild } = JSON.parse(readFileSync(seen, "utf8"));
      if (isRunning(grandchild)) process.kill(grandchild, "SIGKILL");
    }
  });
  const ran = runInGroup(process.execPath, ["-e", program], { spawn: spawnRecorded, stop: stop.signal, graceMs: 10_000 });
  await eventually(() => existsSync(seen), 30_000, () => "the program did not start");
  const { leader, grandchild } = JSON.parse(readFileSync(seen, "utf8"));
  assert.equal(started[0].pid, leader);

  const reason = new StopRequested("SIGTERM");
  stop.abort(reason);
  await assert.rejects(ran, (error) => error === reason);
  assert.equal(started[0].signalCode, "SIGTERM");
  await eventually(() => !isRunning(grandchild), 10_000, () => `process ${grandchild} of the group is still running`);
});

test("runInGroup starts nothing once the stop has been asked for", async () => {
  const stop = new AbortController();
  const reason = new StopRequested("SIGINT");
  stop.abort(reason);
  let spawned = false;
  await assert.rejects(
    runInGroup("anything", [], { spawn: () => { spawned = true; }, stop: stop.signal }),
    (error) => error === reason,
  );
  assert.equal(spawned, false);
});

for (const signal of STOP_SIGNALS) {
  test(`listenForStop hears ${signal} once, and says so before it aborts`, () => {
    const signals = new EventEmitter();
    const said = [];
    const stop = listenForStop({
      signals,
      streams: [],
      onStop: (reason) => { said.push([reason.signal, stopAborted()]); },
    });
    const stopAborted = () => stop.signal.aborted;
    // Named by the signal it listened for, whatever its emitter passes: Node
    // passes the name, and a stand-in need not.
    signals.emit(signal);
    signals.emit(signal, "SIGUSR2");
    assert.equal(stop.signal.aborted, true);
    assert.ok(stop.signal.reason instanceof StopRequested);
    assert.equal(stop.signal.reason.signal, signal);
    assert.equal(stop.signal.reason.exitCode, 128 + constants.signals[signal]);
    assert.deepEqual(said, [[signal, false]]);
    stop.release();
  });
}

test("each stop signal after the first request is counted to onSignalAgain, and a stream that fails again is no request", () => {
  const signals = new EventEmitter();
  const stdout = new EventEmitter();
  const stops = [];
  const again = [];
  const stop = listenForStop({
    signals,
    streams: [stdout],
    onStop: (reason) => stops.push(reason.signal),
    onSignalAgain: (signal, count) => again.push([signal, count]),
  });
  signals.emit("SIGTERM");
  signals.emit("SIGINT");
  stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  signals.emit("SIGINT");
  assert.deepEqual(stops, ["SIGTERM"]);
  assert.deepEqual(again, [["SIGINT", 2], ["SIGINT", 3]]);
  assert.equal(stop.signal.reason.signal, "SIGTERM");
  stop.release();

  // A stream that fails first: the first signal after it is counted as the first.
  const after = [];
  const piped = listenForStop({ signals, streams: [stdout], onSignalAgain: (signal, count) => after.push([signal, count]) });
  stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  signals.emit("SIGHUP");
  assert.equal(piped.signal.reason.signal, "SIGPIPE");
  assert.deepEqual(after, [["SIGHUP", 1]]);
  piped.release();
});

test("a signal listenForStop is told not to hear is still listened for, so it ends nothing", () => {
  const signals = new EventEmitter();
  let harness = true;
  const stop = listenForStop({ signals, streams: [], heard: (signal) => !(harness && signal === "SIGINT") });
  signals.emit("SIGINT", "SIGINT");
  assert.equal(stop.signal.aborted, false);
  assert.equal(signals.listenerCount("SIGINT"), 1);
  harness = false;
  signals.emit("SIGINT", "SIGINT");
  assert.equal(stop.signal.reason.signal, "SIGINT");
  stop.release();
});

test("a standard stream that cannot be written is a stop, named by the signal the system sends with the failure", () => {
  const pipe = new EventEmitter();
  const terminal = new EventEmitter();
  const toPipe = listenForStop({ signals: new EventEmitter(), streams: [pipe, terminal] });
  pipe.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  assert.equal(toPipe.signal.reason.signal, "SIGPIPE");
  assert.equal(toPipe.signal.reason.exitCode, 141);
  toPipe.release();

  const toTerminal = listenForStop({ signals: new EventEmitter(), streams: [pipe, terminal] });
  const hungUp = Object.assign(new Error("write EIO"), { code: "EIO" });
  terminal.emit("error", hungUp);
  assert.equal(toTerminal.signal.reason.signal, null);
  assert.equal(toTerminal.signal.reason.exitCode, 1);
  assert.equal(toTerminal.signal.reason.cause, hungUp);
  toTerminal.release();
});

test("release stops listening, to every signal and stream, once", () => {
  const signals = new EventEmitter();
  const streams = [new EventEmitter(), new EventEmitter()];
  const stop = listenForStop({ signals, streams });
  assert.deepEqual(STOP_SIGNALS.map((signal) => signals.listenerCount(signal)), STOP_SIGNALS.map(() => 1));
  assert.deepEqual(streams.map((stream) => stream.listenerCount("error")), [1, 1]);
  stop.release();
  stop.release();
  assert.deepEqual(STOP_SIGNALS.map((signal) => signals.listenerCount(signal)), STOP_SIGNALS.map(() => 0));
  assert.deepEqual(streams.map((stream) => stream.listenerCount("error")), [0, 0]);
});

test("a process whose output nobody reads any more stops, instead of crashing at the write", async (t) => {
  // Node ends a process at a failed write to a stream with no listener for
  // the failure. One that listens for a stop is told to stop instead, and
  // ends as it chooses: here, with the stop's status.
  const program = `
    const { listenForStop } = await import(${JSON.stringify(MODULE)});
    const stop = listenForStop();
    const timer = setInterval(() => process.stdout.write("line\\n"), 10);
    stop.signal.addEventListener("abort", () => {
      clearInterval(timer);
      stop.release();
      process.exitCode = stop.signal.reason.exitCode;
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", program], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
  const over = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (status, signal) => resolve({ status, signal }));
  });
  // Once it has written, nobody reads what it writes.
  await new Promise((resolve) => child.stdout.once("data", resolve));
  child.stdout.destroy();
  const late = new Promise((resolve) => {
    const timer = setTimeout(() => resolve("still running 30 seconds after its reader went"), 30_000);
    t.after(() => clearTimeout(timer));
  });
  assert.deepEqual(await Promise.race([over, late]), { status: 141, signal: null }, stderr);
  assert.equal(stderr, "");
});
