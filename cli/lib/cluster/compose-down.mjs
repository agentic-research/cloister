// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/compose-down.mjs — `cloister cluster down`: take down what
// runs of a compose cluster.
//
// Compose takes down what its file names, of what it made. A bundle that has
// left cluster.toml is not in the file generated since, and another compose may
// have started the cluster, so compose would leave containers running, and the
// networks they are on. `down` removes those itself, as `up` does
// (compose-containers.mjs, ADR-0071): the containers before compose is run, and
// the networks after it.
//
// `down` runs whatever compose it is given, where `up` starts a cluster with
// Docker Compose alone (ADR-0009). Another may find nothing of what Docker
// Compose made, and end 0, so `down` asks the engine what is left (`notDown`).

import { spawn as nodeSpawn } from "node:child_process";
import { readFileSync } from "node:fs";

import { signalStatus } from "../stop-signals.mjs";
import { projectContainers, removeNetworks, removeStrays, servicesLeft, strayNetworks } from "./compose-containers.mjs";
import { withoutSecrets } from "./compose-file.mjs";
import { composeArgs, composeNames, composeProblem, engineExec, engineFor } from "./compose-up.mjs";

/** What `down` sets each variable the compose file requires to: compose reads it, and nothing uses it. */
export const NOT_READ_BY_DOWN = "not read by cloister cluster down";

/**
 * Why the cluster is not down, though compose ended 0; nothing when it is.
 *
 * @param {string[]} services the names of the file's services
 * @param {{compose: string[], root: string, env: Record<string, string | undefined>}} run
 * @param {{exec: Function, engine: string, project: string}} asked
 * @returns {Promise<string[]>}
 */
async function notDown(services, { compose, root, env }, asked) {
  const now = await projectContainers(asked);
  if ("refusal" in now) return [now.refusal];
  const left = servicesLeft(now.rows, services);
  if (left.length === 0) return [];
  const problem = composeProblem(compose.join(" "), await asked.exec(compose[0], [...compose.slice(1), "version"], { cwd: root, env }));
  return [`compose ended 0, and left the containers Docker Compose made of ${left.join(", ")}`, ...(problem === null ? [] : [problem])];
}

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
 * A container that cannot be removed does not keep compose from taking down
 * the rest. Where compose chooses the project (`composeNames`), the engine is
 * asked nothing, and compose is given the file alone.
 *
 * @param {{root: string, file: string, compose: string[], destroy: boolean}} cluster
 * @param {{log: (line: string) => void, errLog: (line: string) => void, env: Record<string, string | undefined>, spawn?: Function, exec?: Function}} deps
 * @returns {Promise<number>} compose's status, 128 plus the number of the
 *   signal that ended it, or 1 when compose was not run, or ended 0 and a
 *   container of the cluster's is left, or may be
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
    : await removeStrays(last.rows, services, asked);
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
  if (rows !== null) await removeNetworks(await strayNetworks(rows, networks, asked), asked);
  if (status !== 0) return status;
  const left = rows === null ? [] : await notDown(services, { compose, root, env: quiet.env }, asked);
  for (const failure of left) errLog(`cloister cluster down: ${failure}`);
  return failures.length + left.length > 0 ? 1 : 0;
}
