// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Stand-ins for the processes a command starts, for a test of the code that
// starts and stops them. A stand-in's id is a number a real process may have,
// and a signal sent to a process group by that id reaches that process and
// its group, so a test that hands stand-ins to code that signals groups holds
// that code to them (`sendNoSignals`). A test that runs the command itself
// gives it a real program in place of one it starts by its path
// (`nodeProgram`).

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, writeFileSync } from "node:fs";

import { shellWord } from "../../lib/cluster/k8s-run.mjs";

/**
 * A child process as the code that started it sees one: an id, how it ended,
 * and `kill`, which records the signal and ends it when the signal is one of
 * `endsOn`. `end` ends it as the system reports an end.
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
