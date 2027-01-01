// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Bundles placed on Kubernetes, what `cluster k8s` writes for them from the
// manifests `cluster lower` writes, and which calls go through with every
// NetworkPolicy of a cluster in force.
//
// The last is worked out by the rules the API gives, as `kubectl explain
// networkpolicy.spec` prints them. dev/lowered-kind.sh makes such calls on a
// real cluster, whose network decides. A field of a policy that is not read here
// is refused, so none is judged by a part of it.

import assert from "node:assert/strict";
import { stringify } from "smol-toml";

import { placementFor } from "../../lib/cluster/connections.mjs";
import { lowerK8s } from "../../lib/cluster/emit-k8s.mjs";
import { knativeWorkload, kubernetesWorkload } from "../../lib/cluster/emit-workload.mjs";
import { GATEWAY_WORKER } from "../../lib/cluster/gateway-host.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { editYaml, objectIn, objectsIn } from "./parsed.mjs";

export const CLUSTER = "pod-calls";
export const ENV = "prod";
export const KNATIVE_POD = "serving.knative.dev/service";

/** What a container says of itself whose bundle declares no need of root's (ADR-0078 §12): a value of its own each time, since a YAML writer gives one written twice as an alias. */
export const held = () => ({ allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" } });

/** The port a bundle serves, which a Knative Service's peers dial on 80. */
export const HTTP = Object.freeze({ name: "http", port: 8080, appProtocol: "art.http", expose: "cluster" });

/** A bundle placed `kind` that serves port 8080. */
export const bundle = (name, kind = "kubernetes", external = {}) => ({
  name, kind: "external", tier: "cluster",
  external: { image: `example.com/${name}:1`, ...external },
  ports: [{ ...HTTP }],
  placements: [{ env: ENV, kind, manifest: `${name}.yaml`, ...(kind === "knative" ? { ports: [{ name: "http", port: 80 }] } : {}) }],
});
/** A bundle that runs the gateway, placed on Kubernetes, and what stands for what that serves (`servedGateway`, generate.mjs). */
export const gatewayBundle = (name, external = {}) => ({
  ...bundle(name, "kubernetes", { state: "cloister-do", ...external }), tier: "hypervisor", hypervisorRationale: "Runs the gateway's Worker.", workerdServiceName: GATEWAY_WORKER,
});
export const SERVED = Object.freeze({ gateway: "{}\n", gatewayConfig: "# A config.\n", digest: `sha256:${"0".repeat(64)}` });
export const connection = (from, name, target) => ({ from, name, appProtocol: "art.http", targets: [{ env: ENV, ...target }] });
/** A connection to a port of another bundle, and one to a Service cloister does not place. */
export const to = (from, target, name = target, port = "http") => connection(from, name, { bundle: target, port });
export const toService = (from, name, namespace) => connection(from, name, { kubernetesService: { name, namespace, port: 8080 } });

/** A bundle placed microvm, which reaches a kubernetes one through the node port `nodePort` gives that one's Service. */
export const guest = (name) => ({
  name, kind: "external", tier: "cluster", external: { image: `example.com/${name}:1`, executionMode: "microvm" }, placements: [{ env: ENV, kind: "microvm" }],
});
export const nodePort = (name) => (docs) => {
  const { spec } = objectIn(docs, "Service", name);
  spec.type = "NodePort";
  spec.ports[0].nodePort = 30080;
};

/** What a policy that `cluster k8s` writes for a bundle's calls admits at port 53 of any address, where names are looked up. */
export const NAMES = { ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }] };

/** A cluster of `bundles` and `connections`, parsed. */
export const parsed = (bundles, connections = []) => parseTomlToCluster(stringify({ metadata: { name: CLUSTER, version: "0.0.1" }, bundles, connections }));

/** The same, and the manifests `cluster lower` writes for it, by bundle. */
export async function declared(bundles, connections) {
  const cluster = await parsed(bundles, connections);
  const opts = { bundles: cluster.bundles, connections: cluster.connections, env: ENV, declared: cluster };
  const placed = cluster.bundles.filter((b) => ["kubernetes", "knative"].includes(placementFor(b, ENV)));
  const manifests = Object.fromEntries(placed.map((b) => [b.name, placementFor(b, ENV) === "knative" ? knativeWorkload(b, opts) : kubernetesWorkload(b, opts)]));
  return { cluster, manifests };
}

/** What `cluster k8s` makes of a cluster and its manifests, as `declared` gives the two (`lowerK8s`). */
export const lowered = ({ cluster, manifests }) => lowerK8s({ cluster, env: ENV, served: SERVED, readManifest: (path) => manifests[path.replace(/\.yaml$/, "")] });

/**
 * What `cluster k8s` writes for a cluster, from the manifests `cluster lower`
 * writes of it: its NetworkPolicies, and a pod of each bundle. `edit` changes a
 * bundle's manifest first, as its operator would, and `theirs` are the policies
 * the manifests hold then.
 */
export async function applied(bundles, connections = [], edit = {}) {
  const { cluster, manifests } = await declared(bundles, connections);
  for (const [name, change] of Object.entries(edit)) manifests[name] = editYaml(manifests[name], change);
  const { files } = lowered({ cluster, manifests });
  const written = files.filter(({ path }) => path.endsWith("/20-networkpolicy.yaml"));
  assert.deepEqual(written.map(({ path }) => path.split("/")[0]).sort(), Object.keys(manifests).sort(), "each bundle's directory holds its policies");
  const policies = written.flatMap(({ content }) => objectsIn(content));
  // A rule that names no peer "matches all destinations", an empty list of them
  // too. So each names one, but for the rule on port 53.
  for (const { metadata, spec } of policies) for (const rule of spec.egress ?? []) if ((rule.to ?? []).length === 0) assert.deepEqual(rule, NAMES, metadata.name);
  const pods = Object.fromEntries(Object.entries(manifests).map(([name, text]) => {
    const objects = objectsIn(text);
    if (objects.some((o) => o.apiVersion.startsWith("serving.knative.dev/"))) {
      const { metadata } = objectIn(objects, "Service", name);
      return [name, { namespace: metadata.namespace, labels: { [KNATIVE_POD]: metadata.name } }];
    }
    const { metadata, spec } = objectIn(objects, "Deployment", name).spec.template;
    return [name, { namespace: name, labels: metadata.labels, ports: Object.fromEntries((spec.containers[0].ports ?? []).map((p) => [p.name, p.containerPort])) }];
  }));
  return { policies, pods, theirs: Object.values(manifests).flatMap(objectsIn).filter((o) => o.kind === "NetworkPolicy") };
}

/** Whether a label selector selects what has `labels`: what it requires is ANDed, and an empty one selects everything. */
export function selects({ matchLabels = {}, matchExpressions = [], ...unread }, labels) {
  assert.deepEqual(unread, {});
  return Object.entries(matchLabels).every(([key, value]) => labels[key] === value) &&
    matchExpressions.every(({ key, operator, values = [] }) => {
      assert.ok(["In", "Exists", "DoesNotExist"].includes(operator), operator);
      if (operator === "In") return Object.hasOwn(labels, key) && values.includes(labels[key]);
      return Object.hasOwn(labels, key) === (operator === "Exists");
    });
}

/** An address that is no pod's. */
export const OUTSIDE = null;

/** Whether a rule's `peer`, in a policy of namespace `own`, names `other`: a pod, or OUTSIDE, which is taken to be in every block of addresses. */
export function peerNames({ ipBlock, namespaceSelector, podSelector, ...unread }, own, other) {
  assert.deepEqual(unread, {});
  if (ipBlock !== undefined || other === OUTSIDE) return ipBlock !== undefined && other === OUTSIDE;
  return (namespaceSelector === undefined ? other.namespace === own : selects(namespaceSelector, { ...other.namespaceLabels, "kubernetes.io/metadata.name": other.namespace })) &&
    (podSelector === undefined || selects(podSelector, other.labels));
}

/** Whether a rule's `entry` admits a call at `port` over `protocol` to `pod`, whose containers name its ports. */
export function entryOpens({ protocol: over = "TCP", port: first, endPort, ...unread }, pod, port, protocol) {
  assert.deepEqual(unread, {});
  if (over !== protocol) return false;
  if (first === undefined) return true;
  const number = typeof first === "string" ? pod?.ports?.[first] : first;
  return number !== undefined && port >= number && port <= (endPort ?? number);
}

/**
 * Whether `from` gets through to `other`, each a pod or OUTSIDE, at `port`, with
 * `policies` in force. Each end that is a pod is held by the policies that select
 * it: with none it admits everything, and else what a rule of any of them admits.
 */
export function goesThrough(policies, from, other, port, protocol = "TCP") {
  const admits = (pod, type, theOther) => {
    const [rules, peers] = type === "Egress" ? ["egress", "to"] : ["ingress", "from"];
    const holding = policies.filter((p) => p.spec.policyTypes.includes(type) && p.metadata.namespace === pod.namespace && selects(p.spec.podSelector, pod.labels));
    if (holding.length === 0) return true;
    return holding.some(({ metadata, spec }) => (spec[rules] ?? []).some(({ [peers]: named = [], ports = [] }) =>
      (named.length === 0 || named.some((peer) => peerNames(peer, metadata.namespace, theOther))) &&
      (ports.length === 0 || ports.some((entry) => entryOpens(entry, other, port, protocol)))));
  };
  return (from === OUTSIDE || admits(from, "Egress", other)) && (other === OUTSIDE || admits(other, "Ingress", from));
}
