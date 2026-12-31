#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// src/generated/cluster.ts: this repository's cluster.toml as a typed module.
//
//   node gen/cluster-ts.mjs           write it
//   node gen/cluster-ts.mjs --check   fail if it is stale (the gate)
//
// `cloister cluster generate` writes what a cluster directory runs from:
// canonical cluster.toml, gateway/ and cluster.compose.yaml. This file is not
// one of them. Its readers are this repository's rails and tests
// (lint:bundle-isolation reads it, for one): nothing a cluster runs reads it,
// and nothing that starts one. The command wrote it into every directory it
// generated, a scaffold included, where nothing reads it. As ADR-0087 decided
// for the page that documents this repository's cluster, a file only this
// repository reads is written by a script here, not by the command an
// operator runs.

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { writeGeneratedFile } from "../cli/lib/atomic-write.mjs";
import { parseTomlToCluster, renderClusterTs } from "../cli/lib/cluster/toml-to-cluster.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const OUTPUT = "src/generated/cluster.ts";

/** src/generated/cluster.ts, rendered from the cluster.toml in `root`. */
export async function render(root = ROOT) {
  const source = resolve(root, "cluster.toml");
  let cluster;
  try {
    cluster = await parseTomlToCluster(readFileSync(source, "utf8"));
  } catch (error) {
    throw new Error(`${source}: ${error.message}`, { cause: error });
  }
  return renderClusterTs(cluster);
}

/**
 * Write src/generated/cluster.ts under `root`, or with `check` only compare.
 * Returns whether the file on disk differed from the render (a missing file
 * differs).
 */
export async function generate({ root = ROOT, check = false } = {}) {
  const body = await render(root);
  const file = resolve(root, OUTPUT);
  if (existsSync(file) && readFileSync(file, "utf8") === body) return false;
  if (!check) writeGeneratedFile(file, body);
  return true;
}

async function main(argv = process.argv.slice(2)) {
  const unknown = argv.find((arg) => arg !== "--check");
  if (unknown !== undefined) {
    process.stderr.write(`gen-cluster-ts: unknown argument: ${unknown} (usage: node gen/cluster-ts.mjs [--check])\n`);
    return 2;
  }
  const check = argv.includes("--check");
  let differed;
  try {
    differed = await generate({ check });
  } catch (error) {
    process.stderr.write(`gen-cluster-ts: ${error.message}\n`);
    return 2;
  }
  if (check && differed) {
    process.stderr.write(`gen-cluster-ts: DRIFT — ${OUTPUT} is not what cluster.toml renders.\n  regenerate: task cluster:ts\n`);
    return 1;
  }
  if (check) process.stdout.write(`gen-cluster-ts: OK — ${OUTPUT} matches cluster.toml\n`);
  else process.stdout.write(`gen-cluster-ts: ${differed ? "wrote" : "already current:"} ${OUTPUT}\n`);
  return 0;
}

if (startedAsScript(import.meta)) process.exitCode = await main();
