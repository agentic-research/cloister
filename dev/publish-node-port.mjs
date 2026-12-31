#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/publish-node-port.mjs — the operator's edit the kind smoke makes to a
// lowered manifest before `cluster k8s` reads it (dev/lowered-kind.sh).
//
// A microvm bundle dials a kubernetes one through a node port that a Service
// states (ADR-0072 §4, cloister-55424e), and a port with `expose = "edge"` may be
// published at one (ADR-0069 §2). Which node port is the operator's to choose, in
// the manifest, and never cloister's (ADR-0070 §2): `cluster lower` writes a
// ClusterIP Service and says in the file's header what to do, and `cluster k8s`
// refuses the bridged edge until a Service states one.
// This does what the header says, and changes nothing else. Where the port named
// is the only one of the file's one Service, that Service gets `type: NodePort`
// and a `nodePort`. Where it has others, it would publish them too, so the port
// named gets a second Service, for itself alone.
//
//   node dev/publish-node-port.mjs <manifest> <port name> <node port>
//
// The smoke and the tests that run its scenario with no cluster
// (dev/lowered-kind-edits.mjs) all make the edit through here, so they check
// what the smoke applies.

import { readFileSync, writeFileSync } from "node:fs";
import { Document, parseAllDocuments } from "yaml";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";

/**
 * `text`, with port `portName` of its one core v1 Service published on node port
 * `nodePort`: by that Service where it has no other port, else by a second one
 * for the same pods, named after both.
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
  const { metadata, spec } = service.toJS();
  const named = (spec.ports ?? []).filter((port) => port.name === portName);
  if (named.length !== 1) throw new Error(`Service "${metadata.name}" has ${named.length} ports named "${portName}", not one`);
  if (spec.ports.length === 1) {
    service.setIn(["spec", "type"], "NodePort");
    service.setIn(["spec", "ports", 0, "nodePort"], nodePort);
    return docs.map(String).join("");
  }
  const second = new Document({
    apiVersion: "v1",
    kind: "Service",
    metadata: { ...metadata, name: `${metadata.name}-${portName}` },
    spec: { type: "NodePort", selector: spec.selector, ports: [{ ...named[0], nodePort }] },
  });
  return `${text}---\n${second}`;
}

if (startedAsScript(import.meta)) {
  if (process.argv.length !== 5) {
    console.error("usage: node dev/publish-node-port.mjs <manifest> <port name> <node port>");
    process.exit(2);
  }
  const [manifest, portName, nodePort] = process.argv.slice(2);
  writeFileSync(manifest, publishNodePort(readFileSync(manifest, "utf8"), portName, Number(nodePort)));
}
