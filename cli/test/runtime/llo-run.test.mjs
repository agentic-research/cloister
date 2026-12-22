// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister runtime run` on LLO's execution provider holds its run from its
// start to its release (cli/lib/runtime/llo-run.mjs; ADR-0071, amended
// 2026-12-22). LLO is a script here, and the signals and streams are stand-ins
// the test drives, so no signal reaches the process that runs the tests.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { holdLloRun, runRequestKeys } from "../../lib/runtime/llo-run.mjs";
import { STOP_SIGNALS, signalStatus } from "../../lib/stop-signals.mjs";

const RUN = "run-1";
const KEYS = runRequestKeys(RUN);
const RECEIPT = { marker: "verified-by-test" };
const PRINTED = JSON.stringify({ outputs: [], receipt: RECEIPT });

/**
 * `holdLloRun` against a scripted LLO. `states` are what inspect answers, in
 * turn, the last again once they run out. Every call is recorded by its
 * operation, and a test replaces any of them on `io` before `run`.
 *
 * @param {{states?: string[], startState?: string}} [script]
 */
function scripted({ states = ["succeeded"], startState = "running" } = {}) {
  /** @type {unknown[][]} */
  const calls = [];
  const signals = new EventEmitter();
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  let read = 0;
  /** @type {Record<string, any>} */
  const io = {
    env: {},
    signals,
    streams: [],
    runtimePollMs: 0,
    log: (/** @type {string} */ m) => out.push(m),
    errLog: (/** @type {string} */ m) => err.push(m),
    runLloEnvelope: async (/** @type {string} */ _socket, /** @type {string} */ envelope) => {
      calls.push(["start", envelope]);
      return { runId: RUN, state: startState };
    },
    lloInspect: async (/** @type {string} */ _socket, /** @type {string} */ runId, /** @type {number} */ after) => {
      calls.push(["inspect", runId, after]);
      const state = states[Math.min(read, states.length - 1)];
      read += 1;
      // One event a reading, each later than every one before it.
      return { runId, state, events: [{ sequence: read, runId, state, timestampMs: 0 }] };
    },
    lloCancel: async (/** @type {string} */ _socket, /** @type {string} */ runId, /** @type {string} */ key) => {
      calls.push(["cancel", runId, key]);
      return { runId, state: "cancelled" };
    },
    lloCollect: async (/** @type {string} */ _socket, /** @type {string} */ runId) => {
      calls.push(["collect", runId]);
      return { outputs: [], receipt: RECEIPT };
    },
    lloCleanup: async (/** @type {string} */ _socket, /** @type {string} */ runId, /** @type {string} */ key) => {
      calls.push(["cleanup", runId, key]);
      return { runId, state: "cleaned" };
    },
    verifyExecutionReceipt: async (/** @type {unknown} */ receipt) => {
      calls.push(["verify"]);
      return receipt;
    },
  };
  const ops = () => calls.map((call) => call[0]);
  const run = async () => {
    const status = await holdLloRun("/run/llo.sock", "/tmp/envelope.json", io);
    for (const signal of STOP_SIGNALS) {
      assert.equal(signals.listenerCount(signal), 0, `the ${signal} listener is released`);
    }
    return status;
  };
  return { io, calls, ops, signals, out, err, run, said: () => err.join("\n") };
}

/** The ops a run that ends without a stop asks for, `inspects` reads first. */
const held = (inspects) => ["start", ...Array(inspects).fill("inspect"), "collect", "verify", "cleanup"];

test("a run that succeeds is waited for, however long, then collected, verified, printed and released", async () => {
  const lloRun = scripted({ states: [...Array(40).fill("running"), "succeeded"] });
  // The old wait limit is no option any more: a run is waited for until it ends.
  lloRun.io.runtimeWaitMs = 1;
  lloRun.io.runtimePollMs = 1;
  assert.equal(await lloRun.run(), 0, lloRun.said());
  assert.deepEqual(lloRun.ops(), held(41));
  // Each reading asks only for the events after the last one read.
  assert.deepEqual(
    lloRun.calls.filter((call) => call[0] === "inspect").map((call) => call[2]),
    Array.from({ length: 41 }, (_, read) => read),
  );
  assert.deepEqual(lloRun.calls.at(-1), ["cleanup", RUN, KEYS.cleanup]);
  assert.deepEqual(lloRun.out, [PRINTED]);
  assert.match(lloRun.said(), /^cloister runtime run: run run-1 started$/m);
});

for (const [state, said] of [["failed", "run run-1 failed"], ["cancelled", "run run-1 was cancelled"]]) {
  test(`a run that ${state} ends 1, its receipt printed and the run released`, async () => {
    const lloRun = scripted({ states: [state] });
    assert.equal(await lloRun.run(), 1);
    assert.deepEqual(lloRun.ops(), held(1));
    assert.deepEqual(lloRun.out, [PRINTED]);
    assert.match(lloRun.said(), new RegExp(`cloister runtime run: ${said}$`, "m"));
  });
}

for (const signal of STOP_SIGNALS) {
  test(`${signal} during the wait cancels the run, and the command ends with ${signalStatus(signal)} once the run is released`, async () => {
    const lloRun = scripted({ states: ["running"] });
    const inspect = lloRun.io.lloInspect;
    lloRun.io.lloInspect = async (/** @type {unknown[]} */ ...args) => {
      lloRun.signals.emit(signal);
      return inspect(...args);
    };
    assert.equal(await lloRun.run(), signalStatus(signal), lloRun.said());
    assert.deepEqual(lloRun.ops(), ["start", "inspect", "cancel", "collect", "verify", "cleanup"]);
    assert.deepEqual(lloRun.calls[2], ["cancel", RUN, KEYS.cancel]);
    assert.deepEqual(lloRun.out, [PRINTED]);
    assert.match(lloRun.said(), new RegExp(`${signal}: stopping run run-1`));
    assert.match(lloRun.said(), /run run-1 was cancelled$/m);
  });
}

test("a stop ends the pause between two readings at once", { timeout: 30_000 }, async () => {
  const lloRun = scripted({ states: ["running"] });
  // A pause no test would wait out.
  lloRun.io.runtimePollMs = 3_600_000;
  const inspect = lloRun.io.lloInspect;
  lloRun.io.lloInspect = async (/** @type {unknown[]} */ ...args) => {
    setImmediate(() => lloRun.signals.emit("SIGTERM"));
    return inspect(...args);
  };
  assert.equal(await lloRun.run(), 143, lloRun.said());
  assert.deepEqual(lloRun.ops(), ["start", "inspect", "cancel", "collect", "verify", "cleanup"]);
});

test("a stop asked for before the start is sent starts nothing", async () => {
  const lloRun = scripted();
  lloRun.io.runLloEnvelope = async (/** @type {string} */ _socket, /** @type {string} */ _envelope, /** @type {{stop: AbortSignal}} */ deps) => {
    lloRun.calls.push(["capabilities"]);
    lloRun.signals.emit("SIGINT");
    // What runLloEnvelope does between its capabilities and its start.
    deps.stop.throwIfAborted();
    throw new Error("the start was sent");
  };
  assert.equal(await lloRun.run(), 130, lloRun.said());
  assert.deepEqual(lloRun.ops(), ["capabilities"]);
  assert.match(lloRun.said(), /SIGINT: stopping the run/);
  assert.match(lloRun.said(), /the run was not started$/m);
});

test("a stop heard while LLO answers the start cancels the run it names", async () => {
  const lloRun = scripted();
  const start = lloRun.io.runLloEnvelope;
  lloRun.io.runLloEnvelope = async (/** @type {unknown[]} */ ...args) => {
    const started = await start(...args);
    lloRun.signals.emit("SIGHUP");
    return started;
  };
  assert.equal(await lloRun.run(), 129, lloRun.said());
  assert.deepEqual(lloRun.ops(), ["start", "cancel", "collect", "verify", "cleanup"]);
});

test("a stop that finds the run ended says how it ended, and ends with the stop's status", async () => {
  const lloRun = scripted({ states: ["running"] });
  const inspect = lloRun.io.lloInspect;
  lloRun.io.lloInspect = async (/** @type {unknown[]} */ ...args) => {
    lloRun.signals.emit("SIGINT");
    return inspect(...args);
  };
  // execution/v1: a cancel answers with the run's own end when it had ended.
  lloRun.io.lloCancel = async (/** @type {string} */ _socket, /** @type {string} */ runId, /** @type {string} */ key) => {
    lloRun.calls.push(["cancel", runId, key]);
    return { runId, state: "succeeded" };
  };
  assert.equal(await lloRun.run(), 130);
  assert.deepEqual(lloRun.out, [PRINTED]);
  assert.match(lloRun.said(), /run run-1 had already succeeded$/m);
  assert.equal(lloRun.ops().at(-1), "cleanup");
});

test("the second request says the run is still stopping, and the third stops the wait, naming what is left", async () => {
  const lloRun = scripted({ states: ["running"] });
  const inspect = lloRun.io.lloInspect;
  lloRun.io.lloInspect = async (/** @type {unknown[]} */ ...args) => {
    lloRun.signals.emit("SIGINT");
    return inspect(...args);
  };
  // A cancel LLO never answers, which ends only when the call is given up.
  lloRun.io.lloCancel = (/** @type {string} */ _socket, /** @type {string} */ runId, /** @type {string} */ key, /** @type {{signal: AbortSignal}} */ deps) => {
    lloRun.calls.push(["cancel", runId, key]);
    setImmediate(() => {
      lloRun.signals.emit("SIGINT");
      lloRun.signals.emit("SIGINT");
    });
    return new Promise((_, reject) => {
      deps.signal.addEventListener("abort", () => reject(deps.signal.reason), { once: true });
    });
  };
  assert.equal(await lloRun.run(), 1, lloRun.said());
  assert.deepEqual(lloRun.ops(), ["start", "inspect", "cancel"]);
  assert.match(lloRun.said(), /SIGINT: still stopping run run-1; one more signal stops waiting for it/);
  assert.match(
    lloRun.said(),
    new RegExp(
      "SIGINT: stopped waiting for run run-1: LLO has not answered its cancel\\. " +
        "cloister runtime collect run-1 reads its receipt once it has ended, and " +
        `cloister runtime cleanup run-1 --idempotency-key ${KEYS.cleanup} releases it`,
    ),
  );
});

test("a run cloister can no longer watch is cancelled, released, and ends 1", async () => {
  const lloRun = scripted();
  lloRun.io.lloInspect = async () => {
    lloRun.calls.push(["inspect"]);
    throw new Error("LLO execution socket closed without a response");
  };
  assert.equal(await lloRun.run(), 1);
  assert.deepEqual(lloRun.ops(), ["start", "inspect", "cancel", "collect", "verify", "cleanup"]);
  assert.match(lloRun.said(), /watching run run-1 failed: LLO execution socket closed without a response; cancelling it/);
  assert.deepEqual(lloRun.out, [PRINTED]);
});

test("a cancel that fails says the run may still be running, and how to stop and release it", async () => {
  const lloRun = scripted({ states: ["running"] });
  const inspect = lloRun.io.lloInspect;
  lloRun.io.lloInspect = async (/** @type {unknown[]} */ ...args) => {
    lloRun.signals.emit("SIGTERM");
    return inspect(...args);
  };
  lloRun.io.lloCancel = async () => {
    lloRun.calls.push(["cancel"]);
    throw new Error("unable to connect to LLO execution socket");
  };
  assert.equal(await lloRun.run(), 143);
  assert.deepEqual(lloRun.ops(), ["start", "inspect", "cancel"]);
  assert.match(
    lloRun.said(),
    new RegExp(
      "cancelling run run-1 failed, and it may still be running: unable to connect to LLO execution socket\\. " +
        `cloister runtime cancel run-1 --idempotency-key ${KEYS.cancel} stops it; ` +
        "cloister runtime collect run-1 reads its receipt once it has ended, and " +
        `cloister runtime cleanup run-1 --idempotency-key ${KEYS.cleanup} releases it`,
    ),
  );
});

test("a receipt that does not verify is not printed, and its run is kept for whoever looks", async () => {
  const lloRun = scripted();
  lloRun.io.verifyExecutionReceipt = async () => {
    lloRun.calls.push(["verify"]);
    throw new Error("execution receipt was rejected by the execution receipt verifier");
  };
  assert.equal(await lloRun.run(), 1);
  assert.deepEqual(lloRun.ops(), ["start", "inspect", "collect", "verify"]);
  assert.deepEqual(lloRun.out, []);
  assert.match(lloRun.said(), /run run-1's receipt did not verify: execution receipt was rejected.*; cloister runtime collect run-1 .*cloister runtime cleanup run-1 /);
});

test("a receipt that cannot be collected keeps its run", async () => {
  const lloRun = scripted();
  lloRun.io.lloCollect = async () => {
    lloRun.calls.push(["collect"]);
    throw new Error("run has no schema receipt context");
  };
  assert.equal(await lloRun.run(), 1);
  assert.deepEqual(lloRun.ops(), ["start", "inspect", "collect"]);
  assert.match(lloRun.said(), /collecting run run-1's receipt failed: run has no schema receipt context; cloister runtime collect run-1 /);
});

test("a release that fails is said after the receipt is printed, with the command that releases it", async () => {
  const lloRun = scripted();
  lloRun.io.lloCleanup = async () => {
    lloRun.calls.push(["cleanup"]);
    throw new Error("backend refused");
  };
  assert.equal(await lloRun.run(), 1);
  assert.deepEqual(lloRun.out, [PRINTED]);
  assert.match(lloRun.said(), new RegExp(`releasing run run-1 failed: backend refused; cloister runtime cleanup run-1 --idempotency-key ${KEYS.cleanup} releases it$`, "m"));
  assert.doesNotMatch(lloRun.said(), /runtime collect/);
});

test("a run released elsewhere before its receipt was collected ends 1", async () => {
  const lloRun = scripted({ states: ["cleaned"] });
  assert.equal(await lloRun.run(), 1);
  assert.deepEqual(lloRun.ops(), ["start", "inspect"]);
  assert.match(lloRun.said(), /run run-1 was released \(cleaned\) before its receipt was collected/);
});

test("a cancel answered with a state that is not an end keeps the run", async () => {
  const lloRun = scripted({ states: ["running"] });
  const inspect = lloRun.io.lloInspect;
  lloRun.io.lloInspect = async (/** @type {unknown[]} */ ...args) => {
    lloRun.signals.emit("SIGINT");
    return inspect(...args);
  };
  lloRun.io.lloCancel = async (/** @type {string} */ _socket, /** @type {string} */ runId) => {
    lloRun.calls.push(["cancel"]);
    return { runId, state: "running" };
  };
  assert.equal(await lloRun.run(), 130);
  assert.deepEqual(lloRun.ops(), ["start", "inspect", "cancel"]);
  assert.match(lloRun.said(), /LLO answered the cancel of run run-1 with running, which is not an end/);
});

test("a start LLO refuses ends 1 and cancels nothing", async () => {
  const lloRun = scripted();
  lloRun.io.runLloEnvelope = async () => {
    lloRun.calls.push(["start"]);
    throw new Error("refusing to start: LLO daemon does not advertise cloister/execution/v1/resource-limits version 2");
  };
  assert.equal(await lloRun.run(), 1);
  assert.deepEqual(lloRun.ops(), ["start"]);
  assert.match(lloRun.said(), /cloister runtime run: refusing to start/);
});

test("--stop-on-stdin-eof: standard input closing cancels the run, as SIGTERM does", async () => {
  const lloRun = scripted({ states: ["running"] });
  const stdin = new PassThrough();
  lloRun.io.stopOnStdinEof = true;
  lloRun.io.stdin = stdin;
  const inspect = lloRun.io.lloInspect;
  lloRun.io.lloInspect = async (/** @type {unknown[]} */ ...args) => {
    if (!stdin.writableEnded) stdin.end("anything written is dropped\n");
    return inspect(...args);
  };
  assert.equal(await lloRun.run(), 143, lloRun.said());
  assert.match(lloRun.said(), /standard input closed: stopping run run-1/);
  assert.deepEqual(lloRun.ops(), ["start", "inspect", ...Array(lloRun.ops().length - 6).fill("inspect"), "cancel", "collect", "verify", "cleanup"]);
  assert.equal(stdin.listenerCount("end"), 0);
});

test("standard input is not read without --stop-on-stdin-eof", async () => {
  const lloRun = scripted();
  const stdin = new PassThrough();
  lloRun.io.stdin = stdin;
  stdin.end();
  assert.equal(await lloRun.run(), 0);
  assert.equal(stdin.listenerCount("end"), 0);
  assert.doesNotMatch(lloRun.said(), /standard input/);
});

test("an output that cannot be written stops the run, with the status a shell gives SIGPIPE", async () => {
  const lloRun = scripted({ states: ["running"] });
  const stdout = new EventEmitter();
  lloRun.io.streams = [stdout];
  const inspect = lloRun.io.lloInspect;
  lloRun.io.lloInspect = async (/** @type {unknown[]} */ ...args) => {
    stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    return inspect(...args);
  };
  assert.equal(await lloRun.run(), signalStatus("SIGPIPE"));
  assert.match(lloRun.said(), /output cannot be written \(EPIPE\): stopping run run-1/);
  assert.equal(stdout.listenerCount("error"), 0);
});
