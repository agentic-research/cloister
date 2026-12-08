// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/lowered-kind-edits.mjs — the kind smoke's one edit to what `cluster
// lower` writes for its `kubernetes` scenario (test/e2e/lowered-kind), made
// as an operator would make it: `published`'s Service publishes the node port
// `vm` dials, which cluster.toml does not state (ADR-0070 §2).
//
// dev/lowered-kind.sh makes it with dev/publish-node-port.mjs, and
// cli/test/cluster/lower.test.mjs holds the script to these values. A test
// that runs the scenario without a cluster makes the edit with
// `asTheKindSmokeEdits`, so the values are written once.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
