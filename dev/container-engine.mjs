// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/container-engine.mjs — the container engine a check of real containers
// is run against: the one its command line names, or docker.

import { COMPOSE_RUNTIMES } from "../cli/commands/cluster.mjs";

/**
 * One of the engines whose compose `cloister cluster up` runs.
 *
 * @param {string[]} [argv] the check's arguments: the engine's name, or none
 * @returns {{bin: string, args: string[]}} the engine, and what has it run compose
 */
export function engineAsked([name = "docker"] = process.argv.slice(2)) {
  const engine = COMPOSE_RUNTIMES.find(({ bin }) => bin === name);
  if (engine === undefined) throw new Error(`no engine ${JSON.stringify(name)}: cloister starts a cluster with ${COMPOSE_RUNTIMES.map(({ bin }) => bin).join(", ")}`);
  return engine;
}
