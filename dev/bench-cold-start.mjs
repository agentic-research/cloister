#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Cold-start cluster boot bench (cloister-e4daae surface 4).
//
// Starts the checkout's gateway, `wrangler dev` run as every launch here runs
// it (ADR-0042), serving what its cluster.toml declares now (ADR-0090 §4), and
// asks http://127.0.0.1:8787/health every 10 ms until the first 200. The time
// from the start to that answer is one sample, and the bench takes five.
//
// A sample is of the server its run started. That server is a tree of
// processes (wrangler, workerd, esbuild), so a run starts it in a process
// group of its own and stops the group before the next run starts. No run
// starts while something holds the port, whose answers would be timed instead.
//
// External probe — workerd cannot measure its own boot from inside.
// This script lives outside vitest because:
//   - vitest pool starts a worker on demand; we can't observe the FIRST
//     boot from inside it
//   - we want to time the user-facing thing (the `task dev` UX), not
//     the embedded miniflare boot
//
// Caveats reported in docs/perf/2026-05-10-cold-start.md.

import { spawn as nodeSpawn } from "node:child_process";
import { request } from "node:http";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { endWith, listenForStop, runInGroup } from "../cli/lib/child-processes.mjs";
import { declarationDrift } from "../cli/lib/cluster/generate.mjs";
import { wranglerBin } from "../cli/lib/dev/wrangler-bin.mjs";
import { checkoutWranglerConfig } from "../cli/lib/dev/wrangler-config.mjs";
import { ENV_FILE_SETTINGS, envFileArgs, localEnvFile } from "../cli/lib/dev/wrangler-env-files.mjs";
import { explorerSettings } from "../cli/lib/dev/wrangler-explorer.mjs";
import { addressInUse } from "../cli/lib/ports.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { wholeAnswer } from "../lint/lib/whole-answer.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const N_RUNS         = 5;
const POLL_INTERVAL_MS = 10;
const POLL_TIMEOUT_MS  = 30_000;
const PORT             = 8787;
// How long a stopped server may go on holding its port: its processes are
// asked to end together, and the one waited for is the first.
const LET_GO_MS        = 5_000;

/** The milliseconds until a request to `/health` at `port` that got a 200, or a rejection once `signal` aborts. */
async function firstAnswer(port, signal) {
  const start = performance.now();
  // Small initial delay; wrangler usually takes a few hundred ms before listening
  await pause(50);
  for (;;) {
    signal.throwIfAborted();
    const elapsed = performance.now() - start;
    if (elapsed > POLL_TIMEOUT_MS) throw new Error(`/health never returned 200 within ${POLL_TIMEOUT_MS}ms`);
    const req = request({ host: "127.0.0.1", port, path: "/health", timeout: 200, agent: false });
    req.on("timeout", () => req.destroy(new Error("no answer in 200 ms")));
    if (await wholeAnswer(req.end()).then(({ status }) => status === 200, () => false)) return elapsed;
    await pause(POLL_INTERVAL_MS);
  }
}

/** Resolves once nothing holds `port`, or rejects when something still does after `ms`. */
async function letGo(port, ms, signal) {
  const deadline = performance.now() + ms;
  for (;;) {
    signal.throwIfAborted();
    const held = await addressInUse(port);
    if (held === null) return;
    if (performance.now() > deadline) throw new Error(`something holds ${held}, and its answers would be timed: stop it first`);
    await pause(50);
  }
}

/**
 * What the bench gives wrangler: dev, named the checkout's wrangler.toml and
 * bound to its .env.local as `task dev` names them (cli/lib/dev/router.mjs),
 * on `port`. What it measures needs no .env.local, so where the checkout holds
 * none wrangler is named an empty file.
 */
export function benchWranglerArgs(checkout = ROOT, port = PORT) {
  return ["dev", "--config", checkoutWranglerConfig(checkout), "--port", String(port), ...envFileArgs([localEnvFile(checkout)])];
}

/**
 * Start a server and time it to the first 200 it gives at `port`. It is
 * stopped, with every process it started, when this settles, and when `stop`
 * aborts.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env: Record<string, string | undefined>, port: number, stop: AbortSignal, spawn?: Function }} run
 */
export async function timeStart(command, args, { cwd, env, port, stop, spawn = nodeSpawn }) {
  const timed = new AbortController();
  const signal = AbortSignal.any([timed.signal, stop]);
  const start = performance.now();
  // Its output is dropped, so the bench's own is clean.
  const server = runInGroup(command, args, { spawn, cwd, env, stderr: "ignore", stop: signal });
  const ended = server.then((end) => {
    throw new Error(`the server ended before it answered, by ${end.signal ?? `status ${end.status}`}`);
  });
  try {
    const firstHealthyMs = await Promise.race([firstAnswer(port, signal), ended]);
    return { totalMs: performance.now() - start, firstHealthyMs };
  } finally {
    timed.abort();
    await server.catch(() => {});
  }
}

function summarize(samples) {
  const sorted = samples.slice().sort((a, b) => a - b);
  const sum = samples.reduce((s, v) => s + v, 0);
  return {
    mean: sum / samples.length,
    min:  sorted[0],
    max:  sorted[sorted.length - 1],
    median: sorted[Math.floor(sorted.length / 2)],
  };
}

/** Take the samples of `checkout`'s gateway and print them, until `stop` aborts. */
export async function bench({ checkout = ROOT, stop, port = PORT, spawn }) {
  const stale = await declarationDrift(checkout);
  if (stale !== null) throw new Error(stale);
  const wrangler = wranglerBin(checkout);
  if (wrangler === null) throw new Error(`wrangler is not installed in ${checkout}: run task install`);
  const env = { ...process.env, ...explorerSettings(process.env), ...ENV_FILE_SETTINGS, NO_COLOR: "1" };

  console.log("");
  console.log("BENCH RESULTS - cold-start cluster boot (cloister-e4daae surface 4)");
  console.log(`N_RUNS=${N_RUNS}, POLL_INTERVAL_MS=${POLL_INTERVAL_MS}, PORT=${port}`);
  console.log(`External probe — \`wrangler dev\`, poll http://127.0.0.1:${port}/health`);
  console.log("");

  const results = [];
  for (let i = 0; i < N_RUNS; i++) {
    await letGo(port, i === 0 ? 0 : LET_GO_MS, stop);
    process.stdout.write(`run ${i + 1}/${N_RUNS} ... `);
    try {
      const r = await timeStart(process.execPath, [wrangler.bin, ...benchWranglerArgs(checkout, port)], { cwd: checkout, env, port, stop, spawn });
      results.push(r);
      process.stdout.write(`first 200 at ${r.firstHealthyMs.toFixed(0)}ms (total ${r.totalMs.toFixed(0)}ms)\n`);
    } catch (e) {
      process.stdout.write(`FAILED: ${e.message}\n`);
      stop.throwIfAborted();
    }
  }

  if (results.length === 0) throw new Error("no run succeeded");

  const firstHealthy = summarize(results.map(r => r.firstHealthyMs));
  const totals       = summarize(results.map(r => r.totalMs));

  console.log("");
  console.log("| Metric | spawn → first 200 (ms) | total wall (ms) |");
  console.log("|---|---:|---:|");
  console.log(`| mean   | ${firstHealthy.mean.toFixed(0)} | ${totals.mean.toFixed(0)} |`);
  console.log(`| median | ${firstHealthy.median.toFixed(0)} | ${totals.median.toFixed(0)} |`);
  console.log(`| min    | ${firstHealthy.min.toFixed(0)}  | ${totals.min.toFixed(0)}  |`);
  console.log(`| max    | ${firstHealthy.max.toFixed(0)}  | ${totals.max.toFixed(0)}  |`);
  console.log("");
  console.log("Per-run breakdown:");
  for (const [i, r] of results.entries()) {
    console.log(`  run ${i + 1}: first 200 at ${r.firstHealthyMs.toFixed(0)}ms`);
  }
}

if (startedAsScript(import.meta)) {
  const { signal } = listenForStop();
  endWith(await bench({ stop: signal }).then(() => 0, (error) => {
    if (!signal.aborted) console.error(`cold-start bench failed: ${error.message}`);
    return 1;
  }));
}
