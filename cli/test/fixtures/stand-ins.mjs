// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Stand-ins for the processes a command starts, for a test of the code that
// starts and stops them. A stand-in's id is a number a real process may have,
// and a signal sent to a process group by that id reaches that process and
// its group, so a test that hands stand-ins to code that signals groups holds
// that code to them (`sendNoSignals`). A test that runs the command itself
// gives it a real program in place of one it starts by its path
// (`nodeProgram`), and reads whether that program still runs (`stillRuns`).
// A test waits on the code it tests for a time it states, on a promise
// (`within`) or on what it can only look at (`eventually`): the run gives a
// test no limit of its own, and code that is wrong may never end. What a
// process says in a file is waited for by what the file holds
// (`writtenObject`), since the file is there first.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";

import { shellWord } from "../../lib/printed-text.mjs";

/**
 * A child process as the code that started it sees one: an id, how it ended,
 * `kill`, which records the signal and ends it when the signal is one of
 * `endsOn`, and `send`, which records a message sent it over an IPC channel.
 * `end` ends it as the system reports an end.
 *
 * @param {{pid?: number, endsOn?: string[]}} [options]
 */
export function standIn({ pid = 4242, endsOn = ["SIGTERM", "SIGKILL"] } = {}) {
  const child = Object.assign(new EventEmitter(), {
    pid: /** @type {number | undefined} */ (pid),
    exitCode: /** @type {number | null} */ (null),
    signalCode: /** @type {string | null} */ (null),
    /** @type {string[]} */
    signals: [],
    /** @type {unknown[]} each message sent it over its IPC channel */
    sent: [],
    /**
     * Records `message`, and calls back as Node does once it has written a
     * message: later, with no error.
     *
     * @param {unknown} message
     * @param {(error: Error | null) => void} [callback]
     */
    send(message, callback) {
      child.sent.push(message);
      if (callback) process.nextTick(callback, null);
      return true;
    },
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

/**
 * Record each signal the test sends through `process.kill` instead of sending
 * it, and fail the test when it sent one: what the code under test signals is
 * a stand-in's id, which may name a real process.
 *
 * @param {import("node:test").TestContext} t
 */
export function sendNoSignals(t) {
  /** @type {unknown[][]} */
  const sent = [];
  t.mock.method(process, "kill", (/** @type {unknown[]} */ ...args) => {
    sent.push(args);
    return true;
  });
  t.after(() => assert.deepEqual(sent, [], "a stand-in's id reached process.kill"));
}

/**
 * Write a program at `path` for a command to start in place of one it finds
 * by its path (COMPOSE_CMD, CLOISTER_HOST_RUNTIME_BIN): it runs the Node
 * script `script` with the arguments it is given, as the process the command
 * started (`exec`), so the id the command knows is the script's.
 *
 * @param {string} path
 * @param {string} script
 * @returns {string} `path`
 */
export function nodeProgram(path, script) {
  writeFileSync(path, `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(script)} "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

/**
 * Whether process `id` still runs, as `ps` lists it. A zombie has ended: it
 * is listed until its parent reaps it, and one whose parent has ended is
 * reaped by whatever adopts it, which in a container may be nothing.
 *
 * @param {number} id
 */
export function stillRuns(id) {
  const listed = spawnSync("ps", ["-o", "stat=", "-p", String(id)], { encoding: "utf8", timeout: 10_000 });
  assert.equal(listed.error, undefined, `ps did not run: ${listed.error}`);
  const state = listed.stdout.trim();
  return state !== "" && !state.startsWith("Z");
}

/**
 * What `promise` settles with, or a rejection that says what `what` says
 * once `ms` have passed with it unsettled.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {() => string} what
 * @param {number} [ms]
 * @returns {Promise<T>}
 */
export async function within(promise, what, ms = 15_000) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<never>} */
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`not settled within ${ms} ms: ${what()}`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What `found()` answers, once it answers something. It is asked again until
 * then, for what tells a test nothing when it happens: a file is written, a
 * line printed, a process ended. A rejection says what `what` says once `ms`
 * have passed without.
 *
 * @template T
 * @param {() => T | Promise<T>} found
 * @param {() => string} what
 * @param {number} [ms]
 * @returns {Promise<T>}
 */
export async function eventually(found, what, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const answer = await found();
    if (answer) return answer;
    if (Date.now() > deadline) throw new Error(`after ${ms} ms: ${what()}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * The object a process writes at `path` as JSON, or null until it has written
 * all of it. A process makes the file and then writes to it, so a file that is
 * there may hold nothing yet. The beginning of an object's JSON is no JSON, so
 * what can be read is all of it.
 *
 * @param {string} path
 * @returns {any}
 */
export function writtenObject(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT" || err instanceof SyntaxError) return null;
    throw err;
  }
}
