// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/manifest-policies.mjs — what the NetworkPolicies of a bundle's
// own manifest admit: who may call its pods, and what they may call (ADR-0070 §3
// and §4, amendments of 2026-12-30).
//
// The policies that select a pod add up: it takes each call that any of them
// admits, and may make each. So one in an operator's manifest may admit a call
// that those `cluster k8s` writes refuse, and it is held to cluster.toml as the
// rest of the manifest is. A rule on who may call a kubernetes bundle may admit:
//
//   - the bundle's own pods;
//   - the pods of a bundle that declares a connection into this one, at the port
//     that connection reaches;
//   - any caller, at a port reached from outside the declared connections: one
//     with `expose = "edge"`, or one a microvm bundle dials through a node port.
//     Who calls there is the manifest's to say, and every edge into such a port
//     is "none" (`strengthsIn`, connections.mjs).
//
// A rule on what a bundle's pods may call may admit what the policy this command
// writes does (`mayCall`, k8s-policies.mjs), and nothing else. No policy of
// cloister's holds a bundle that declares `outside = "any"`, so what those in its
// manifest let it call is its operator's to say.
//
// What is read is the NetworkPolicy of the API group networking.k8s.io, in the
// bundle's manifest. A policy applied apart from it, and one of another kind,
// which some network plugins define, are not.

import { isDeepStrictEqual } from "node:util";

import { isRecord, ownMember } from "../../../src/wire/json-object.ts";
import { KNATIVE_POD_LABEL } from "./connections.mjs";
import { MANAGED_BY, knativePods, policyNames } from "./k8s-policies.mjs";
import { isObject } from "./manifest-objects.mjs";
import { opensAt, orUnseen, podTemplates } from "./manifest-pods.mjs";

const NETWORK_POLICY = Object.freeze({ group: "networking.k8s.io", kind: "NetworkPolicy" });

/** The label the API gives each namespace, whose value is the namespace's name. */
const NAMESPACE_NAME = "kubernetes.io/metadata.name";

const list = (v) => (Array.isArray(v) ? v : []);

/** The values that `selector` lets the label `key` have on what it selects, or null where it does not list them. */
function valuesOf(selector, key) {
  const one = ownMember(ownMember(selector, "matchLabels"), key);
  const lists = [
    ...(one === undefined ? [] : [[one]]),
    ...list(ownMember(selector, "matchExpressions")).filter((e) => isRecord(e) && e.key === key && e.operator === "In").map((e) => list(e.values)),
  ];
  return lists.length === 0 ? null : lists.reduce((some, others) => some.filter((v) => others.includes(v)));
}

/**
 * The pods that `peer` names, in a policy of namespace `own`: each namespace they
 * may be in with each Knative Service they may be of, undefined where the peer
 * lists none. Null where it lists no namespace, as one that names addresses does.
 *
 * @returns {Array<{namespace: string, service: string | undefined}> | null}
 */
function podsNamed(peer, own) {
  if (!isRecord(peer)) return null;
  // A peer with no namespaceSelector names pods of the policy's own namespace.
  const namespaces = (peer.namespaceSelector ?? null) !== null
    ? valuesOf(peer.namespaceSelector, NAMESPACE_NAME)
    : isRecord(peer.podSelector) ? [own] : null;
  const services = valuesOf(peer.podSelector, KNATIVE_POD_LABEL) ?? [undefined];
  return namespaces && namespaces.flatMap((namespace) => services.map((service) => ({ namespace, service })));
}

/** Whether `pods`, as `podsNamed` gives them, are among a caller's: every pod of its namespace, or those of its Knative Service. */
const areAmong = ({ namespace, service }, source) =>
  source !== null && source.namespace === namespace && [{}, knativePods(service)].some((labels) => isDeepStrictEqual(source.labels, labels));

/**
 * Whether a policy that selects pods by `selector` may select those of a template
 * that gives them `labels`. A controller may add others, so a label the template
 * does not give is no reason that it may not.
 */
const maySelect = (selector, labels) => Object.entries(labels).every(([key, value]) => valuesOf(selector, key)?.includes(value) ?? true);

/**
 * How many of the ports that a rule's `entry` admits a caller to, in each of `pods`,
 * are among the numbers `declared` gives for that pod: "all", "some" or "none" of
 * them. A port's name is a number of its own in each (`opensAt`).
 *
 * @param {unknown} entry undefined for a rule that lists no port, which admits every one
 * @param {ReturnType<typeof podTemplates>} pods those the policy may select
 * @param {(pod: object) => Array<number | string>} declared each of them once
 */
function share(entry, pods, declared) {
  // A declared port is a TCP number (ADR-0075 §9).
  if (protocolOf(entry) !== "TCP") return "none";
  const [port, last] = ["port", "endPort"].map((key) => ownMember(entry, key) ?? undefined);
  let [among, all] = [0, 0];
  for (const pod of pods) {
    const numbers = declared(pod);
    if (port !== undefined && last === undefined) {
      const opened = opensAt(port, pod);
      among += opened.filter((n) => numbers.includes(n)).length;
      all += opened.length;
    } else {
      among += numbers.filter((n) => port === undefined || (n >= port && n <= last)).length;
      all += port === undefined ? Infinity : last - port + 1;
    }
  }
  if (among === 0) return "none";
  return among === all ? "all" : "some";
}

/** The protocol of a rule's `entry`: TCP where it states none. */
const protocolOf = (entry) => ownMember(entry, "protocol") ?? "TCP";

/** A rule's peers, or its ports: `from` and `ports` each match everything when they are empty or left out. */
const orEvery = (v) => (list(v).length === 0 ? [undefined] : v);

/** What a rule's `entry` admits a caller to, in words. */
function portWords(entry) {
  if (entry === undefined) return "every port";
  const protocol = protocolOf(entry);
  const port = ownMember(entry, "port") ?? undefined;
  const last = ownMember(entry, "endPort") ?? undefined;
  if (port === undefined) return `every ${protocol} port`;
  return last === undefined ? `${protocol} port ${JSON.stringify(port)}` : `${protocol} ports ${JSON.stringify(port)} to ${JSON.stringify(last)}`;
}

const nameOf = (obj) => JSON.stringify(obj.metadata?.name ?? "<unnamed>");

/** Each NetworkPolicy among a bundle's files, with the label of its file. */
const policiesIn = (files) => files.flatMap(({ label, objects }) => objects.filter((o) => isObject(o, NETWORK_POLICY)).map((obj) => ({ obj, label })));

/**
 * Refuse a NetworkPolicy of a manifest that `cluster k8s` wrote, or that has the
 * name of one it writes for the bundle. An export of what a cluster holds has
 * them, and they say what cluster.toml declared then. The bundle's own are
 * applied after its manifest, so what an operator writes by such a name is
 * replaced and holds nothing.
 *
 * @param {Array<{label: string, objects: Array<object>}>} files the manifest of `bundle`
 * @param {{bundle: string, kind: "kubernetes" | "knative"}} placed its name, and what it is placed as
 */
export function refuseWritten(files, { bundle, kind }) {
  const [[key, value]] = Object.entries(MANAGED_BY);
  const names = policyNames(bundle)[kind];
  for (const { obj, label } of policiesIn(files)) {
    const why = ownMember(obj.metadata?.labels, key) === value
      ? `has the label ${key}: ${value}, which is on what this command writes`
      : names.includes(obj.metadata?.name) ? `has the name of one this command writes for bundle "${bundle}"` : null;
    if (why === null) continue;
    throw new Error(`${label}: NetworkPolicy ${nameOf(obj)} ${why}. Take it out of the manifest: this command writes the policies cluster.toml asks for`);
  }
}

/**
 * Hold what each NetworkPolicy of a kubernetes bundle's manifest admits to
 * cluster.toml, or refuse it by name.
 *
 * @param {Array<{label: string, objects: Array<object>}>} files the bundle's manifest
 * @param {object} declared
 * @param {string} declared.bundle its name, which is its namespace
 * @param {string} declared.env
 * @param {Array<{source: {namespace: string, labels: object} | null, port: string}>} declared.callers
 *   each connection into it: the pods that dial it, or null for none, and the declared port they reach
 * @param {Array<{name: string, at: Array<number | string>}>} declared.open
 *   its ports that callers of any kind may reach, and which ports of its pods each is
 * @param {ReturnType<typeof import("./manifest-services.mjs").servicesOf>["numbersIn"]} declared.numbersIn
 * @returns {Array<{port: string, policy: string, source: string}>} each caller besides the declared ones that a
 *   policy admits, in words, with the port of `open` it reaches
 */
export function holdCallers(files, { bundle, env, callers, open, numbersIn }) {
  const templates = podTemplates(files.flatMap((f) => f.objects));
  const numbersOf = (names) => (pod) => [...new Set(names.flatMap((name) => numbersIn(name, pod)))];
  const admitted = [];
  for (const { obj, label } of policiesIn(files)) for (const rule of list(obj.spec?.ingress)) for (const peer of orEvery(rule?.from)) {
    // Its own pods call one another (`defaultDeny`, k8s-policies.mjs).
    const named = podsNamed(peer, bundle)?.filter(({ namespace }) => namespace !== bundle);
    if (named?.length === 0) continue;
    // The ports that each of the others is declared to reach.
    const dialled = named ? callers.map((c) => c.port).filter((port) => named.every((pods) => callers.some((c) => c.port === port && areAmong(pods, c.source)))) : [];
    const source = peer === undefined ? "every source" : JSON.stringify(peer);
    const pods = orUnseen(templates.filter(({ labels }) => maySelect(obj.spec.podSelector, labels)), {});
    for (const entry of orEvery(rule?.ports)) {
      if (share(entry, pods, numbersOf(dialled)) === "all") continue;
      if (share(entry, pods, numbersOf([...dialled, ...open.map((p) => p.name)])) !== "all") {
        const ports = open.map((p) => `"${p.name}" (${p.at.map((port) => portWords({ port })).join(" and ")} of its pods)`).join(" and ");
        throw new Error(
          `${label}: NetworkPolicy ${nameOf(obj)} admits ${source} at ${portWords(entry)}, and cluster.toml says who calls "${bundle}". ` +
            `The policies that select a pod add up, so those this command writes would not refuse that caller (ADR-0070 §3). ` +
            (protocolOf(entry) === "TCP"
              ? `If the caller is a bundle, declare its connection to "${bundle}", and this command writes the rule. If it is not one, ` +
                `declare the port it reaches with expose = "edge": callers of any kind may reach ${ports || "no port"} of "${bundle}" in ` +
                `env "${env}" now. Or take the rule out`
              : "A declared port is a TCP port (ADR-0075 §9), so cluster.toml can declare no caller there. Take the rule out"),
        );
      }
      for (const p of open) if (share(entry, pods, numbersOf([p.name])) !== "none") admitted.push({ port: p.name, policy: nameOf(obj), source });
    }
  }
  return admitted;
}

/** Whether `peer` names pods, of any namespace, and no address. */
const namesPods = (peer) => isRecord(peer) && [peer.namespaceSelector, peer.podSelector].some(isRecord);

/** Whether a rule's `entry` is port 53 alone, where names are looked up. */
const isForNames = (entry) =>
  ["UDP", "TCP"].includes(protocolOf(entry)) && ownMember(entry, "port") === 53 && (ownMember(entry, "endPort") ?? 53) === 53;

/** Each peer with each entry of ports that a policy of `files` lets the pods call, of a template that gives them `labels`. */
const callsIn = (files, labels) => policiesIn(files)
  .filter(({ obj }) => maySelect(obj.spec?.podSelector, labels))
  .flatMap(({ obj, label }) => list(obj.spec?.egress).flatMap((rule) =>
    orEvery(rule?.to).flatMap((peer) => orEvery(rule?.ports).map((entry) => ({ label, policy: nameOf(obj), peer, entry })))));

/**
 * Hold what the policies of `files` let a bundle's pods call to what cluster.toml
 * declares, or refuse one by name.
 *
 * @param {Array<{label: string, objects: Array<object>}>} files a manifest applied in the pods' namespace
 * @param {string} bundle its name
 * @param {object} labels those its own manifest gives its pods, or {} for every pod of a namespace that is its own
 * @param {Parameters<typeof import("./k8s-policies.mjs").mayCall>[1]} at what its pods may call, as `mayCall` is given it
 */
export function holdCalls(files, bundle, labels, { namespace, pods, reached, throughKnative }) {
  const declared = Object.keys(pods).length === 0 ? [namespace, ...reached] : reached;
  for (const { label, policy, peer, entry } of callsIn(files, labels)) {
    const named = podsNamed(peer, namespace);
    if (isForNames(entry) || (throughKnative ? namesPods(peer) : named?.every((some) => declared.includes(some.namespace)))) continue;
    throw new Error(
      `${label}: NetworkPolicy ${policy} lets "${bundle}" call ${peer === undefined ? "every address" : JSON.stringify(peer)} at ` +
        `${portWords(entry)}, and cluster.toml says what "${bundle}" calls. The policies that select a pod add up, so the one this ` +
        `command writes would not refuse that call (ADR-0070 §4). ` +
        (named
          ? `Declare a connection from "${bundle}" to what it calls there, a bundle or a Service (kubernetesService), and this command writes the rule. `
          : namesPods(peer)
            ? `Name the namespace by its label ${NAMESPACE_NAME}, and declare a connection from "${bundle}" to what it calls there. `
            : `A rule that names no pods admits hosts outside the cluster: name the pods it calls, or declare outside = "any" under the [bundles.external] of "${bundle}". `) +
        `Or take the rule out`,
    );
  }
}

/**
 * Each namespace that a policy of a bundle's manifest lets its pods call by name,
 * with the policy that does, once.
 *
 * @param {Array<{label: string, objects: Array<object>}>} files the bundle's manifest
 * @param {object} labels those it gives the bundle's pods
 * @param {string} own the pods' namespace
 * @returns {Array<{policy: string, namespace: string}>}
 */
export function namespacesCalled(files, labels, own) {
  const named = callsIn(files, labels).flatMap(({ policy, peer }) => (podsNamed(peer, own) ?? []).map(({ namespace }) => ({ policy, namespace })));
  return [...new Map(named.map((one) => [JSON.stringify(one), one])).values()];
}

/**
 * What a manifest's policies say of each port with `expose = "edge"`, in the
 * shape of `addressNotes` (emit-k8s.mjs): an "evidenced" note for each caller
 * besides the declared ones that a policy admits, and an "unknown" one for a
 * port at which none does, since a policy applied apart from the manifest may.
 *
 * @param {Array<{bundle: string, port: string, admitted: Array<{policy: string, source: string}>}>} ports
 */
export const edgeNotes = (ports) => ports.flatMap(({ bundle, port, admitted }) => {
  const edge = `"${bundle}" port "${port}" has expose = "edge"`;
  const said = new Set(admitted.map(({ policy, source }) => `${edge}: NetworkPolicy ${policy} admits ${source} to it`));
  if (said.size > 0) return [...said].map((text) => ({ kind: "evidenced", text }));
  return [{
    kind: "unknown",
    text: `${edge}, and no NetworkPolicy in its manifest admits a caller besides the declared ones`,
    more: "only its declared callers reach it, unless a policy applied apart from the manifest admits others",
  }];
});
