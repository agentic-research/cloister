#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/lowered-kind-edits.mjs — what the kind smoke changes in its `kubernetes`
// scenario (test/e2e/lowered-kind), each as an operator would:
//
//   - in what `cluster lower` writes, `published`'s Service publishes the node
//     port `vm` dials, and `front`'s one for callers of any kind, neither of
//     which cluster.toml states (ADR-0070 §2)
//   - once the graph has been observed, cluster.toml declares less, `front`'s
//     manifest admits fewer, and the directories are applied again (ADR-0070 §3,
//     §4, ADR-0071)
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
import { parseAllDocuments } from "yaml";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { publishNodePort } from "./publish-node-port.mjs";

/** Each node port the smoke publishes a port at, in a manifest `cluster lower` writes: the file, the Service port, and the number. */
export const KIND_SMOKE_NODE_PORTS = Object.freeze({
  published: Object.freeze({ file: "published.yaml", port: "http", nodePort: 30080 }),
  front: Object.freeze({ file: "front.yaml", port: "http", nodePort: 30081 }),
});

/** The connection by which `reader` calls its cluster's API server, and the manifest that says that its pods hold a token there. */
const API = Object.freeze({ from: "reader", name: "cluster-api", file: "reader.yaml" });

/** Whom `front`'s operator admits in the end: the pods of the namespace `ledger.yaml` declares. */
const FROM_OPS = Object.freeze({ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ops" } } });

/** Rewrite the file `name` of `dir` as `change` gives it back. */
const edit = (dir, name, change) => writeFileSync(join(dir, name), change(readFileSync(join(dir, name), "utf8")));

/**
 * Make the smoke's edits in a copy of the scenario that `cluster lower` has
 * written to.
 *
 * @param {string} dir the cluster directory
 */
export function asTheKindSmokeEdits(dir) {
  for (const { file, port, nodePort } of Object.values(KIND_SMOKE_NODE_PORTS)) edit(dir, file, (text) => publishNodePort(text, port, nodePort));
}

/**
 * Take out of the scenario's cluster.toml that `vm` dials `published`, that
 * `reader` calls its cluster's API server and hosts outside, and the bundle
 * `values`. No microVM dials `published` then, so no Service of its states a node
 * port, and no pod of `reader`'s holds a token: the manifests that say otherwise
 * are removed, for `cluster lower` to write again. And name whom the policy in
 * `front`'s manifest admits, where it admitted every source.
 *
 * @param {string} dir the cluster directory
 */
export function declareLess(dir) {
  edit(dir, "cluster.toml", (text) => {
    const cluster = parse(text);
    const connections = cluster.connections.filter((c) => c.from !== "vm" && !(c.from === API.from && c.name === API.name));
    const bundles = cluster.bundles.filter((b) => b.name !== "values");
    const { external } = bundles.find((b) => b.name === API.from);
    if (connections.length !== cluster.connections.length - 2 || bundles.length !== cluster.bundles.length - 1 || external.outside === undefined) {
      throw new Error(`${join(dir, "cluster.toml")} does not declare one connection from "vm", one "${API.name}" from "${API.from}", which calls hosts outside, and a bundle "values"`);
    }
    delete external.outside;
    return stringify({ ...cluster, bundles, connections });
  });
  for (const file of [KIND_SMOKE_NODE_PORTS.published.file, API.file]) rmSync(join(dir, file));
  edit(dir, KIND_SMOKE_NODE_PORTS.front.file, (text) => {
    const docs = parseAllDocuments(text);
    const policies = docs.filter((doc) => doc.get("kind") === "NetworkPolicy");
    if (policies.length !== 1 || policies[0].getIn(["spec", "ingress"]).items.length !== 1 || policies[0].hasIn(["spec", "ingress", 0, "from"])) {
      throw new Error(`${KIND_SMOKE_NODE_PORTS.front.file} does not hold one NetworkPolicy whose one rule admits every source`);
    }
    policies[0].setIn(["spec", "ingress", 0, "from"], [FROM_OPS]);
    return docs.map(String).join("");
  });
}

if (startedAsScript(import.meta)) {
  if (process.argv.length !== 3) {
    console.error("usage: node dev/lowered-kind-edits.mjs <cluster directory>");
    process.exit(2);
  }
  declareLess(process.argv[2]);
}
