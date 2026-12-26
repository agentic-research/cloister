#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Product-level Cloister CLI dispatcher. bin/cloister.mjs is the installed
// executable; this module owns command routing and remains importable in tests.

import { main as initMain } from "./commands/init.mjs";
import { main as addMain } from "./commands/add.mjs";
import { main as pullMain } from "./commands/artifacts-pull.mjs";
import { nodePortReader } from "./lib/cluster/emit-k8s.mjs";
import { main as runMain } from "./commands/run.mjs";
/// <reference path="./lib/bundle-globals.d.ts" />
import { commandFor, renderHelp, STANDALONE } from "./surface.mjs";
import { helpFor } from "./help.mjs";
import { GlobalOptionsError, parseGlobalOptions } from "./lib/global-options.mjs";
import { createOutputContext } from "./lib/output.mjs";

function printHelp(log = console.log) {
  // Derived from cli/surface.mjs — the SAME declaration that generates
  // docs/reference/cli.md. This list was hardcoded here, which is how `cloister
  // run` could ship while docs/reference/ had no CLI page at all.
  log(renderHelp());
}

export async function main(argv = process.argv.slice(2), context = {}) {
  const stdout = context.stdout ?? process.stdout;
  const stderr = context.stderr ?? process.stderr;
  const env = context.env ?? process.env;
  let global;
  try {
    global = parseGlobalOptions(argv, env);
  } catch (cause) {
    if (!(cause instanceof GlobalOptionsError)) throw cause;
    stderr.write(`cloister: ${cause.message}\n`);
    return 2;
  }
  const output = createOutputContext({
    stdout,
    stderr,
    env,
    colorMode: global.colorMode,
    json: global.argv[0] === "runtime" && (
      global.argv[1] === "plan" || global.argv.includes("--json")
    ),
  });
  const { log, warn, error } = output;
  const [command, ...rest] = global.argv;
  // Help first, from the declaration, before any command code (cli/help.mjs).
  const help = helpFor(global.argv);
  if (help !== undefined) {
    log(help);
    return 0;
  }
  if (!command) {
    printHelp(log);
    return 0;
  }
  if (globalThis.__CLOISTER_BUNDLE__ === true) {
    // The one-file build (gen/bundle.mjs) carries every command's code, but
    // only the STANDALONE ones work without a checkout. The rest read files
    // that ship beside the source, and would fail on a missing path. Their
    // `--help` was answered above, from the declaration.
    const declared = commandFor(global.argv);
    if (!declared) {
      error(`cloister: unknown command: ${global.argv.join(" ")}`);
      error("");
      printHelp(error);
      return 2;
    }
    if (!declared.standalone) {
      error(`cloister ${declared.name}: this command needs a cloister checkout; the one-file build does not run it.`);
      error(`  It runs: ${STANDALONE.join(", ")}. For the rest: https://github.com/agentic-research/cloister#readme`);
      return 2;
    }
  }
  if (command === "install" || command === "uninstall") {
    const { main: installMain } = await import("./commands/install.mjs");
    return installMain([command, ...rest], {
      log,
      errLog: error,
      env,
    });
  }
  if (command === "run") return runMain(rest, { log, errLog: error, env });
  // A group's main names its commands: it parses each from its declaration,
  // and answers a bare group or an unknown command itself.
  if (command === "dev") {
    const { main: devMain } = await import("./commands/dev.mjs");
    return devMain(rest, { log, errLog: error, env });
  }
  if (command === "init") return initMain(["init", ...rest], { log, errLog: error });
  if (command === "add") return addMain(rest, { log, errLog: error });
  if (command === "artifacts" && rest[0] === "pull") {
    return pullMain(rest.slice(1), {
      log,
      warn,
      error,
      style: output.style,
      input: context.stdin ?? process.stdin,
      output: stdout,
    });
  }
  if (command === "skills") {
    const { main: skillsMain } = await import("./commands/skills.mjs");
    return skillsMain(rest, { output, env });
  }
  if (command === "receipts") {
    const { main: receiptsMain } = await import("./commands/receipts.mjs");
    return receiptsMain(rest, { output, env });
  }
  if (command === "cluster") {
    const { main: clusterMain } = await import("./commands/cluster.mjs");
    return clusterMain(rest, { log, errLog: error, env });
  }
  if (command === "inspect") {
    const { main: inspectMain } = await import("./commands/inspect.mjs");
    return inspectMain(rest, { log, errLog: error });
  }
  if (command === "runtime") {
    const { main: runtimeMain } = await import("./commands/runtime.mjs");
    // The kubernetes driver's reader, for `runtime plan`: the two placements
    // a bridged edge joins meet here, at the root (ADR-0081).
    return runtimeMain(rest, { ...context, log, errLog: error, env, nodePortReader });
  }

  error(`cloister: unknown command: ${global.argv.join(" ")}`);
  error("");
  printHelp(error);
  return 2;
}
