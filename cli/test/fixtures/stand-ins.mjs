// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Stand-ins for the processes a command starts, for a test of the code that
// starts and stops them. A stand-in's id is a number a real process may have,
// and a signal sent to a process group by that id reaches that process and
// its group, so a test that hands stand-ins to code that signals groups holds
// that code to them (`sendNoSignals`).

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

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
