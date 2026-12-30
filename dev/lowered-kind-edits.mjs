#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/lowered-kind-edits.mjs — what the kind smoke changes in its `kubernetes`
// scenario (test/e2e/lowered-kind), each as an operator would:
//
//   - in what `cluster lower` writes, `published`'s Service publishes the node
//     port `vm` dials, which cluster.toml does not state (ADR-0070 §2)
//   - once the graph has been observed, cluster.toml declares less, and its
//     directories are applied again (ADR-0070 §4, ADR-0071)
//
// dev/lowered-kind.sh makes the first with dev/publish-node-port.mjs, and the
// second with this:
//
//   node dev/lowered-kind-edits.mjs <cluster directory>
//
// cli/test/cluster/lower.test.mjs holds the script to both. A test that runs
// the scenario without a cluster makes them with the functions here, so each is
// written once.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "smol-toml";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { publishNodePort } from "./publish-node-port.mjs";

/** The file `cluster lower` writes, the Service port, and the node port the smoke gives it. */
export const KIND_SMOKE_NODE_PORT = Object.freeze({ file: "published.yaml", port: "http", nodePort: 30080 });

/**
 * Make the smoke's edit in a copy of the scenario that `cluster lower` has
 * written to.
 *
 * @param {string} dir the cluster directory
 */
export function asTheKindSmokeEdits(dir) {
  const { file, port, nodePort } = KIND_SMOKE_NODE_PORT;
  writeFileSync(join(dir, file), publishNodePort(readFileSync(join(dir, file), "utf8"), port, nodePort));
}

/**
 * Take out of the scenario's cluster.toml that `vm` dials `published`, that
 * `reader` calls hosts outside the cluster, and the bundle `values`. No microVM
 * dials `published` then, so its Service publishes no node port: the manifest
 * that gave it one is removed, for `cluster lower` to write again.
 *
 * @param {string} dir the cluster directory
 */
export function declareLess(dir) {
  const file = join(dir, "cluster.toml");
  const cluster = parse(readFileSync(file, "utf8"));
  const connections = cluster.connections.filter((c) => c.from !== "vm");
  const bundles = cluster.bundles.filter((b) => b.name !== "values");
  const { external } = bundles.find((b) => b.name === "reader");
  if (connections.length !== cluster.connections.length - 1 || bundles.length !== cluster.bundles.length - 1 || external.outside === undefined) {
    throw new Error(`${file} does not declare one connection from "vm", a bundle "values", and that "reader" calls hosts outside`);
  }
  delete external.outside;
  writeFileSync(file, stringify({ ...cluster, bundles, connections }));
  rmSync(join(dir, KIND_SMOKE_NODE_PORT.file));
}

if (startedAsScript(import.meta)) {
  if (process.argv.length !== 3) {
    console.error("usage: node dev/lowered-kind-edits.mjs <cluster directory>");
    process.exit(2);
  }
  declareLess(process.argv[2]);
}
