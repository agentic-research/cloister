#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/pod-levels.mjs — hold what `cluster k8s` refuses of a pod to the cluster
// that is running (dev/lowered-kind.sh).
//
// The Namespace that `cluster k8s` writes for a bundle has the cluster hold its
// pods to a level of Kubernetes' own, by the rules of one release, and `cluster
// k8s` refuses each manifest whose pods that level would refuse (ADR-0078 §12).
// Its test holds it to what one API server answered of a list of pods, which
// cli/test/fixtures/pod-levels.mjs records. This asks the one that is running
// about each of those again, in a namespace that `cluster k8s` wrote. None is
// made: the server says whether it would make it.
//
//   node dev/pod-levels.mjs <context> <namespace>
//
// It prints each pod that is answered otherwise, and exits 1 when there is one.

import { spawnSync } from "node:child_process";

import { GUESTS_ONLY } from "../cli/lib/cluster/k8s-privileges.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { PODS } from "../cli/test/fixtures/pod-levels.mjs";

/** The level, with the release whose rules it goes by, as an API server names it. */
const LEVEL = Object.values(GUESTS_ONLY).join(":");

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
  return pods.flatMap(({ what, refused }, i) => {
    const answer = answers[i];
    if (refused ? answer?.includes(`violates PodSecurity "${LEVEL}"`) : answer === null) return [];
    return [`${JSON.stringify(what)}: "${LEVEL}" ${refused ? "refuses" : "takes"} such a pod, it is recorded, and this API server ${answer === null ? "takes it" : `says: ${answer}`}`];
  });
}

if (startedAsScript(import.meta)) {
  const [context, namespace] = process.argv.slice(2);
  if (context === undefined || namespace === undefined) {
    console.error("usage: node dev/pod-levels.mjs <context> <namespace>");
    process.exit(2);
  }
  const otherwise = answeredOtherwise(PODS, answersOf(PODS.map(({ pod }) => pod), { context, namespace }));
  for (const line of otherwise) console.error(line);
  console.log(`${PODS.length - otherwise.length} of ${PODS.length} recorded pods are answered in namespace "${namespace}" as recorded, ${PODS.filter(({ refused }) => refused).length} of them refused`);
  if (otherwise.length > 0) process.exit(1);
}
