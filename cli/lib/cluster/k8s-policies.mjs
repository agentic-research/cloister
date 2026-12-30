// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/k8s-policies.mjs — the NetworkPolicies `cluster k8s` writes
// (ADR-0070 §3 and §4, ADR-0078 §10).
//
// A connection between two bundles is held at both of its ends:
//
//   - at the bundle it reaches. A kubernetes bundle's namespace refuses every
//     caller (`defaultDeny`), and a second policy admits the caller of each
//     connection into it, on that connection's port (`admits`);
//   - at the bundle that declares it. Its pods may call what its connections
//     name, and nothing else (`mayCall`), unless it declares that it calls
//     hosts outside the cluster (`callsAny`).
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
// what it names besides what these do, and takes nothing from them.

import { KNATIVE_POD_LABEL } from "./connections.mjs";

/** The label on each object cloister writes for a cluster. */
export const MANAGED_BY = Object.freeze({ "app.kubernetes.io/managed-by": "cloister" });

/** The file of a bundle's directory that holds its policies, applied after its manifest. */
export const POLICY_FILE = "20-networkpolicy.yaml";

/** The labels of a knative bundle's pods: Knative puts its own on every pod of a Service. */
export const knativePods = (service) => ({ [KNATIVE_POD_LABEL]: service });

/** A selector of the pods that have `labels`, which is every pod where there are none. */
const having = (labels) => (Object.keys(labels).length === 0 ? {} : { matchLabels: { ...labels } });

/** Every pod of the namespace called `name`, by the label the API gives each namespace. */
const podsIn = (name) => ({ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": name } } });

/** A selector no pod matches, since a pod has a label or does not. */
const NO_POD = Object.freeze({
  matchExpressions: ["Exists", "DoesNotExist"].map((operator) => ({ key: "cloister.art/no-pod", operator })),
});

/**
 * A policy written for `bundle`, which its label names. `namespace` is "" where
 * the bundle's manifest states none, and it is applied where that is.
 */
const policy = (bundle, name, namespace, spec, annotations) => ({
  apiVersion: "networking.k8s.io/v1",
  kind: "NetworkPolicy",
  metadata: {
    name,
    ...(namespace === "" ? {} : { namespace }),
    labels: { ...MANAGED_BY, "cloister.art/bundle": bundle },
    ...(annotations === undefined ? {} : { annotations }),
  },
  spec,
});

/** A kubernetes bundle's namespace, which is its name, admits no caller that another policy does not. */
export const defaultDeny = (bundle) =>
  policy(bundle, "cloister-default-deny-ingress", bundle, { podSelector: {}, policyTypes: ["Ingress"] });

/**
 * Who may call a kubernetes bundle: a rule for each connection into it, in the
 * order cluster.toml declares them, and so nobody where there is none. A rule
 * names the caller's pods and the port they reach. A dial from a microvm bundle
 * arrives through a node port, which no pod is the source of, so its rule names
 * the port alone, and admits every source there (ADR-0070 §3).
 *
 * @param {string} bundle
 * @param {object} pods the labels its Service selects its pods by, or {} where it exposes no port
 * @param {Array<{connection: {from: string, name: string}, source: {namespace: string, labels: object} | null, port: number | string}>} callers
 *   `source` is the caller's pods, or null for a dial through a node port
 */
export function admits(bundle, pods, callers) {
  const spec = { podSelector: having(pods), policyTypes: ["Ingress"] };
  const name = `cloister-admits-${bundle}`;
  if (callers.length === 0) return policy(bundle, name, bundle, spec);
  const ingress = callers.map(({ source, port }) => ({
    ...(source === null ? {} : { from: [{ ...podsIn(source.namespace), podSelector: having(source.labels) }] }),
    ports: [{ protocol: "TCP", port }],
  }));
  // Each rule's connection, for whoever reads the policy on the cluster.
  const rules = callers.map(({ connection, source }) =>
    `connection ${JSON.stringify(connection.name)} from ${JSON.stringify(connection.from)}${source === null ? ", through a node port" : ""}`);
  return policy(bundle, name, bundle, { ...spec, ingress }, { "cloister.art/admits": rules.join("; ") });
}

/** The one policy on what a bundle's pods may call. */
const calls = (bundle, namespace, spec, annotations) => policy(bundle, `cloister-calls-${bundle}`, namespace, spec, annotations);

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
 * @param {string} bundle
 * @param {object} at
 * @param {string} at.namespace the bundle's pods' namespace, or "" when its manifest states none
 * @param {object} at.pods the labels of its pods there, or {} for every pod of a namespace that is its own
 * @param {string[]} at.reached the namespaces its connections reach
 * @param {boolean} at.throughKnative whether one of them reaches a knative bundle
 */
export function mayCall(bundle, { namespace, pods, reached, throughKnative }) {
  const ownPods = Object.keys(pods).length === 0 ? [{ podSelector: {} }] : [];
  const to = throughKnative ? [{ namespaceSelector: {} }] : [...ownPods, ...reached.map(podsIn)];
  return calls(bundle, namespace, {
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
export function callsAny(bundle, namespace) {
  return calls(bundle, namespace, { podSelector: NO_POD, policyTypes: ["Egress"] }, { "cloister.art/holds": 'no pod: the bundle declares outside = "any"' });
}
