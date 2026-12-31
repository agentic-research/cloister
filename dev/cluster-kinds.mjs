#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/cluster-kinds.mjs — hold the kinds that `cluster k8s` takes for the whole
// cluster's to the cluster that is running (dev/lowered-kind.sh).
//
// A bundle's manifest holds no object that is in no namespace (ADR-0078 §15).
// Kubernetes says which kinds' objects are in none, and a release may add one.
// cli/lib/cluster/manifest-scope.mjs lists them as one API server gave them. This
// asks the one that is running: each of its kinds that is in no namespace is
// listed, and none that is in one.
//
//   node dev/cluster-kinds.mjs <context>
//
// It prints each kind that is listed otherwise, and exits 1 when there is one.

import { spawnSync } from "node:child_process";

import { OF_THE_CLUSTER } from "../cli/lib/cluster/manifest-scope.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

/**
 * Each kind that the API server of `context` has, in each version it serves, and
 * whether its objects are in a namespace.
 *
 * @param {string} context
 * @returns {Array<{group: string, kind: string, namespaced: boolean}>}
 */
export function kindsOf(context, kubectl = "kubectl") {
  const read = (path) => {
    const { error, status, stdout, stderr } = spawnSync(kubectl, ["--context", context, "get", "--raw", path], { encoding: "utf8", timeout: 60_000, maxBuffer: 2 ** 26 });
    if (error !== undefined) throw error;
    if (status !== 0) throw new Error(`the API server of ${context} does not answer ${path}: ${stderr.trim()}`);
    return JSON.parse(stdout);
  };
  const versions = read("/apis").groups.flatMap(({ name, versions }) => versions.map(({ groupVersion }) => ({ group: name, path: `/apis/${groupVersion}` })));
  // What has a "/" in its name is a part of another object, such as its status.
  return [{ group: "", path: "/api/v1" }, ...versions].flatMap(({ group, path }) =>
    read(path).resources.filter(({ name }) => !name.includes("/")).map(({ kind, namespaced }) => ({ group, kind, namespaced })));
}

/** Each of `kinds` that `listed` says otherwise of, in words, once. */
export function listedOtherwise(listed, kinds) {
  const isListed = ({ group, kind }) => listed.some((id) => id.group === group && id.kind === kind);
  return [...new Set(kinds.filter((one) => isListed(one) === one.namespaced).map(({ group, kind, namespaced }) =>
    `${kind}${group === "" ? "" : ` (${group})`} is ${namespaced ? "listed, and in a namespace" : "in no namespace, and not listed"}`))];
}

if (startedAsScript(import.meta)) {
  const [context] = process.argv.slice(2);
  if (context === undefined) {
    console.error("usage: node dev/cluster-kinds.mjs <context>");
    process.exit(2);
  }
  const kinds = kindsOf(context);
  const otherwise = listedOtherwise(OF_THE_CLUSTER, kinds);
  for (const line of otherwise) console.error(line);
  const wide = new Set(kinds.filter(({ namespaced }) => !namespaced).map(({ group, kind }) => `${group}/${kind}`));
  console.log(`${wide.size} kinds here are in no namespace, and cli/lib/cluster/manifest-scope.mjs lists ${OF_THE_CLUSTER.length}`);
  if (otherwise.length > 0) process.exit(1);
}
