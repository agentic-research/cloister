#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Each recipe's generated files, as its cluster.toml renders them.
//
//   node gen/recipes.mjs [<recipe>...]          write them
//   node gen/recipes.mjs --check [<recipe>...]  fail if one is stale (the gate)
//
// With no recipe named, every recipe. A recipe is a cluster directory:
// `cloister init` copies it into a scaffold, and the scaffold runs the
// cluster.compose.yaml it was given (`cloister cluster up`). So each file a
// recipe ships that its cluster.toml renders is held to that render: canonical
// cluster.toml, gateway/gateway.json and cluster.compose.yaml, written by the
// function `cloister cluster generate` uses, which reads the recipe's own
// cluster.lock.toml when it has one. Before this, nothing held a recipe's
// compose file to its cluster.toml. It was regenerated when someone remembered
// to, by a second path (emit-compose's script entry, now gone), which rendered
// it with this repository's cluster.lock.toml, and read a lockfile it could
// not parse as one with no pins.

import { existsSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { generateClusterArtifacts } from "../cli/lib/cluster/generate.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const RECIPES = resolve(ROOT, "recipes");

/**
 * The recipes under `recipesRoot`: each directory with a cluster.toml, the
 * file every other one a recipe ships is generated from. `cloister init`
 * lists a recipe only once it ships them all (`listRecipes`), so a new recipe
 * starts as a directory with a cluster.toml, and this writes the rest.
 */
export function recipeNames(recipesRoot = RECIPES) {
  return readdirSync(recipesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(recipesRoot, entry.name, "cluster.toml")))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Write each named recipe's generated files under `recipesRoot` (every
 * recipe when none is named), or with `check` only compare. Returns the files
 * that differed, relative to `recipesRoot`; a file the recipe lacks differs.
 */
export async function generateRecipes({ recipesRoot = RECIPES, names = [], check = false, warn = console.warn } = {}) {
  const known = recipeNames(recipesRoot);
  const unknown = names.filter((name) => !known.includes(name));
  if (unknown.length > 0) {
    throw new Error(`not a recipe: ${unknown.join(", ")} (a recipe is a directory with a cluster.toml; they are ${known.join(", ")})`);
  }
  const differed = [];
  for (const name of names.length > 0 ? names : known) {
    // A recipe ships to every operator, so it is rendered from its own files
    // alone: no setting of the machine that renders it (CLOISTER_DO_BIND, a
    // host directory for each state) reaches what it ships.
    const { changed } = await generateClusterArtifacts({ root: resolve(recipesRoot, name), check, env: {}, warn });
    differed.push(...changed.map((file) => relative(recipesRoot, file)));
  }
  return differed;
}

async function main(argv = process.argv.slice(2)) {
  const check = argv.includes("--check");
  const names = argv.filter((arg) => arg !== "--check");
  const flag = names.find((arg) => arg.startsWith("-"));
  if (flag !== undefined) {
    process.stderr.write(`gen-recipes: unknown argument: ${flag} (usage: node gen/recipes.mjs [--check] [<recipe>...])\n`);
    return 2;
  }
  const warn = (message) => process.stderr.write(`gen-recipes: ${message}\n`);
  let differed;
  try {
    differed = await generateRecipes({ names, check, warn });
  } catch (error) {
    process.stderr.write(`gen-recipes: ${error.message}\n`);
    return 2;
  }
  if (check && differed.length > 0) {
    for (const file of differed) process.stderr.write(`gen-recipes: DRIFT — recipes/${file} is not what its cluster.toml renders\n`);
    process.stderr.write("  regenerate: task recipes:generate\n");
    return 1;
  }
  if (check) process.stdout.write("gen-recipes: OK — every recipe's generated files match its cluster.toml\n");
  else if (differed.length === 0) process.stdout.write("gen-recipes: every recipe's generated files are already current\n");
  else process.stdout.write(`gen-recipes: wrote ${differed.map((file) => `recipes/${file}`).join(", ")}\n`);
  return 0;
}

if (startedAsScript(import.meta)) process.exitCode = await main();
