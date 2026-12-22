// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What a command starts, and how it stops it.
 *
 * A command gives each process it starts and does not wait on in a call a
 * process group of its own (`detached: true`), so a signal from the terminal
 * reaches the command alone, which decides what becomes of it, and stops the
 * whole group: the process it started and what that one started. It hears
 * every signal that asks it to stop (STOP_SIGNALS, ./stop-signals.mjs) from
 * before it starts anything until what it started has ended, and waits for
 * each process without blocking: a Node process hears no signal inside a
 * synchronous call, and a signal it has no listener for ends it at once, with
 * what it started left running. `cloister run`, `cloister dev`, `cloister
 * cluster up`'s compose run (./cluster/compose-up.mjs) and a run of the Node
 * tests stop what they start here, and so does the dev launcher
 * (dev/cluster-dev.mjs).
 *
 * It starts nothing itself: `runInGroup` is given the function that starts a
 * process, so the module that imports node:child_process is the one that
 * starts processes, which lint:runtime-processes reads.
 */

import { STOP_SIGNALS, signalStatus } from "./stop-signals.mjs";

/** How long a process group is given to end after SIGTERM, before SIGKILL. */
export const STOP_GRACE_MS = 5_000;

/**
 * A stop a command was asked for: by a signal, or by a standard stream it can
 * no longer write. A failed write is named by the signal the system sends with
 * it, where it sends one: write(2) sends SIGPIPE with every EPIPE, which Node
 * ignores so that the write can fail instead.
 */
export class StopRequested extends Error {
  /**
   * @param {string | null} signal  the signal that asked, or that the system
   *   sends with the failure that asked; null for a failure it sends none with
   * @param {{cause?: unknown}} [options]
   */
  constructor(signal, options) {
    super(signal ? `stopped by ${signal}` : "stopped: a standard stream could not be written", options);
    this.name = "StopRequested";
    this.signal = signal;
    /** The status a command that stops for it ends with. */
    this.exitCode = signal ? signalStatus(signal) : 1;
  }
}

/**
 * What asked a command to stop, as the command says it: the signal, or that
 * its output cannot be written, and why.
 *
 * @param {StopRequested} stop
 */
export function stopHeard(stop) {
  const cause = /** @type {{code?: string, message?: string} | undefined} */ (stop.cause);
  return cause ? `output cannot be written (${cause.code ?? cause.message})` : String(stop.signal);
}

/**
 * @typedef {object} ChildLike  A started process, or what stands in for one in a test.
 * @property {number} [pid]
 * @property {number | null} [exitCode]
 * @property {string | null} [signalCode]
 * @property {(signal?: string) => boolean} kill
 * @property {(event: "exit", listener: () => void) => unknown} once
 * @property {(event: "exit", listener: () => void) => unknown} off
 */

/**
 * Whether `child` has ended and been reaped. Until then its id is its
 * group's; once it has been reaped the id names nothing this command started,
 * and may come to name another program's group.
 *
 * @param {ChildLike} child
 */
export function hasEnded(child) {
  return typeof child.exitCode === "number" || typeof child.signalCode === "string";
}

/**
 * Whether `child` is still running as this command's child: started, and not
 * yet ended.
 *
 * @param {ChildLike | null | undefined} child
 */
export function isRunning(child) {
  return child != null && typeof child.pid === "number" && !hasEnded(child);
}

/**
 * Send `signal` to the process group `child` leads, while it has not been
 * reaped. One the system did not start has no id, and is asked itself, as is
 * what stands in for one in a test.
 *
 * @param {ChildLike} child
 * @param {string} signal
 * @returns {string | null} why the signal could not be sent, or null
 */
export function signalGroup(child, signal) {
  if (hasEnded(child)) return null;
  try {
    if (typeof child.pid === "number") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    // ESRCH: every process of the group has ended, and the leader's exit follows.
    if (/** @type {{code?: string}} */ (error).code !== "ESRCH") {
      return error instanceof Error ? error.message : String(error);
    }
  }
  return null;
}

/**
 * Resolves true once `child` has ended, or never started, or false after `ms`.
 *
 * @param {ChildLike} child
 * @param {number} ms
 * @returns {Promise<boolean>}
 */
export function endedWithin(child, ms) {
  // A child the system could not start has no id, and no exit to wait for.
  if (hasEnded(child) || typeof child.pid !== "number") return Promise.resolve(true);
  return new Promise((done) => {
    const onExit = () => { clearTimeout(timer); done(true); };
    const timer = setTimeout(() => { child.off("exit", onExit); done(false); }, ms);
    child.once("exit", onExit);
  });
}

/**
 * Stop the process group `child` leads, and wait for its leader to end:
 * SIGTERM, then SIGKILL when it has not ended within `graceMs`. SIGTERM is
 * sent before this returns its promise, so a caller can ask several groups at
 * once and then wait for them.
 *
 * @param {ChildLike | null | undefined} child
 * @param {{graceMs?: number}} [options]
 * @returns {Promise<"ended" | "killed" | "running">} how its leader ended: on
 *   its own or after SIGTERM, after SIGKILL, or not within the time allowed
 */
export function stopGroup(child, { graceMs = STOP_GRACE_MS } = {}) {
  if (!child) return Promise.resolve("ended");
  signalGroup(child, "SIGTERM");
  return (async () => {
    if (await endedWithin(child, graceMs)) return "ended";
    signalGroup(child, "SIGKILL");
    return (await endedWithin(child, graceMs)) ? "killed" : "running";
  })();
}

/**
 * Where a standard stream of a program `runInGroup` starts goes: "ignore"
 * drops it, "inherit" makes it the command's own, "capture" returns it, and a
 * function is given its text as it arrives.
 *
 * @typedef {"ignore" | "inherit" | "capture" | ((text: string) => void)} Sink
 */

/**
 * Run a program to its end, in a process group of its own, and stop the group
 * when `stop` is aborted. Its output is dropped and its standard error is the
 * command's, unless `stdout` and `stderr` say where each goes. `spawn` starts
 * it: node:child_process's, or what stands in for it in a test.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{spawn: Function, cwd?: string, env?: Record<string, string | undefined>,
 *          stdout?: Sink, stderr?: Sink, stop?: AbortSignal, graceMs?: number}} options
 * @returns {Promise<{status: number | null, signal: string | null, stdout: string, stderr: string}>}
 *   with the text of each stream that was captured, and "" for one that was not
 * @throws the stop's reason when `stop` is aborted, once the group has ended or
 *   has been killed; and the error the system gives when the program cannot be
 *   started
 */
export async function runInGroup(command, args, {
  spawn, cwd, env, stdout = "ignore", stderr = "inherit", stop, graceMs,
}) {
  if (typeof spawn !== "function") throw new TypeError("runInGroup: spawn must be the function that starts a process");
  stop?.throwIfAborted();
  /** @param {Sink} sink */
  const stdio = (sink) => (sink === "ignore" || sink === "inherit" ? sink : "pipe");
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ["ignore", stdio(stdout), stdio(stderr)],
    detached: true,
  });
  const taken = { stdout: "", stderr: "" };
  for (const [name, sink] of /** @type {const} */ ([["stdout", stdout], ["stderr", stderr]])) {
    const stream = child[name];
    if (!stream || sink === "ignore" || sink === "inherit") continue;
    // Decoded as it arrives, a character split between two reads kept whole.
    stream.setEncoding("utf8");
    stream.on("data", typeof sink === "function" ? sink : (/** @type {string} */ text) => { taken[name] += text; });
  }
  /** @type {Promise<{status: number | null, signal: string | null}>} */
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    // `close`, not `exit`: the output is whole once every stream has closed.
    child.once("close", (/** @type {number | null} */ status, /** @type {string | null} */ signal) => resolve({ status, signal }));
  });
  /** @type {() => void} */
  let onStop = () => {};
  // A stop ends the wait once the group has ended, or has been killed and has
  // not ended within the grace that follows: a process the system cannot end
  // is no reason to wait for ever.
  /** @type {Promise<never>} */
  const stopped = new Promise((_, reject) => {
    onStop = () => { void stopGroup(child, { graceMs }).then(() => reject(stop?.reason)); };
  });
  stop?.addEventListener("abort", onStop, { once: true });
  try {
    const ended = await Promise.race([closed, stopped]);
    stop?.throwIfAborted();
    return { ...ended, ...taken };
  } finally {
    stop?.removeEventListener("abort", onStop);
  }
}

/**
 * @typedef {object} StopListening
 * @property {AbortSignal} signal  Aborted, with a StopRequested as its reason,
 *   by the first request to stop that is heard.
 * @property {() => void} release  Stop listening. Idempotent.
 */

/**
 * Hear a request to stop until `release` is called: a signal that asks a
 * command to stop (STOP_SIGNALS), and a standard stream that can no longer be
 * written. A terminal that hangs up sends SIGHUP, and every write to it after
 * that fails (EIO); a reader that goes away fails every write to the pipe it
 * read (EPIPE). Node ends a process whose stream fails with no listener for
 * the failure, at the write, so a command that said it was stopping would end
 * there, before it had stopped anything. A command that cannot write its
 * output stops (StopRequested).
 *
 * Every stop signal heard after the first request is given to `onSignalAgain`,
 * with the number of stop signals heard so far, this one included. A command
 * that waits for what it stops says what it waits for there, and stops
 * waiting when asked again (ADR-0071 §4). A stream that fails again is no
 * new request: each write to it after the first failure fails too.
 *
 * A signal `heard` declines is listened for all the same, so it does not end
 * the command, and changes nothing.
 *
 * @param {{signals?: {on: Function, off: Function},
 *          streams?: {on: Function, off: Function}[],
 *          heard?: (signal: string) => boolean,
 *          onStop?: (stop: StopRequested) => void,
 *          onSignalAgain?: (signal: string, count: number) => void}} [options]
 * @returns {StopListening}
 */
export function listenForStop({
  signals = process,
  streams = [process.stdout, process.stderr],
  heard = () => true,
  onStop = () => {},
  onSignalAgain = () => {},
} = {}) {
  const controller = new AbortController();
  /** @param {StopRequested} stop */
  const ask = (stop) => {
    if (controller.signal.aborted) return;
    // Said before the abort, whose listeners start stopping at once.
    onStop(stop);
    controller.abort(stop);
  };
  let signalsHeard = 0;
  // One listener for each signal, which names it: what stopped the command is
  // the signal it listened for.
  const onSignals = STOP_SIGNALS.map((signal) => /** @type {const} */ ([
    signal,
    () => {
      if (!heard(signal)) return;
      signalsHeard += 1;
      if (controller.signal.aborted) onSignalAgain(signal, signalsHeard);
      else ask(new StopRequested(signal));
    },
  ]));
  /** @param {{code?: string}} error */
  const onStreamError = (error) => {
    ask(new StopRequested(error?.code === "EPIPE" ? "SIGPIPE" : null, { cause: error }));
  };
  for (const [signal, onSignal] of onSignals) signals.on(signal, onSignal);
  for (const stream of streams) stream.on("error", onStreamError);
  let released = false;
  return {
    signal: controller.signal,
    release() {
      if (released) return;
      released = true;
      for (const [signal, onSignal] of onSignals) signals.off(signal, onSignal);
      for (const stream of streams) stream.off("error", onStreamError);
    },
  };
}
