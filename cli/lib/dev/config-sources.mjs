// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The check of a checkout's local config sources, which `task config:check`
// and each launch of the gateway's Worker run.
//
// Every launch names the files wrangler dev binds (`./wrangler-env-files.mjs`):
// `.env.local`, and for a harness run the run's own file after it. Named any,
// wrangler reads no `.dev.vars`. One in the checkout is then read by nothing
// cloister starts, and by a `wrangler dev` started by hand, which is named no
// file and binds `.dev.vars` in place of `.env.local`: every value of
// `.env.local` is dropped, the vault's key among them, and the lease gate
// reads no anchor (wrangler 4, `getVarsForDev`; cloister-d2db6d). A harness
// run wrote one until it kept its variables in a directory of its own
// (ADR-0042, amended 2026-12-22), so one left in a checkout holds what a run
// gave the gateway, in custody the harness's key. The check refuses it, and
// names the file and nothing in it.
//
// `wrangler dev` reads `.dev.vars.<env>` in its place only when it is given
// `--env`, and no launcher gives one.
//
// CI-safe: `.dev.vars` is gitignored and absent in CI, so the check is a clean
// no-op there. Its enforcement point is the developer's local launch.

import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startedAsScript } from "../started-as-script.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");

export class ConfigSourceError extends Error {}

/** The file wrangler dev binds when it is named none, which no launcher names. */
export const DEV_VARS = ".dev.vars";

/** @typedef {{existsSync?: (path: string) => boolean}} ConfigIo */

/**
 * What is wrong with a checkout's config sources, each problem naming a file
 * and nothing in it: a `.dev.vars` there.
 *
 * @param {string|URL} [rootDir]
 * @param {ConfigIo} [io]
 * @returns {string[]}
 */
export function configSourceProblems(rootDir = REPO_ROOT, io = {}) {
  const exists = io.existsSync ?? existsSync;
  const root = rootDir instanceof URL ? fileURLToPath(rootDir) : rootDir;
  const devVars = resolve(root, DEV_VARS);
  if (!exists(devVars)) return [];
  return [
    `${devVars} is bound by no launch, which names the files wrangler dev binds, and a wrangler dev ` +
    `started by hand binds it in place of .env.local, whose values it then drops. A harness run wrote ` +
    `one until it kept its variables in a directory of its own, so this one may hold what a run gave ` +
    `the gateway, a key among them. Move a value of your own to .env.local, and remove the file.`,
  ];
}

/** @param {string[]} problems */
function problemReport(problems) {
  return [
    "the local gateway's config sources (cloister-21f273):",
    ...problems.map((problem) => `  ${problem}`),
    "Values are not printed; configuration output must not reveal secrets.",
  ].join("\n");
}

/**
 * Refuse a checkout whose config sources a launch would not read as written.
 *
 * @param {string|URL} [rootDir]
 * @param {ConfigIo} [io]
 * @throws {ConfigSourceError}
 */
export function assertConfigSourcesSafe(rootDir = REPO_ROOT, io = {}) {
  const problems = configSourceProblems(rootDir, io);
  if (problems.length > 0) throw new ConfigSourceError(problemReport(problems));
}

/**
 * @param {string[]} [_argv]
 * @param {{log?:(line:string)=>void, errLog?:(line:string)=>void,
 *          root?:string|URL, io?:ConfigIo}} [deps]
 */
export function main(_argv = [], deps = {}) {
  const log = deps.log ?? console.log;
  const errLog = deps.errLog ?? console.error;
  const problems = configSourceProblems(deps.root ?? REPO_ROOT, deps.io ?? {});
  if (problems.length > 0) {
    errLog(`config:check: FAIL — ${problemReport(problems)}`);
    return 1;
  }
  log("config:check: OK — no .dev.vars in the checkout; each launch names the files wrangler dev binds.");
  return 0;
}

// `task config:check` runs this file. Imported, it does nothing.
if (startedAsScript(import.meta)) {
  process.exit(main(process.argv.slice(2)));
}
