// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/k8s-policies.mjs — the NetworkPolicies `cluster k8s` writes
// (ADR-0070 §3 and §4, ADR-0078 §10).
//
// A connection between two bundles is held at both of its ends:
//
//   - at the bundle it reaches. A kubernetes bundle's namespace admits its own
//     pods and refuses every other caller (`defaultDeny`), and a second policy
//     admits the caller of each connection into it, on that connection's port
//     (`admits`);
//   - at the bundle that declares it. Its pods may call what its connections
//     name, and nothing else (`mayCall`), unless it declares that it calls
//     hosts outside the cluster (`callsAny`).
//
// A kubernetes bundle is every pod its manifest runs, those no Service of its
// selects too: a Job, say, or a worker beside a web server. Its namespace holds
// them alone, so at both ends the namespace stands for the bundle.
//
// The two say different things. The first says which pods and which port, and
// holds a caller of any kind, a pod that is no bundle's too. The second says
// which namespaces, and holds a bundle's pods where the other end has no policy
// of cloister's: a host outside, a Service cloister does not place, and a
// Knative Service.
//
// At each end it is one object that holds all of a bundle's connections.
// `kubectl apply` removes nothing it is no longer given, so with an object for
// each connection, one taken out of cluster.toml would go on being admitted.
//
// The policies that select one pod add up: it may do what any of them admits
// (`NetworkPolicySpec`, `networking/v1`). So an operator's own policy admits
// what it names besides what these do, and takes nothing from them. What one in a
// bundle's manifest admits is held to cluster.toml (manifest-policies.mjs).

import { KNATIVE_POD_LABEL } from "./connections.mjs";

/** The label on each object cloister writes for a cluster. */
export const MANAGED_BY = Object.freeze({ "app.kubernetes.io/managed-by": "cloister" });

/**
 * The labels that say what a policy is written for: a bundle, of the cluster its
 * cluster.toml names, placed in an environment. Every bundle `cluster k8s` writes
 * a directory for has a policy, so its bundles are found on a Kubernetes cluster
 * by these (`leftoversScript`, k8s-run.mjs), and no other cluster.toml's.
 *
 * @typedef {{cluster: string, env: string, bundle: string}} WrittenFor
 */
export const WRITTEN_FOR = Object.freeze({ cluster: "cloister.art/cluster", env: "cloister.art/env", bundle: "cloister.art/bundle" });

const isAlphanumeric = (ch) => (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9");

/**
 * Why Kubernetes takes `value`, some text, for no label's value, or null: a
 * value has at most 63 characters, letters, digits, `-`, `_` and `.`, and the
 * first and the last are a letter or a digit.
 */
export function labelValueProblem(value) {
  for (const ch of value) {
    if (!isAlphanumeric(ch) && !"-_.".includes(ch)) return `contains ${JSON.stringify(ch)} (allowed: letters, digits, hyphen, underscore, dot)`;
  }
  if (!isAlphanumeric(value[0])) return `starts with ${JSON.stringify(value[0])}, not a letter or a digit`;
  if (!isAlphanumeric(value.at(-1))) return `ends with ${JSON.stringify(value.at(-1))}, not a letter or a digit`;
  return value.length > 63 ? `is ${value.length} characters long (at most 63)` : null;
}

/** Refuse a cluster's name, or an environment's, that no policy can have as its label. A bundle's is a DNS label, which each can (names.mjs). */
export function assertLabelled({ cluster, env }) {
  for (const [what, value] of [["cluster", cluster], ["env", env]]) {
    const problem = labelValueProblem(value);
    if (problem === null) continue;
    throw new Error(
      `${what} ${JSON.stringify(value)} is no value Kubernetes takes for a label: it ${problem}. Each NetworkPolicy has the ` +
        `cluster's name and the env as labels, by which its bundles are found on a Kubernetes cluster. Give it another name in cluster.toml`,
    );
  }
}

/** The file of a bundle's directory that holds its policies, applied after its manifest. */
export const POLICY_FILE = "20-networkpolicy.yaml";

const DEFAULT_DENY = "cloister-default-deny-ingress";
const admitsName = (bundle) => `cloister-admits-${bundle}`;
const callsName = (bundle) => `cloister-calls-${bundle}`;

/** The names of the policies written for a bundle, by what it is placed as. */
export const policyNames = (bundle) => ({
  kubernetes: [DEFAULT_DENY, admitsName(bundle), callsName(bundle)],
  knative: [callsName(bundle)],
});

/** The labels of a knative bundle's pods: Knative puts its own on every pod of a Service. */
export const knativePods = (service) => ({ [KNATIVE_POD_LABEL]: service });

/** A selector of the pods that have `labels`, which is every pod where there are none. */
const having = (labels) => (Object.keys(labels).length === 0 ? {} : { matchLabels: { ...labels } });

/** Every pod of the namespace called `name`, by the label the API gives each namespace. */
const podsIn = (name) => ({ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": name } } });

/** Every pod of the namespace the policy is in. */
const OWN_PODS = Object.freeze({ podSelector: {} });

/** A selector no pod matches, since a pod has a label or does not. */
const NO_POD = Object.freeze({
  matchExpressions: ["Exists", "DoesNotExist"].map((operator) => ({ key: "cloister.art/no-pod", operator })),
});

/**
 * The metadata of an object that holds a bundle, labelled with what it is written
 * for (`WrittenFor`). `namespace` is "" where the bundle's manifest states none, and
 * the object is applied where that is.
 */
export const metadataOf = ({ cluster, env, bundle }, name, namespace, annotations) => ({
  name,
  ...(namespace === "" ? {} : { namespace }),
  labels: { ...MANAGED_BY, [WRITTEN_FOR.cluster]: cluster, [WRITTEN_FOR.env]: env, [WRITTEN_FOR.bundle]: bundle },
  ...(annotations === undefined ? {} : { annotations }),
});

const policy = (whose, name, namespace, spec, annotations) => ({
  apiVersion: "networking.k8s.io/v1",
  kind: "NetworkPolicy",
  metadata: metadataOf(whose, name, namespace, annotations),
  spec,
});

/**
 * A kubernetes bundle's namespace, which is its name, admits the bundle's own
 * pods, and no other caller that another policy does not. No connection can
 * declare a call inside a bundle, and only the bundle's pods are there.
 */
export const defaultDeny = (whose) =>
  policy(whose, DEFAULT_DENY, whose.bundle, { podSelector: {}, policyTypes: ["Ingress"], ingress: [{ from: [OWN_PODS] }] });

/**
 * Who may call a kubernetes bundle: a rule for each connection into it, and so
 * nobody where there is none. A rule names the caller's pods and the port they
 * reach. A dial from a microvm bundle arrives through a node port, which no pod
 * is the source of, so its rule names the port alone, and admits every source
 * there (ADR-0070 §3).
 *
 * @param {WrittenFor} whose
 * @param {object} pods a LabelSelector of its pods that answer at the declared ports (`servicesOf`,
 *   manifest-services.mjs), which selects every pod where it declares none
 * @param {Array<{name: string, from: string, source: {namespace: string, labels: object} | null, ports: Array<number | string>}>} callers
 *   the connections, each with its caller's pods, or null for a dial through a node port, and the ports of the bundle's
 *   pods it reaches; the labels are {} for every pod of a namespace that is the caller's own
 */
export function admits(whose, pods, callers) {
  const spec = { podSelector: pods, policyTypes: ["Ingress"] };
  const name = admitsName(whose.bundle);
  if (callers.length === 0) return policy(whose, name, whose.bundle, spec);
  const ingress = callers.map(({ source, ports }) => ({
    ...(source === null ? {} : { from: [{ ...podsIn(source.namespace), podSelector: having(source.labels) }] }),
    ports: ports.map((port) => ({ protocol: "TCP", port })),
  }));
  // Each rule's connection, for whoever reads the policy on the cluster.
  const rules = callers.map(({ name: connection, from, source }) =>
    `connection ${JSON.stringify(connection)} from ${JSON.stringify(from)}${source === null ? ", through a node port" : ""}`);
  return policy(whose, name, whose.bundle, { ...spec, ingress }, { "cloister.art/admits": rules.join("; ") });
}

/** The one policy on what a bundle's pods may call. */
const calls = (whose, namespace, spec, annotations) => policy(whose, callsName(whose.bundle), namespace, spec, annotations);

/**
 * What the pods of a bundle may call, where it does not declare that it calls
 * hosts outside the cluster (ADR-0078 §10):
 *
 * - its own pods, in a namespace that holds no other bundle's;
 * - the pods of each namespace one of its connections reaches: another
 *   bundle's, or that of a Service cloister does not place. Which of them
 *   answer, and at which port, is held there;
 * - any pod, when one of its connections reaches a knative bundle. Knative's
 *   ingress answers that call, and the namespace it runs in is the
 *   installation's to choose;
 * - port 53 at any address, to look names up. A cluster's name server may be
 *   no pod: GKE's answers at 169.254.20.10 or 169.254.169.254 on some clusters.
 *
 * An address that is no pod's is refused at every other port: a host outside,
 * a node, and the cluster's own API server.
 *
 * @param {WrittenFor} whose
 * @param {object} at
 * @param {string} at.namespace the bundle's pods' namespace, or "" when its manifest states none
 * @param {object} at.pods the labels of its pods there, or {} for every pod of a namespace that is its own
 * @param {string[]} at.reached the namespaces its connections reach
 * @param {boolean} at.throughKnative whether one of them reaches a knative bundle
 */
export function mayCall(whose, { namespace, pods, reached, throughKnative }) {
  const ownPods = Object.keys(pods).length === 0 ? [OWN_PODS] : [];
  const to = throughKnative ? [{ namespaceSelector: {} }] : [...ownPods, ...reached.map(podsIn)];
  return calls(whose, namespace, {
    podSelector: having(pods),
    policyTypes: ["Egress"],
    egress: [
      // A rule with an empty `to` "matches all destinations"
      // (`NetworkPolicyEgressRule`), so a bundle that calls nobody has none.
      ...(to.length === 0 ? [] : [{ to }]),
      { ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }] },
    ],
  });
}

/**
 * The same object for a bundle that declares that it calls hosts outside the
 * cluster: it selects no pod, so it holds none. It is written so that a bundle
 * that has come to declare it is held no longer once its directory is applied,
 * since `kubectl apply` would leave the one an earlier run wrote. One that
 * selected the bundle's pods and admitted every call would do that too, and
 * would undo an operator's own policy on them, since policies add up.
 */
export function callsAny(whose, namespace) {
  return calls(whose, namespace, { podSelector: NO_POD, policyTypes: ["Egress"] }, { "cloister.art/holds": 'no pod: the bundle declares outside = "any"' });
}
