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

import { CORE_DUMP_SIGNALS, STOP_SIGNALS, signalStatus } from "./stop-signals.mjs";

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
 * when `stop` is aborted. It reads nothing, unless `stdin` is a descriptor
 * open here, which it is given as its standard input. Its output is dropped
 * and its standard error is the command's, unless `stdout` and `stderr` say
 * where each goes. `spawn` starts it: node:child_process's, or what stands in
 * for it in a test.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{spawn: Function, cwd?: string, env?: Record<string, string | undefined>,
 *          stdin?: number, stdout?: Sink, stderr?: Sink, stop?: AbortSignal,
 *          graceMs?: number}} options
 * @returns {Promise<{status: number | null, signal: string | null, stdout: string, stderr: string}>}
 *   with the text of each stream that was captured, and "" for one that was not
 * @throws the stop's reason when `stop` is aborted, once the group has ended or
 *   has been killed; and the error the system gives when the program cannot be
 *   started
 */
export async function runInGroup(command, args, {
  spawn, cwd, env, stdin, stdout = "ignore", stderr = "inherit", stop, graceMs,
}) {
  if (typeof spawn !== "function") throw new TypeError("runInGroup: spawn must be the function that starts a process");
  stop?.throwIfAborted();
  /** @param {Sink} sink */
  const stdio = (sink) => (sink === "ignore" || sink === "inherit" ? sink : "pipe");
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: [stdin ?? "ignore", stdio(stdout), stdio(stderr)],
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
 * The first signal each source of signals sent that a `listenForStop`
 * listening there heard: what the process ends by (`endWith`).
 *
 * @type {WeakMap<object, string>}
 */
const firstStopSignal = new WeakMap();

/**
 * The first signal that asked a command to stop, as a `listenForStop`
 * listening on `signals` heard it, or null when none has: a stream that could
 * not be written sends no signal, and a signal `heard` declined asked for
 * nothing.
 *
 * @param {object} [signals]
 * @returns {string | null}
 */
export function stopSignalHeard(signals = process) {
  return firstStopSignal.get(signals) ?? null;
}

/**
 * @typedef {object} ProcessLike  This process, or what stands in for it in a test.
 * @property {number} pid
 * @property {number | string | null | undefined} exitCode
 * @property {(event: "exit", listener: (code: number) => void) => unknown} once
 * @property {(event: string) => unknown} removeAllListeners
 * @property {(pid: number, signal: string) => unknown} kill
 * @property {(status?: number) => void} exit
 * @property {OutputLike} stdout
 * @property {OutputLike} stderr
 */

/**
 * @typedef {object} OutputLike  A standard stream a process writes, or what stands in for one in a test.
 * @property {(chunk: string, done?: () => void) => unknown} write
 * @property {(event: "error", listener: (error: {code?: string, message?: string}) => void) => unknown} on
 * @property {(event: "error") => number} listenerCount
 */

/**
 * End this process with `status`, or by the signal that stopped it.
 *
 * A process that stopped for a signal it heard, and ends with that signal's
 * status (`signalStatus`), ends by the signal, as a program with no handler
 * for it does, so whoever waits for it reads the stop: bash, running a
 * script, ends the script where Ctrl-C ended the command it waited for, and
 * runs on past one that exited 130; systemd counts a service SIGTERM ended
 * as a clean exit, and one that exited 143 as a failure. Any other status is
 * the one it exits with: 1 for a stop it could not complete, and 141 for
 * output nobody reads, since Node ignores SIGPIPE.
 *
 * It ends by a signal only where that writes no core of its own, as GNU
 * timeout does, which relays a signal once it has turned its core dumps off
 * and exits with the status where it cannot. Node cannot, so a process that
 * SIGQUIT stopped (CORE_DUMP_SIGNALS) exits with 131: a core of a command
 * that stopped as it was asked would report a crash that did not happen.
 *
 * It ends by the signal when it exits, so what it wrote is written first: the
 * signal's listeners are removed, which gives the signal its default action
 * back, and the process sends it to itself, from an `exit` listener, so one
 * added after this call does not run. A status set later decides: a process
 * that exits with another ends with that one. Node resets its standard
 * streams when it exits, and before SIGINT or SIGTERM ends it while nothing
 * listens for them; a process that listened cannot ask it to, so a pipe it
 * shared with its caller is left in non-blocking mode, as Node leaves one
 * when SIGHUP or SIGKILL ends it. A terminal is not: libuv opens one afresh
 * rather than share it.
 *
 * With `now` it exits once what it wrote to its standard streams is written,
 * whatever else it holds open; without, once nothing is left for it to do.
 *
 * @param {number} status
 * @param {{proc?: ProcessLike, signal?: string | null, now?: boolean}} [options]
 *   `signal`: the stop signal it heard, by default the first `listenForStop`
 *   heard (`stopSignalHeard`)
 */
export function endWith(status, { proc = process, signal = stopSignalHeard(proc), now = false } = {}) {
  proc.exitCode = status;
  if (
    signal !== null &&
    STOP_SIGNALS.includes(signal) &&
    !CORE_DUMP_SIGNALS.includes(signal) &&
    signalStatus(signal) === status
  ) {
    proc.once("exit", (code) => {
      if (code !== status) return;
      proc.removeAllListeners(signal);
      proc.kill(proc.pid, signal);
    });
  }
  // A write to a pipe can be pending, and `exit` drops what is.
  if (now) proc.stdout.write("", () => proc.stderr.write("", () => proc.exit()));
}

/**
 * End this process once one of its standard streams cannot be written and
 * nothing else in it hears that.
 *
 * A command with something to stop hears the failure itself (`listenForStop`)
 * and ends when it has stopped it. Any other has nothing to do but end, as a
 * program that does not handle SIGPIPE does: once the reader of
 * `cloister cluster graph | head` has gone, it ends with that signal's status
 * and says nothing. Where the stream fails for another reason, a full disk
 * among them, it says why. Node would end it at the write with a stack trace.
 *
 * It ends once what it wrote to its other stream is written, and with that
 * status whatever the command returns meanwhile. Each entry of the CLI calls
 * this before it runs a command: bin/cloister.mjs, and the one-file build's
 * (gen/bundle.mjs).
 *
 * @param {{proc?: ProcessLike}} [options]
 */
export function endOnFailedOutput({ proc = process } = {}) {
  let ending = false;
  for (const stream of [proc.stdout, proc.stderr]) {
    stream.on("error", (error) => {
      if (ending || stream.listenerCount("error") > 1) return;
      ending = true;
      const stop = new StopRequested(signalOf(error), { cause: error });
      const said = stop.signal === null ? `cloister: ${stopHeard(stop)}\n` : "";
      proc.stdout.write("", () => proc.stderr.write(said, () => proc.exit(stop.exitCode)));
    });
  }
}

/** The signal the system sends with a write that fails for `error`, or null where it sends none. */
const signalOf = (/** @type {{code?: string}} */ error) => (error?.code === "EPIPE" ? "SIGPIPE" : null);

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
      if (!firstStopSignal.has(signals)) firstStopSignal.set(signals, signal);
      if (controller.signal.aborted) onSignalAgain(signal, signalsHeard);
      else ask(new StopRequested(signal));
    },
  ]));
  /** @param {{code?: string}} error */
  const onStreamError = (error) => {
    ask(new StopRequested(signalOf(error), { cause: error }));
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
