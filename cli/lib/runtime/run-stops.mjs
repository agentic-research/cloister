// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * How `cloister runtime run` hears that it is asked to stop its run, on
 * either provider (ADR-0071, amended 2026-12-22): a stop signal, an output it
 * can no longer write (`listenForStop`), and, with `--stop-on-stdin-eof`, its
 * standard input closing, which says that whatever held the other end is
 * gone. What each provider does with a request is its own: the compatibility
 * runtime's host runtime is signalled (`runHostRuntimePlan`), and LLO is asked
 * to cancel the run (`holdLloRun`).
 */

import { StopRequested, listenForStop, stopHeard } from "../child-processes.mjs";

/**
 * @typedef {object} RunStops
 * @property {AbortSignal} signal  Aborted, with the first request as its
 *   reason, by the first request to stop, whatever asked.
 * @property {() => void} release  Stop listening. Idempotent.
 */

/**
 * Hear every request to stop a run until `release` is called, and give each
 * to `onRequest`: the request, how the command says what asked, and how many
 * requests have been heard, this one included, whatever asked each.
 *
 * Standard input closing asks once, as SIGTERM: a stream that has ended does
 * not end again. Its text is read and dropped; nothing is meant to be written
 * there.
 *
 * @param {{signals?: {on: Function, off: Function},
 *          streams?: {on: Function, off: Function}[],
 *          stdin?: {on: Function, off: Function, resume: Function, pause: Function},
 *          onRequest: (stop: StopRequested, why: string, count: number) => void}} options
 * @returns {RunStops}
 */
export function hearRunStops({ signals, streams, stdin, onRequest }) {
  const first = new AbortController();
  let count = 0;
  /** @param {StopRequested} stop @param {string} why */
  const ask = (stop, why) => {
    count += 1;
    onRequest(stop, why, count);
    if (!first.signal.aborted) first.abort(stop);
  };
  const listening = listenForStop({
    signals,
    streams,
    onStop: (stop) => ask(stop, stopHeard(stop)),
    onSignalAgain: (signal) => ask(new StopRequested(signal), signal),
  });
  let closed = false;
  const onClosed = () => {
    if (closed) return;
    closed = true;
    ask(new StopRequested("SIGTERM"), "standard input closed");
  };
  if (stdin) {
    stdin.on("end", onClosed);
    // A standard input that cannot be read is gone as surely as one that has
    // closed.
    stdin.on("error", onClosed);
    stdin.resume();
  }
  let released = false;
  return {
    signal: first.signal,
    release() {
      if (released) return;
      released = true;
      listening.release();
      if (stdin) {
        stdin.off("end", onClosed);
        stdin.off("error", onClosed);
        stdin.pause();
      }
    },
  };
}
