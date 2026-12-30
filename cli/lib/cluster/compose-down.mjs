// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/compose-down.mjs — `cloister cluster down`: take down what
// runs of a compose cluster.
//
// Compose takes down what its file names. A bundle that has left cluster.toml
// is not in the file generated since, so compose would leave its container
// running, and the networks it is on. `down` removes what the file names no
// more itself, as `up` does (compose-containers.mjs, ADR-0071): the containers
// before compose is run, and the networks after it.

import { spawn as nodeSpawn } from "node:child_process";
import { readFileSync } from "node:fs";

import { signalStatus } from "../stop-signals.mjs";
import { projectContainers, removeUndeclared, removeUndeclaredNetworks } from "./compose-containers.mjs";
import { withoutSecrets } from "./compose-file.mjs";
import { composeArgs, composeNames, engineExec, engineFor } from "./compose-up.mjs";

/** What `down` sets each variable the compose file requires to: compose reads it, and nothing uses it. */
export const NOT_READ_BY_DOWN = "not read by cloister cluster down";

/**
 * Take the cluster down, and its volumes with it only when `destroy` says so:
 * a `down` that silently destroyed DO SQLite state would be an unrecoverable
 * action behind a routine-looking verb.
 *
 * Compose reads the whole file before it takes anything down, and refuses
 * while a variable the file requires is unset or empty: the variable of a
 * secret the gateway's host reads (emit-compose.mjs, ADR-0074 §4). Taking the
 * cluster down starts nothing, so compose is given no secret for it: each such
 * variable is set to a text that says so, and what compose builds from the
 * file does not depend on it (`requiredVariables`).
 *
 * What the file names no more is not looked for where the file names no
 * project, as none cloister writes does (ADR-0078 §7): compose chooses the
 * project then. A container that cannot be removed does not keep compose from
 * taking down the rest.
 *
 * @param {{root: string, file: string, compose: string[], destroy: boolean}} cluster
 * @param {{log: (line: string) => void, errLog: (line: string) => void, env: Record<string, string | undefined>, spawn?: Function, exec?: Function}} deps
 * @returns {Promise<number>} compose's status, 128 plus the number of the
 *   signal that ended it, or 1 when compose was not run, or took its part down
 *   and a container of a service the file names no more is left
 */
export async function composeDown({ root, file, compose, destroy }, { log, errLog, env, spawn = nodeSpawn, exec = engineExec }) {
  let quiet, named;
  try {
    const text = readFileSync(file, "utf8");
    quiet = withoutSecrets(text, env, NOT_READ_BY_DOWN);
    named = composeNames(text);
  } catch (error) {
    errLog(`cloister cluster down: ${error.message}`);
    return 1;
  }
  const { project, services, networks } = named;
  const asked = { exec, engine: engineFor(compose, env), project, command: /** @type {const} */ ("down"), log };
  const last = project === null ? null : await projectContainers(asked);
  const { rows, failures } = last === null || "refusal" in last
    ? { rows: null, failures: last === null ? [] : [last.refusal] }
    : await removeUndeclared(last.rows, services, asked);
  for (const failure of failures) errLog(`cloister cluster down: ${failure}`);

  const args = [...composeArgs(project, file), "down", ...(destroy ? ["-v"] : [])];
  log(`cloister cluster down: ${[...compose, ...args].join(" ")}`);
  if (!destroy) log("  (volumes preserved — pass --destroy to remove them too)");
  if (quiet.required.length > 0) {
    log(`  (compose is given no secret to take the cluster down: ${quiet.required.join(", ")} set to ${JSON.stringify(NOT_READ_BY_DOWN)})`);
  }
  const status = await new Promise((resolve) => {
    const child = spawn(compose[0], [...compose.slice(1), ...args], { cwd: root, stdio: "inherit", env: quiet.env });
    child.on("error", (error) => { errLog(`cloister cluster down: ${error.message}`); resolve(1); });
    // A compose that a signal ended is reported as a shell reports it.
    child.on("close", (code, signal) => resolve(code ?? (signal ? signalStatus(signal) : 1)));
  });
  if (rows !== null) await removeUndeclaredNetworks(rows, networks, asked);
  return status === 0 && failures.length > 0 ? 1 : status;
}
