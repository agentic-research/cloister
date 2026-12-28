// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The clusters this checkout ships: its own, and each recipe's, which
// `cloister init` copies into a scaffold. Each is a cluster directory, a
// cluster.toml and what it renders beside it (ADR-0090), and a rail that
// holds what a cluster declares or renders holds it of every one.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { recipeNames } from "../../gen/recipes.mjs";

/**
 * The cluster directories of the checkout at `root`, relative to it: its own,
 * ".", and each recipe's, "recipes/<name>" (`recipeNames`).
 *
 * @param {string} root
 * @returns {string[]}
 */
export function clusterDirectories(root) {
  const recipes = resolve(root, "recipes");
  return [".", ...(existsSync(recipes) ? recipeNames(recipes) : []).map((name) => `recipes/${name}`)];
}

/**
 * The own cluster of the checkout at `root`, as src/generated/cluster.ts holds
 * it. The gate holds that file to cluster.toml (`cluster:ts:check-drift`), and
 * Node strips its types as it imports it. CLUSTER_TS names another file, which
 * a test makes.
 *
 * @param {string} root
 */
export async function loadCluster(root) {
  const file = process.env.CLUSTER_TS ?? resolve(root, "src/generated/cluster.ts");
  if (!existsSync(file)) {
    throw new Error(`cluster source not found at ${file} — run \`task cluster:ts\` (or set CLUSTER_TS to point at a generated cluster.ts)`);
  }
  let cluster;
  try {
    const module = await import(pathToFileURL(file).href);
    cluster = module.cluster;
  } catch (error) {
    throw new Error(`failed to load cluster source from ${file}: ${error.message}`, { cause: error });
  }
  if (!cluster) throw new Error(`${file} does not export 'cluster'`);
  return cluster;
}
