// SPDX-License-Identifier: AGPL-3.0-or-later

import { resolve } from "node:path";

import {
  StopRequested,
  listenForStop as defaultListenForStop,
  stopGroup as defaultStopGroup,
} from "../lib/child-processes.mjs";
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

/**
 * Wait for the router `dev serve` started, which runs in a process group of
 * its own, and stop the group when `stop` is aborted.
 *
 * A stop ends `dev serve` as it ends `cluster up`: with the stop's status once
 * the router's group has ended, and the CLI's root then ends it by the signal
 * (`endWith`, ../lib/child-processes.mjs); with 1 when the group had to be
 * killed, or did not end. A router that ends by itself gives `dev serve` its
 * status, and 1 when a signal ended it.
 *
 * @param {import("../lib/child-processes.mjs").ChildLike & {once(event: "error", listener: (error: Error) => void): unknown}} child
 * @param {{stop?: AbortSignal, stopGroup?: typeof defaultStopGroup, errLog?: (message: string) => void}} [options]
 * @returns {Promise<number>}
 */
export function waitForChild(child, { stop, stopGroup = defaultStopGroup, errLog = console.error } = {}) {
  return new Promise((resolveExit, reject) => {
    let stopping = false;
    const onStop = () => {
      stopping = true;
      const status = stop?.reason instanceof StopRequested ? stop.reason.exitCode : 1;
      void stopGroup(child).then((how) => {
        if (how === "running") errLog(`cloister dev serve: the router (process group ${child.pid}) has not ended after SIGKILL`);
        resolveExit(how === "ended" ? status : 1);
      });
    };
    child.once("error", (error) => {
      stop?.removeEventListener("abort", onStop);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      // Once a stop has been asked for, the stop decides.
      if (stopping) return;
      stop?.removeEventListener("abort", onStop);
      resolveExit(signal ? 1 : (code ?? 1));
    });
    if (stop?.aborted) onStop();
    else stop?.addEventListener("abort", onStop, { once: true });
  });
}

export async function main(argv, deps = {}) {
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
    if (args.subcommand === "test") {
      // Awaited here: an error the run ends with is this command's to report.
      return await (deps.runNodeTests ?? defaultRunNodeTests)({
        root: args.root,
        env: deps.env ?? process.env,
      });
    }
    if (args.subcommand === "serve") {
      // The Worker serves the checkout's rendered declaration, so that is held
      // to its cluster.toml before the Worker's wasm is built (ADR-0090 §4).
      const { declarationDrift } = await import("../lib/cluster/generate.mjs");
      const problem = await declarationDrift(args.root);
      if (problem !== null) {
        errLog(`cloister dev serve: ${problem}`);
        return 1;
      }
    }
    // `bootstrap`, `wasm` and `serve` start processes: each hears a request to
    // stop from before it starts one until every one has ended
    // (cli/lib/child-processes.mjs).
    const listening = (deps.listenForStop ?? defaultListenForStop)({
      onStop: (stop) => errLog(`cloister dev ${args.subcommand}: ${stop.message}; stopping`),
    });
    try {
      if (args.subcommand === "bootstrap") {
        const bootstrapped = await (deps.bootstrapLocalDev ?? defaultBootstrapLocalDev)({
          root: args.root,
          env: deps.env ?? process.env,
          log,
          errLog,
          stop: listening.signal,
        });
        return bootstrapped.status;
      }
      await (deps.ensureWorkerArtifacts ?? defaultEnsureWorkerArtifacts)({
        root: args.root,
        env: deps.env ?? process.env,
        log: errLog,
        stop: listening.signal,
      });
      if (args.subcommand === "wasm") return 0;
      listening.signal.throwIfAborted();
      const child = (deps.startLocalRouter ?? defaultStartLocalRouter)({
        root: args.root,
        env: deps.env ?? process.env,
      });
      return await (deps.waitForChild ?? waitForChild)(child, { stop: listening.signal, errLog });
    } catch (error) {
      // A stop before the router runs ends with the stop's status, so a
      // script can tell a build or a bootstrap it stopped from one that
      // finished.
      if (error instanceof StopRequested) return error.exitCode;
      throw error;
    } finally {
      listening.release();
    }
  } catch (error) {
    errLog(`cloister dev: ${error.message}`);
    return 1;
  }
}
