#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { GlobalOptionsError, parseGlobalOptions } from "../cli/lib/global-options.mjs";
import { helpFor } from "../cli/help.mjs";
import { endOnFailedOutput, endWith } from "../cli/lib/child-processes.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// `install` runs before node_modules exists, since installing the dependencies
// is its first step. So it goes to install.mjs, which loads with none
// installed, never through cli/index.mjs, which imports them.
async function bootstrapInstall(argv, io) {
  const { main } = await import("../cli/commands/install.mjs");
  return main(["install", ...argv.slice(1)], {
    stdout: io.stdout,
    stderr: io.stderr,
    env: io.env,
    log: (value) => io.stdout.write(`${value}\n`),
    errLog: (value) => io.stderr.write(`${value}\n`),
    root: ROOT,
  });
}

export async function run(argv = process.argv.slice(2), io = process) {
  try {
    // `install` must work before node_modules exists, but global flags may sit
    // before or after the command. Parse with the dependency-free extractor so
    // bootstrap detection does not become a second, narrower CLI grammar.
    let bootstrapArgv;
    try {
      bootstrapArgv = parseGlobalOptions(argv, io.env ?? process.env).argv;
    } catch (cause) {
      if (!(cause instanceof GlobalOptionsError)) throw cause;
      io.stderr.write(`cloister: ${cause.message}\n`);
      return 2;
    }
    // Help answers before anything runs, `install`'s bootstrap included, and
    // needs nothing installed (cli/help.mjs).
    const help = helpFor(bootstrapArgv);
    if (help !== undefined) {
      io.stdout.write(`${help}\n`);
      return 0;
    }
    if (bootstrapArgv[0] === "install") return await bootstrapInstall(bootstrapArgv, io);
    const { main } = await import("../cli/index.mjs");
    return await main(argv, {
      stdout: io.stdout,
      stderr: io.stderr,
      env: io.env,
    });
  } catch (error) {
    io.stderr.write(`cloister: ${error.message}\n`);
    return 2;
  }
}

// A command that stopped for a signal ends by it, once what it wrote is
// written, and one whose output cannot be written ends there
// (cli/lib/child-processes.mjs).
if (startedAsScript(import.meta)) {
  endOnFailedOutput();
  endWith(await run());
}
