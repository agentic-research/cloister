#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/pod-levels.mjs — hold what `cluster k8s` refuses of a pod to the cluster
// that is running (dev/lowered-kind.sh).
//
// The Namespace that `cluster k8s` writes for a bundle has the cluster hold its
// pods to a level of Kubernetes' own, by the rules of one release, and the quota
// beside it keeps out a pod of a priority that the cluster has for its own.
// `cluster k8s` refuses each manifest whose pods either would refuse (ADR-0078
// §12). Its test holds it to what one API server answered of a list of pods, which
// cli/test/fixtures/pod-levels.mjs records. This asks the one that is running
// about each of those again, in a namespace that `cluster k8s` wrote. None is
// made: the server says whether it would make it. Which classes of priority a
// cluster has for its own is its to say too, and a release may add one.
//
//   node dev/pod-levels.mjs <context> <namespace>
//
// It prints each pod that is answered otherwise and each class that is not listed
// as it is there, and exits 1 when there is one.

import { spawnSync } from "node:child_process";

import { CLUSTER_PRIORITIES, GUESTS_ONLY, PRIORITY_QUOTA } from "../cli/lib/cluster/k8s-privileges.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { KEPT_OUT, PODS } from "../cli/test/fixtures/pod-levels.mjs";

/** Each recorded pod, with what an API server says where it refuses it, by the level (which it names with its release) or by the quota, and null where it takes it. */
const RECORDED = [
  ...PODS.map(({ what, pod, refused }) => ({ what, pod, by: refused ? `violates PodSecurity "${Object.values(GUESTS_ONLY).join(":")}"` : null })),
  ...KEPT_OUT.map(({ what, pod }) => ({ what, pod, by: `exceeded quota: ${PRIORITY_QUOTA}` })),
];

/**
 * What the API server answers of each of `pods`, asked to make it in
 * `namespace`: null where it would, and its words where it refuses.
 *
 * @param {Array<{metadata: object, spec: object}>} pods
 * @param {{context: string, namespace: string}} where
 * @returns {Array<string | null>}
 */
export function answersOf(pods, { context, namespace }, kubectl = "kubectl") {
  const items = pods.map(({ metadata, spec }, i) => ({ apiVersion: "v1", kind: "Pod", metadata: { ...metadata, name: `pod-${i}`, namespace }, spec }));
  // It goes on after one that is refused: a name on stdout for each the server would make, and a line on stderr for each other.
  const { error, stdout, stderr } = spawnSync(kubectl, ["--context", context, "create", "--dry-run=server", "-o", "name", "-f", "-"], {
    input: JSON.stringify({ apiVersion: "v1", kind: "List", items }), encoding: "utf8", timeout: 120_000, maxBuffer: 2 ** 26,
  });
  if (error !== undefined) throw error;
  const made = new Set(stdout.split("\n"));
  return items.map(({ metadata: { name } }, i) => {
    if (made.has(`pod/${name}`)) return null;
    const refusal = stderr.split("\n").find((line) => line.includes(`"${name}"`));
    if (refusal === undefined) throw new Error(`kubectl says nothing of pod ${i + 1} of ${items.length}: ${stderr}`);
    return refusal;
  });
}

/** Each of the recorded `pods` that `answers` answer otherwise, in words. */
export function answeredOtherwise(pods, answers) {
  return pods.flatMap(({ what, by }, i) => {
    const answer = answers[i];
    if (by === null ? answer === null : answer?.includes(by)) return [];
    return [`${JSON.stringify(what)}: it is recorded that such a pod is ${by === null ? "taken" : `refused (${by})`}, and this API server ${answer === null ? "takes it" : `says: ${answer}`}`];
  });
}

/**
 * Each class of priority that the cluster has for its own and `CLUSTER_PRIORITIES`
 * does not name, or the other way round, in words. Kubernetes keeps the names that
 * begin with "system-" for these.
 */
export function prioritiesOtherwise(context, kubectl = "kubectl") {
  const { error, status, stdout, stderr } = spawnSync(kubectl, ["--context", context, "get", "priorityclasses", "-o", "name"], { encoding: "utf8", timeout: 60_000 });
  if (error !== undefined) throw error;
  if (status !== 0) throw new Error(`kubectl does not list the cluster's classes of priority: ${stderr}`);
  const own = stdout.split("\n").map((line) => line.slice(line.indexOf("/") + 1)).filter((name) => name.startsWith("system-"));
  return [
    ...own.filter((name) => !CLUSTER_PRIORITIES.includes(name)).map((name) => `${JSON.stringify(name)}: this cluster has such a class of priority for its own, and CLUSTER_PRIORITIES does not name it`),
    ...CLUSTER_PRIORITIES.filter((name) => !own.includes(name)).map((name) => `${JSON.stringify(name)}: CLUSTER_PRIORITIES names it, and this cluster has no such class of priority`),
  ];
}

if (startedAsScript(import.meta)) {
  const [context, namespace] = process.argv.slice(2);
  if (context === undefined || namespace === undefined) {
    console.error("usage: node dev/pod-levels.mjs <context> <namespace>");
    process.exit(2);
  }
  const otherwise = answeredOtherwise(RECORDED, answersOf(RECORDED.map(({ pod }) => pod), { context, namespace }));
  const priorities = prioritiesOtherwise(context);
  for (const line of [...otherwise, ...priorities]) console.error(line);
  console.log(`${RECORDED.length - otherwise.length} of ${RECORDED.length} recorded pods are answered in namespace "${namespace}" as recorded, ${RECORDED.filter(({ by }) => by !== null).length} of them refused`);
  if (otherwise.length + priorities.length > 0) process.exit(1);
}
