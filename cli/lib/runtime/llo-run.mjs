// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `cloister runtime run` on LLO's execution provider
 * (CLOISTER_LLO_CONTROL_SOCKET): start one execution envelope, and hold its
 * run from its start to its release (ADR-0071, amended 2026-12-22).
 *
 * The run is LLO's: cloister starts no process, and asks for the run over
 * LLO's execution socket. It waits for the run to end however long it runs:
 * a run's ceiling is the `wallTimeMs` its grant resolves, and cloister adds
 * none (ADR-0071 §4). When it is asked to stop, or can no longer watch the
 * run, it asks LLO to cancel it. Once the run has ended it collects the run's
 * receipt, verifies it, prints it, and releases the run: collecting is
 * read-only, and LLO leaves releasing a run (`cleanup`) to its caller. A run
 * whose receipt was not printed is kept, and named, for
 * `cloister runtime collect` and `cloister runtime cleanup`.
 */

import { lloCancel, lloCleanup, lloCollect, lloInspect, runLloEnvelope } from "./llo-client.mjs";
import { verifyExecutionReceipt } from "./llo-execution-adapter.mjs";
import { hearRunStops } from "./run-stops.mjs";

/** A run's terminal states: it reaches at most one, and leaves none. */
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);
/** A released run's states: its receipt can no longer be collected. */
const RELEASED = new Set(["cleaning", "cleaned"]);

/**
 * The idempotency keys of the cancel and the cleanup `runtime run` asks LLO
 * for, one of each per run, so a request made again is the same request.
 *
 * @param {string} runId
 */
export const runRequestKeys = (runId) => ({
  cancel: `cloister-runtime-run-cancel-${runId}`,
  cleanup: `cloister-runtime-run-cleanup-${runId}`,
});

/** @param {unknown} cause */
const reason = (cause) => (cause instanceof Error ? cause.message : String(cause));

/**
 * Start the envelope at `envelopePath` on LLO, and hold its run until it is
 * released, or kept and named.
 *
 * - The first request to stop (`hearRunStops`) asks LLO to cancel the run, or
 *   starts none when it comes before the start is sent.
 * - The second says the run is still stopping, and the third stops the wait:
 *   each call to LLO in flight ends, and cloister names the run and what is
 *   left of it.
 *
 * @param {string} socketPath  LLO's execution socket
 * @param {string} envelopePath  the execution envelope: a spec and its grant
 * @param {Record<string, any>} io  the command's own (`errLog`, `log`, `env`,
 *   and what `verifyExecutionReceipt` reads), `stopOnStdinEof`, and what
 *   stands in for LLO's calls, the signals and the streams in a test
 * @returns {Promise<number>} the status: 0 for a run that succeeded and whose
 *   receipt was verified, printed and released; when something asked cloister
 *   to stop, the first request's, whatever the run did then: 128 plus the
 *   signal's number, SIGTERM's for standard input closing and SIGPIPE's for an
 *   output whose reader is gone, and 1 for another output it cannot write; 1
 *   for every other end: a run that failed, or that another caller cancelled,
 *   a start LLO refused, a run cloister could not watch, collect, verify or
 *   release, and a third request to stop
 */
export async function holdLloRun(socketPath, envelopePath, io) {
  const say = (/** @type {string} */ message) => io.errLog(`cloister runtime run: ${message}`);
  const start = io.runLloEnvelope ?? runLloEnvelope;
  const inspect = io.lloInspect ?? lloInspect;
  const collect = io.lloCollect ?? lloCollect;
  const cancel = io.lloCancel ?? lloCancel;
  const cleanup = io.lloCleanup ?? lloCleanup;
  const verify = io.verifyExecutionReceipt ?? verifyExecutionReceipt;
  const pollMs = io.runtimePollMs ?? 100;

  /** @type {string | null} */
  let runId = null;
  /** @type {import("../child-processes.mjs").StopRequested | null} */
  let stopped = null;
  /** How the third request to stop was said: it stops the wait. */
  let gaveUp = /** @type {string | null} */ (null);
  // Aborted by the third request: a call to LLO in flight ends at once, and
  // any made after it ends before it connects.
  const giveUp = new AbortController();
  /** Ends the pause between two readings of the run's state. */
  let wake = () => {};
  const theRun = () => (runId === null ? "the run" : `run ${runId}`);
  const stops = hearRunStops({
    signals: io.signals,
    streams: io.streams,
    stdin: io.stopOnStdinEof ? (io.stdin ?? process.stdin) : undefined,
    onRequest: (stop, why, count) => {
      if (count === 1) {
        stopped = stop;
        say(`${why}: stopping ${theRun()}`);
      } else if (count === 2) {
        say(`${why}: still stopping ${theRun()}; one more signal stops waiting for it`);
      } else if (gaveUp === null) {
        gaveUp = why;
        giveUp.abort(stop);
      }
      wake();
    },
  });
  // The start skips the run once a stop has been asked for (`stop`).
  const calls = { ...io, signal: giveUp.signal, stop: stops.signal };
  /** @param {number} ms */
  const pause = (ms) => new Promise((done) => {
    const timer = setTimeout(() => {
      wake = () => {};
      done(undefined);
    }, ms);
    wake = () => {
      clearTimeout(timer);
      wake = () => {};
      done(undefined);
    };
  });
  // The status of an end that is not the run's own.
  const failed = () => stopped?.exitCode ?? 1;

  let state = "";
  let cancelAsked = false;
  let cancelAnswered = false;
  let printed = false;
  /** What is left to do of a run cloister stops holding, and how. */
  const left = () => {
    const keys = runRequestKeys(/** @type {string} */ (runId));
    const release = `cloister runtime cleanup ${runId} --idempotency-key ${keys.cleanup} releases it`;
    return printed ? release : `cloister runtime collect ${runId} reads its receipt once it has ended, and ${release}`;
  };
  const stoppedWaiting = () => {
    if (runId === null) {
      say(`${gaveUp}: stopped waiting for LLO to answer the start`);
      return 1;
    }
    const where = TERMINAL.has(state) || cancelAnswered
      ? "it is not executing"
      : cancelAsked ? "LLO has not answered its cancel" : "it may still be running";
    say(`${gaveUp}: stopped waiting for run ${runId}: ${where}. ${left()}`);
    return 1;
  };

  try {
    let started;
    try {
      started = await start(socketPath, envelopePath, calls);
    } catch (cause) {
      if (gaveUp !== null) return stoppedWaiting();
      if (stopped !== null && cause === stopped) {
        say("the run was not started");
        return stopped.exitCode;
      }
      say(reason(cause));
      return failed();
    }
    runId = /** @type {string} */ (started.runId);
    const keys = runRequestKeys(runId);
    state = started.state;
    say(`run ${runId} started`);

    const askCancel = async () => {
      cancelAsked = true;
      const reply = await cancel(socketPath, runId, keys.cancel, calls);
      cancelAnswered = true;
      return reply.state;
    };
    const ended = () => TERMINAL.has(state) || RELEASED.has(state);
    // Why cloister could not watch the run, when it could not.
    let lost = /** @type {unknown} */ (null);
    // The sequence of the last event read: each reading asks only for later
    // ones.
    let after = 0;
    try {
      while (!ended() && !cancelAnswered) {
        if (stopped !== null) {
          state = await askCancel();
          continue;
        }
        const reading = await inspect(socketPath, runId, after, calls);
        state = reading.state;
        for (const event of reading.events) after = Math.max(after, event.sequence);
        if (ended() || stopped !== null) continue;
        await pause(pollMs);
        if (gaveUp !== null) return stoppedWaiting();
      }
    } catch (cause) {
      if (gaveUp !== null) return stoppedWaiting();
      if (cancelAsked) {
        say(`cancelling run ${runId} failed, and it may still be running: ${reason(cause)}. ` +
          `cloister runtime cancel ${runId} --idempotency-key ${keys.cancel} stops it; ${left()}`);
        return failed();
      }
      lost = cause;
    }
    if (lost !== null) {
      // Cloister cannot see the run end, so it does not leave it running.
      say(`watching run ${runId} failed: ${reason(lost)}; cancelling it`);
      try {
        state = await askCancel();
      } catch (cause) {
        if (gaveUp !== null) return stoppedWaiting();
        say(`cancelling run ${runId} failed, and it may still be running: ${reason(cause)}. ` +
          `cloister runtime cancel ${runId} --idempotency-key ${keys.cancel} stops it; ${left()}`);
        return failed();
      }
    }
    if (RELEASED.has(state)) {
      say(`run ${runId} was released (${state}) before its receipt was collected`);
      return failed();
    }
    if (!TERMINAL.has(state)) {
      // LLO answers a cancel with the state the run is left in, which is an
      // end (execution/v1's lifecycle).
      say(`LLO answered the cancel of run ${runId} with ${state}, which is not an end; ${left()}`);
      return failed();
    }

    let collected;
    try {
      collected = await collect(socketPath, runId, calls);
    } catch (cause) {
      if (gaveUp !== null) return stoppedWaiting();
      say(`collecting run ${runId}'s receipt failed: ${reason(cause)}; ${left()}`);
      return failed();
    }
    try {
      await verify(collected.receipt, {
        verify: io.verify,
        allowUnverifiedEvidence: io.allowUnverifiedEvidence,
        localFixture: io.localFixture,
        env: io.env,
      });
    } catch (cause) {
      if (gaveUp !== null) return stoppedWaiting();
      // A receipt that does not verify is kept with its run, for whoever looks.
      say(`run ${runId}'s receipt did not verify: ${reason(cause)}; ${left()}`);
      return failed();
    }
    if (gaveUp !== null) return stoppedWaiting();
    io.log(JSON.stringify(collected));
    printed = true;
    try {
      await cleanup(socketPath, runId, keys.cleanup, calls);
    } catch (cause) {
      if (gaveUp !== null) return stoppedWaiting();
      say(`releasing run ${runId} failed: ${reason(cause)}; ${left()}`);
      return failed();
    }

    if (stopped !== null) {
      say(state === "cancelled" ? `run ${runId} was cancelled` : `run ${runId} had already ${state}`);
      return stopped.exitCode;
    }
    if (lost !== null) return 1;
    if (state === "succeeded") return 0;
    say(state === "cancelled" ? `run ${runId} was cancelled` : `run ${runId} ${state}`);
    return 1;
  } finally {
    stops.release();
  }
}
