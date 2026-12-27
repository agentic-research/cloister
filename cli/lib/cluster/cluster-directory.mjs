// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A cluster directory: the one a command is asked of, `--dir`'s or else the
// current one. A person writes its cluster.toml, and `cloister cluster
// resolve` writes the cluster.lock.toml beside it.
//
// A command finds the two by the functions here, which take the directory and
// have none of their own to fall back on (ADR-0026, amended twice 2026-12-27).
// `add`, `artifacts pull` and `runtime plan` each had one, the checkout the CLI
// runs from, so in a scaffolded cluster `artifacts pull` pulled the images of
// the checkout's lock and `add` wrote the checkout's cluster.toml.
// cli/test/cluster/cluster-directory.test.mjs runs every command that takes a
// cluster directory in an empty one, and holds the CLI's modules to these
// functions.
//
// The lock is read through ./cluster-lock.mjs, which holds it to the
// cluster.toml beside it (`readResolvedCluster`).

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { parseTomlToCluster } from "./toml-to-cluster.mjs";

/**
 * A command was asked of a directory that holds no cluster.toml. It was called
 * wrongly, so it ends with 2.
 */
export class NoClusterError extends Error {}

/**
 * The directory, made absolute, and the paths of its two files.
 *
 * @param {string} dir
 * @returns {{root: string, toml: string, lock: string}}
 */
export function clusterFiles(dir) {
  const root = resolve(dir);
  return { root, toml: join(root, "cluster.toml"), lock: join(root, "cluster.lock.toml") };
}

/**
 * The text of the directory's cluster.toml. Throws a NoClusterError when
 * there is none.
 *
 * @param {string} dir
 * @returns {string}
 */
export function clusterText(dir) {
  const { root, toml } = clusterFiles(dir);
  if (!existsSync(toml)) throw new NoClusterError(`there is no cluster.toml in ${root}. --dir names the cluster's directory`);
  return readFileSync(toml, "utf8");
}

/**
 * The cluster the directory's cluster.toml declares, as the parser reads it.
 * What the parser refuses is refused by the file's path.
 *
 * @param {string} dir
 * @returns {Promise<object>}
 */
export async function readCluster(dir) {
  const text = clusterText(dir);
  try {
    return await parseTomlToCluster(text);
  } catch (error) {
    throw new Error(`${clusterFiles(dir).toml}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
