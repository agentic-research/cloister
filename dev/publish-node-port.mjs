#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/publish-node-port.mjs — the operator's edit the kind smoke makes to a
// lowered manifest before `cluster k8s` reads it (dev/lowered-kind.sh).
//
// A microvm bundle dials a kubernetes one through the node port its Service
// publishes (ADR-0072 §4, cloister-55424e), and a port with `expose = "edge"` may
// be published at one (ADR-0069 §2). Which node port is the operator's to choose,
// in the manifest, and never cloister's (ADR-0070 §2): `cluster lower` writes a
// ClusterIP Service, says so in the file's header, and `cluster k8s` refuses the
// bridged edge until the Service publishes one.
// This gives the one Service in the file `type: NodePort` and a `nodePort` on
// the port named, and changes nothing else.
//
//   node dev/publish-node-port.mjs <manifest> <port name> <node port>
//
// The smoke and the tests that run its scenario with no cluster
// (dev/lowered-kind-edits.mjs) all make the edit through here, so they check
// what the smoke applies.

import { readFileSync, writeFileSync } from "node:fs";
import { parseAllDocuments } from "yaml";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";

/**
 * `text`, with its one core v1 Service of type NodePort and port `portName`
 * published on node port `nodePort`.
 *
 * @param {string} text a manifest, one YAML document or several
 * @param {string} portName
 * @param {number} nodePort
 * @returns {string}
 */
export function publishNodePort(text, portName, nodePort) {
  if (!Number.isInteger(nodePort) || nodePort < 1 || nodePort > 65535) {
    throw new Error(`node port ${JSON.stringify(nodePort)} is not an integer 1-65535`);
  }
  const docs = parseAllDocuments(text);
  for (const doc of docs) if (doc.errors.length > 0) throw doc.errors[0];
  const services = docs.filter((doc) => doc.get("apiVersion") === "v1" && doc.get("kind") === "Service");
  if (services.length !== 1) throw new Error(`the manifest declares ${services.length} core v1 Services, not one`);
  const [service] = services;
  const ports = (service.getIn(["spec", "ports"])?.items ?? []).filter((port) => port?.get?.("name") === portName);
  if (ports.length !== 1) {
    throw new Error(`Service "${service.getIn(["metadata", "name"])}" has ${ports.length} ports named "${portName}", not one`);
  }
  service.setIn(["spec", "type"], "NodePort");
  ports[0].set("nodePort", nodePort);
  return docs.map(String).join("");
}

if (startedAsScript(import.meta)) {
  if (process.argv.length !== 5) {
    console.error("usage: node dev/publish-node-port.mjs <manifest> <port name> <node port>");
    process.exit(2);
  }
  const [manifest, portName, nodePort] = process.argv.slice(2);
  writeFileSync(manifest, publishNodePort(readFileSync(manifest, "utf8"), portName, Number(nodePort)));
}
