#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

import { resolve } from "node:path";

import { bootstrapLocalDev as defaultBootstrapLocalDev } from "../lib/dev/bootstrap.mjs";
import { startLocalRouter as defaultStartLocalRouter } from "../lib/dev/router.mjs";
import { ensureWorkerArtifacts as defaultEnsureWorkerArtifacts } from "../lib/dev/worker-artifacts.mjs";
import { checkoutProblem } from "../lib/dev/checkout.mjs";
import { runNodeTests as defaultRunNodeTests } from "../lib/dev/test-runner.mjs";
import { helpFor } from "../help.mjs";
import { FlagsError, parseFlags } from "../lib/flags.mjs";
import { commandFor } from "../surface.mjs";

export class DevUsageError extends Error {}

const SUBCOMMANDS = ["bootstrap", "serve", "test", "wasm"];

/**
 * A dev command's arguments, parsed from its declaration (cli/surface.mjs,
 * ADR-0077 Part 3): what `--help` lists is what it accepts.
 */
function parse(argv) {
  const [subcommand, ...rest] = argv;
  if (subcommand === undefined) return { subcommand: null, root: process.cwd() };
  if (!SUBCOMMANDS.includes(subcommand)) {
    throw new DevUsageError(`unknown dev command ${JSON.stringify(subcommand)}`);
  }
  let flags;
  try {
    flags = parseFlags(`dev ${subcommand}`, rest);
  } catch (error) {
    if (error instanceof FlagsError) throw new DevUsageError(error.message);
    throw error;
  }
  return { subcommand, root: resolve(flags.dir ?? ".") };
}

export function waitForChild(child) {
  return new Promise((resolveExit, reject) => {
    const signals = ["SIGINT", "SIGTERM"];
    const forward = (signal) => {
      try {
        if (typeof child.pid === "number") process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch { /* child already exited */ }
    };
    for (const signal of signals) process.once(signal, forward);
    const cleanup = () => {
      for (const signal of signals) process.removeListener(signal, forward);
    };
    child.once("error", (error) => { cleanup(); reject(error); });
    child.once("exit", (code, signal) => {
      cleanup();
      resolveExit(signal ? 1 : (code ?? 1));
    });
  });
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? console.log;
  const errLog = deps.errLog ?? console.error;
  // Help is the declaration's (cli/help.mjs), however main is reached.
  const help = helpFor(["dev", ...argv]);
  if (help !== undefined) {
    log(help);
    return 0;
  }
  let args;
  try {
    args = parse(argv);
  } catch (error) {
    if (!(error instanceof DevUsageError)) throw error;
    errLog(`cloister dev: ${error.message}`);
    return 2;
  }
  if (!args.subcommand) {
    // `cloister dev` names no dev command: say which there are.
    errLog(helpFor(["dev", "--help"]));
    return 2;
  }

  try {
    // Each dev command works on a checkout, as its declaration says: in a
    // cluster directory bootstrap wrote an .env.local nothing there reads.
    if (commandFor(["dev", args.subcommand])?.worksIn === "checkout") {
      const problem = checkoutProblem(args.root);
      if (problem) {
        errLog(
          `cloister dev ${args.subcommand}: ${problem}.\n` +
          "  `cloister dev` works on a Cloister checkout (--dir, by default the current directory).\n" +
          "  A cluster directory runs with `cloister cluster up`.",
        );
        return 2;
      }
    }
    if (args.subcommand === "bootstrap") {
      await (deps.bootstrapLocalDev ?? defaultBootstrapLocalDev)({
        root: args.root,
        env: deps.env ?? process.env,
        log,
      });
      return 0;
    }
    if (args.subcommand === "test") {
      // Awaited here: an error the run ends with is this command's to report.
      return await (deps.runNodeTests ?? defaultRunNodeTests)({
        root: args.root,
        env: deps.env ?? process.env,
      });
    }
    if (args.subcommand === "wasm") {
      await (deps.ensureWorkerArtifacts ?? defaultEnsureWorkerArtifacts)({
        root: args.root,
        env: deps.env ?? process.env,
        log: errLog,
      });
      return 0;
    }
    await (deps.ensureWorkerArtifacts ?? defaultEnsureWorkerArtifacts)({
      root: args.root,
      env: deps.env ?? process.env,
      log: errLog,
    });
    const child = (deps.startLocalRouter ?? defaultStartLocalRouter)({
      root: args.root,
      env: deps.env ?? process.env,
    });
    return await (deps.waitForChild ?? waitForChild)(child);
  } catch (error) {
    errLog(`cloister dev: ${error.message}`);
    return 1;
  }
}
