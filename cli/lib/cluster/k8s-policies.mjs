// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/k8s-policies.mjs — the NetworkPolicies `cluster k8s` writes
// (ADR-0070 §3 and §4, ADR-0078 §10).
//
// A connection between two bundles is held at both of its ends:
//
//   - at the bundle it reaches. A kubernetes bundle's namespace refuses every
//     caller (`defaultDeny`), and one policy for each connection into it
//     admits that caller's pods, on that connection's port (`allowEdge`, or
//     `allowBridge` for a dial through a node port);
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
// The policies that select one pod add up: it may do what any of them admits
// (`NetworkPolicySpec`, `networking/v1`). So an operator's own policy admits
// what it names besides what these do, and takes nothing from them.

import { KNATIVE_POD_LABEL } from "./connections.mjs";

/** The label on each object cloister writes for a cluster. */
export const MANAGED_BY = Object.freeze({ "app.kubernetes.io/managed-by": "cloister" });

/** The file of a bundle's directory that holds its policies, applied after its manifest. */
export const POLICY_FILE = "20-networkpolicy.yaml";

/** The pods of a knative bundle: Knative puts its label on every pod of a Service. */
export const knativePods = (service) => ({ matchLabels: { [KNATIVE_POD_LABEL]: service } });

/** Every pod of the namespace called `name`, by the label the API gives each namespace. */
const podsIn = (name) => ({ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": name } } });

/** A selector no pod matches, since a pod has a label or does not. */
const NO_POD = Object.freeze({
  matchExpressions: ["Exists", "DoesNotExist"].map((operator) => ({ key: "cloister.art/no-pod", operator })),
});

const networkPolicy = (metadata, spec) => ({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata, spec });

/** A kubernetes bundle's namespace admits no caller that another policy does not. */
export function defaultDeny(ns) {
  return networkPolicy(
    { name: "cloister-default-deny-ingress", namespace: ns, labels: { ...MANAGED_BY } },
    { podSelector: {}, policyTypes: ["Ingress"] },
  );
}

/** One declared connection into a kubernetes bundle: its caller's pods, on its port. */
export function allowEdge(conn, source, target, podPort) {
  return networkPolicy(
    { name: `cloister-allow-${conn.from}-${conn.name}`, namespace: target.name, labels: { ...MANAGED_BY } },
    {
      podSelector: { matchLabels: { ...target.selector } },
      policyTypes: ["Ingress"],
      ingress: [
        {
          from: [{ ...podsIn(source.name), podSelector: { matchLabels: { ...source.selector } } }],
          ports: [{ protocol: "TCP", port: podPort }],
        },
      ],
    },
  );
}

/** One connection a microvm bundle declares into a kubernetes bundle, which arrives through the node port. */
export function allowBridge(conn, target, podPort) {
  return networkPolicy(
    {
      name: `cloister-bridge-${conn.from}-${conn.name}`,
      namespace: target.name,
      labels: { ...MANAGED_BY },
      annotations: { "cloister.art/bridged-from": conn.from, "cloister.art/connection": conn.name },
    },
    {
      podSelector: { matchLabels: { ...target.selector } },
      policyTypes: ["Ingress"],
      // No `from`: traffic arrives through the node port, so there is no
      // in-cluster source to select.
      ingress: [{ ports: [{ protocol: "TCP", port: podPort }] }],
    },
  );
}

/** The one policy on what a bundle's pods may call. */
const calls = (bundle, namespace, spec, annotations) => networkPolicy(
  {
    name: `cloister-calls-${bundle}`,
    ...(namespace === "" ? {} : { namespace }),
    labels: { ...MANAGED_BY },
    ...(annotations === undefined ? {} : { annotations }),
  },
  spec,
);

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
 * It is one object, whatever the bundle calls. `kubectl apply` removes nothing
 * it is no longer given, so with an object for each connection, a connection
 * taken out of cluster.toml would go on being admitted.
 *
 * @param {string} bundle
 * @param {object} at
 * @param {string} at.namespace the bundle's pods' namespace, or "" when its manifest states none
 * @param {object} at.pods the selector of its pods there: `{}` for every pod of a namespace that is its own
 * @param {string[]} at.reached the namespaces its connections reach
 * @param {boolean} at.throughKnative whether one of them reaches a knative bundle
 */
export function mayCall(bundle, { namespace, pods, reached, throughKnative }) {
  const ownPods = Object.keys(pods).length === 0 ? [{ podSelector: {} }] : [];
  const to = throughKnative ? [{ namespaceSelector: {} }] : [...ownPods, ...reached.map(podsIn)];
  return calls(bundle, namespace, {
    podSelector: pods,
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
