// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a bundle's pods may call on Kubernetes (ADR-0078 §10): the one policy
// `cluster k8s` writes on it for each bundle it places
// (cli/lib/cluster/k8s-policies.mjs), and which calls go through with every
// policy it writes in force, after a change to cluster.toml too. The second is
// worked out here by the rules the API gives, as `kubectl explain
// networkpolicy.spec` prints them. dev/lowered-kind.sh makes such calls on a
// real cluster, whose network decides.
//
//   node --test cli/test/cluster/pod-calls.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import { stringify } from "smol-toml";

import { checkableBundle, normalizeConnections, placementFor } from "../../lib/cluster/connections.mjs";
import { lowerK8s } from "../../lib/cluster/emit-k8s.mjs";
import { knativeWorkload, kubernetesWorkload } from "../../lib/cluster/emit-workload.mjs";
import { ANY_HOST } from "../../lib/cluster/outside.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { editYaml, objectIn, objectsIn } from "../fixtures/parsed.mjs";

const CLUSTER = "pod-calls";
const ENV = "prod";
const KNATIVE_POD = "serving.knative.dev/service";

/** A bundle placed `kind` that serves port 8080, which a Knative Service's peers dial on 80. */
const bundle = (name, kind = "kubernetes", external = {}) => ({
  name, kind: "external", tier: "cluster",
  external: { image: `example.com/${name}:1`, ...external },
  ports: [{ name: "http", port: 8080, appProtocol: "art.http", expose: "cluster" }],
  placements: [{ env: ENV, kind, manifest: `${name}.yaml`, ...(kind === "knative" ? { ports: [{ name: "http", port: 80 }] } : {}) }],
});
const calling = (name, kind) => bundle(name, kind, { outside: ANY_HOST });
const connection = (from, name, target) => ({ from, name, appProtocol: "art.http", targets: [{ env: ENV, ...target }] });
/** A connection to another bundle, and one to a Service cloister does not place. */
const to = (from, target, name = target) => connection(from, name, { bundle: target, port: "http" });
const toService = (from, name, namespace) => connection(from, name, { kubernetesService: { name, namespace, port: 8080 } });

/** A bundle placed microvm, which reaches a kubernetes one through the node port `nodePort` gives that one's Service. */
const guest = (name) => ({
  name, kind: "external", tier: "cluster", external: { image: `example.com/${name}:1`, executionMode: "microvm" }, placements: [{ env: ENV, kind: "microvm" }],
});
const nodePort = (name) => (docs) => {
  const { spec } = objectIn(docs, "Service", name);
  spec.type = "NodePort";
  spec.ports[0].nodePort = 30080;
};

/** What the policies written for `name`'s calls admit: names looked up, the pods of a namespace, its own pods. */
const NAMES = { ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }] };
const podsOf = (namespace) => ({ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": namespace } } });
const OWN = { podSelector: {} };
const EVERY_POD = { namespaceSelector: {} };

/**
 * What `cluster k8s` writes for a cluster, from the manifests `cluster lower`
 * writes of it: its NetworkPolicies, and a pod of each bundle. `edit` changes a
 * bundle's manifest first, as its operator would.
 */
async function applied(bundles, connections = [], edit = {}) {
  const cluster = await parseTomlToCluster(stringify({ metadata: { name: CLUSTER, version: "0.0.1" }, bundles, connections }));
  const opts = { bundles: cluster.bundles, connections: cluster.connections, env: ENV, declared: cluster };
  const placed = cluster.bundles.filter((b) => ["kubernetes", "knative"].includes(placementFor(b, ENV)));
  const manifests = new Map(placed.map((b) => {
    const text = placementFor(b, ENV) === "knative" ? knativeWorkload(b, opts) : kubernetesWorkload(b, opts);
    return [b.name, edit[b.name] === undefined ? text : editYaml(text, edit[b.name])];
  }));
  const { files } = lowerK8s({
    cluster: cluster.metadata.name, bundles: cluster.bundles.map(checkableBundle), connections: normalizeConnections(cluster.connections), env: ENV,
    readManifest: (path) => manifests.get(path.replace(/\.yaml$/, "")),
  });
  const written = files.filter(({ path }) => path.endsWith("/20-networkpolicy.yaml"));
  assert.deepEqual(written.map(({ path }) => path.split("/")[0]).sort(), placed.map((b) => b.name).sort(), "each bundle's directory holds its policies");
  const policies = written.flatMap(({ content }) => objectsIn(content));
  // A rule that names no peer "matches all destinations", an empty list of them
  // too. So each names one, but for the rule on port 53.
  for (const { metadata, spec } of policies) for (const rule of spec.egress ?? []) if ((rule.to ?? []).length === 0) assert.deepEqual(rule, NAMES, metadata.name);
  const pods = Object.fromEntries(placed.map((b) => {
    const objects = objectsIn(manifests.get(b.name));
    if (placementFor(b, ENV) === "knative") {
      const { metadata } = objectIn(objects, "Service", b.name);
      return [b.name, { namespace: metadata.namespace, labels: { [KNATIVE_POD]: metadata.name } }];
    }
    return [b.name, { namespace: b.name, labels: objectIn(objects, "Deployment", b.name).spec.template.metadata.labels }];
  }));
  return { policies, pods };
}

/** The labels of each policy written for `bundle`: by whom, and for what. */
const writtenFor = (bundle) => ({
  "app.kubernetes.io/managed-by": "cloister", "cloister.art/cluster": CLUSTER, "cloister.art/env": ENV, "cloister.art/bundle": bundle,
});

/** The one policy on what bundle `name`'s pods may call. */
function callsOf({ policies }, name) {
  const found = policies.filter((p) => p.spec.policyTypes.includes("Egress") && p.metadata.name === `cloister-calls-${name}`);
  assert.equal(found.length, 1, name);
  return found[0];
}

/** Whether a label selector selects what has `labels`. */
function selects({ matchLabels = {}, matchExpressions = [], ...unread }, labels) {
  assert.deepEqual(unread, {});
  return Object.entries(matchLabels).every(([key, value]) => labels[key] === value) &&
    matchExpressions.every(({ key, operator }) => {
      assert.ok(["Exists", "DoesNotExist"].includes(operator), operator);
      return Object.hasOwn(labels, key) === (operator === "Exists");
    });
}

/** An address that is no pod's. */
const OUTSIDE = null;

/** Whether a rule's `peer`, in a policy of namespace `own`, names `pod`. */
function names({ namespaceSelector, podSelector, ...unread }, own, pod) {
  assert.deepEqual(unread, {});
  return (namespaceSelector === undefined ? pod.namespace === own : selects(namespaceSelector, { "kubernetes.io/metadata.name": pod.namespace })) &&
    (podSelector === undefined || selects(podSelector, pod.labels));
}

/**
 * Whether pod `from` gets through to `other`, a pod or OUTSIDE, at the TCP port
 * `port`, with `policies` in force. Each end is held by the policies that select
 * its pod: with none it admits everything, and else what a rule of any of them
 * admits.
 */
function goesThrough(policies, from, other, port) {
  const admits = (pod, type, theOther) => {
    const [rules, peers] = type === "Egress" ? ["egress", "to"] : ["ingress", "from"];
    const holding = policies.filter((p) => p.spec.policyTypes.includes(type) && p.metadata.namespace === pod.namespace && selects(p.spec.podSelector, pod.labels));
    if (holding.length === 0) return true;
    return holding.some(({ metadata, spec }) => (spec[rules] ?? []).some(({ [peers]: named = [], ports = [] }) =>
      (named.length === 0 || (theOther !== OUTSIDE && named.some((peer) => names(peer, metadata.namespace, theOther)))) &&
      (ports.length === 0 || ports.some((at) => at.protocol === "TCP" && at.port === port))));
  };
  return admits(from, "Egress", other) && (other === OUTSIDE || admits(other, "Ingress", from));
}

test("a call goes through where a connection declares it, and an undeclared one is refused at the bundle that makes it", async () => {
  const { policies, pods } = await applied(
    [bundle("app"), bundle("db"), bundle("client"), bundle("web", "knative"), bundle("stranger"), calling("caller")],
    [to("app", "db"), toService("app", "ledger", "ops"), to("client", "web"), to("web", "db")],
  );
  // Two pods that are no bundle's: the one behind the operator's Service, and Knative's ingress, which answers for web.
  const others = { ledger: { namespace: "ops", labels: { app: "ledger" } }, ingress: { namespace: "kourier-system", labels: { app: "ingress" } } };
  const rows = /** @type {const} */ ([
    ["app", "db", 8080, true],
    ["app", "ledger", 8080, true],
    ["client", "ingress", 8080, true],
    ["web", "db", 8080, true],
    // The port of a connection is held at the bundle it reaches.
    ["app", "db", 9090, false],
    // An undeclared call, where the other end is held, and where nothing of cloister's holds it.
    ["stranger", "db", 8080, false],
    ["stranger", "ledger", 8080, false],
    ["stranger", "ingress", 8080, false],
    ["stranger", "web", 8080, false],
    ["app", "ingress", 8080, false],
    ["web", "ledger", 8080, false],
    // A pod that is no bundle's is held by the bundle it calls, and a Knative Service holds nobody.
    ["ledger", "db", 8080, false],
    ["ledger", "web", 8080, true],
    ["ingress", "web", 8080, true],
    // A host outside, called by each kind of bundle, by one that declares it, and by a pod that is no bundle's.
    ["app", "outside", 443, false],
    ["client", "outside", 443, false],
    ["web", "outside", 443, false],
    ["stranger", "outside", 443, false],
    ["caller", "outside", 443, true],
    ["ledger", "outside", 443, true],
    // Any address answers at port 53, where names are looked up.
    ["app", "outside", 53, true],
    ["web", "outside", 53, true],
    // One that calls out reaches what holds nobody, and no bundle it declares no connection to.
    ["caller", "ledger", 8080, true],
    ["caller", "db", 8080, false],
  ]);
  const at = { ...pods, ...others, outside: OUTSIDE };
  assert.deepEqual(rows.map(([from, other, port]) => [from, other, port, goesThrough(policies, at[from], at[other], port)]), rows);
});

test("a kubernetes bundle's pods may call its own, those of each namespace its connections reach, and any address at port 53", async () => {
  const written = await applied(
    [bundle("app"), bundle("db"), bundle("cache")],
    [toService("app", "ledger", "ops"), to("app", "db"), to("app", "cache"), toService("app", "audit", "ops")],
  );
  const policy = (name, ...reached) => ({
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: `cloister-calls-${name}`, namespace: name, labels: writtenFor(name) },
    spec: { podSelector: {}, policyTypes: ["Egress"], egress: [{ to: [OWN, ...reached.map(podsOf)] }, NAMES] },
  });
  assert.deepEqual(callsOf(written, "app"), policy("app", "cache", "db", "ops"));
  // One that declares no connection calls nobody.
  assert.deepEqual(callsOf(written, "db"), policy("db"));
});

test("a kubernetes bundle is each pod its manifest runs: they call one another, and what the bundle's connections name", async () => {
  const { policies, pods } = await applied([bundle("app"), bundle("db"), bundle("web", "knative")], [to("app", "db"), to("web", "db")]);
  // A pod that the Service of its bundle does not select: a Job's, say, or a worker's.
  const [job, worker, beside] = ["db", "app", pods.web.namespace].map((namespace) => ({ namespace, labels: { app: "another" } }));
  const rows = /** @type {const} */ ([
    ["db's Job → db", job, pods.db, 8080, true],
    ["db's Job → db, at a port no peer dials", job, pods.db, 9090, true],
    ["db → its Job", pods.db, job, 8080, true],
    ["app's worker → db, by app's connection", worker, pods.db, 8080, true],
    ["app's worker → db, at another port", worker, pods.db, 9090, false],
    ["app's worker → db's Job, which db's Service does not select", worker, job, 8080, false],
    ["db's Job → app, which declares the connection to db", job, pods.app, 8080, false],
    ["app → db, at a port no peer dials", pods.app, pods.db, 9090, false],
    // The namespace of a knative bundle may hold what is no bundle's.
    ["web → db, by web's connection", pods.web, pods.db, 8080, true],
    ["a pod beside web → db", beside, pods.db, 8080, false],
  ]);
  assert.deepEqual(rows.map(([words, from, other, port]) => [words, goesThrough(policies, from, other, port)]), rows.map((row) => [row[0], row[4]]));
});

test("a bundle that calls a Knative Service may call any pod, since Knative's ingress answers for it", async () => {
  const written = await applied(
    [bundle("client"), bundle("db"), bundle("web", "knative"), bundle("api", "knative")],
    [to("client", "db"), to("client", "web"), to("web", "api"), to("api", "db")],
  );
  assert.deepEqual(callsOf(written, "client").spec.egress, [{ to: [EVERY_POD] }, NAMES]);
  assert.deepEqual(callsOf(written, "web").spec.egress, [{ to: [EVERY_POD] }, NAMES]);
  assert.deepEqual(callsOf(written, "api").spec.egress, [{ to: [podsOf("db")] }, NAMES]);
});

test("a knative bundle's policy holds its own Service's pods, in the namespace the Service states", async () => {
  const states = (namespace) => (docs) => {
    const { metadata } = objectIn(docs, "Service", "web");
    if (namespace === null) delete metadata.namespace;
    else metadata.namespace = namespace;
  };
  const held = async (kind, namespace) => callsOf(await applied([bundle("web", "knative", kind)], [], { web: states(namespace) }), "web");
  const shared = await held({}, "platform");
  assert.deepEqual(shared, {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: "cloister-calls-web", namespace: "platform", labels: writtenFor("web") },
    // The namespace may hold what is no bundle's, so its other pods are not admitted either. It calls nobody, so no rule names a pod.
    spec: { podSelector: { matchLabels: { [KNATIVE_POD]: "web" } }, policyTypes: ["Egress"], egress: [NAMES] },
  });
  // Where the Service states none, both go in the namespace they are applied in.
  assert.equal(Object.hasOwn((await held({}, null)).metadata, "namespace"), false);
  assert.equal(Object.hasOwn((await held({ outside: ANY_HOST }, null)).metadata, "namespace"), false);
  assert.equal((await held({ outside: ANY_HOST }, "platform")).metadata.namespace, "platform");
});

test("what a bundle calls is one policy under one name, whatever it declares, so applying its directory replaces the one before", async () => {
  const [app, db] = [bundle("app"), bundle("db")];
  const declared = callsOf(await applied([app, db], [to("app", "db")]), "app");
  const undeclared = callsOf(await applied([app, db]), "app");
  const outside = callsOf(await applied([calling("app"), db], [to("app", "db")]), "app");
  assert.deepEqual(undeclared.metadata, declared.metadata);
  assert.deepEqual(undeclared.spec.egress, [{ to: [OWN] }, NAMES]);
  const { annotations, ...metadata } = outside.metadata;
  assert.deepEqual(metadata, declared.metadata);
  assert.deepEqual(annotations, { "cloister.art/holds": 'no pod: the bundle declares outside = "any"' });
  // The policy of one that calls hosts outside selects no pod, whatever a pod's labels are.
  assert.deepEqual(outside.spec, {
    podSelector: { matchExpressions: [{ key: "cloister.art/no-pod", operator: "Exists" }, { key: "cloister.art/no-pod", operator: "DoesNotExist" }] },
    policyTypes: ["Egress"],
  });
  for (const labels of [{}, { app: "app" }, { "cloister.art/no-pod": "" }]) assert.equal(selects(outside.spec.podSelector, labels), false);
});

/**
 * The policies on a cluster once `kubectl apply` was given those of each run in
 * turn: an object replaces the one of its name, and none is removed.
 */
const onCluster = (...runs) => [...new Map(runs.flatMap(({ policies }) => policies).map((p) => [`${p.metadata.namespace}/${p.metadata.name}`, p])).values()];

test("what cluster.toml declares no more is refused once its directories are applied again, and what it still does goes through", async () => {
  const PORTS = [{ name: "http", port: 8080, appProtocol: "art.http", expose: "cluster" }, { name: "admin", port: 9090, appProtocol: "art.http", expose: "cluster" }];
  const bundles = [bundle("app"), calling("caller"), bundle("db"), { ...bundle("store"), ports: PORTS }, bundle("published"), guest("vm")];
  const store = (port) => connection("caller", "store", { bundle: "store", port });
  const first = await applied(bundles, [to("app", "db"), to("caller", "db"), store("http"), to("vm", "published")], { published: nodePort("published") });
  // caller calls db no more, and store at its other port. No microVM dials published any more.
  const again = await applied(bundles, [to("app", "db"), store("admin")]);
  const { app, caller, db, store: shop, published } = first.pods;
  const passerBy = { namespace: "default", labels: {} };
  const rows = /** @type {const} */ ([
    ["app → db", app, db, 8080, true, true],
    ["caller → db", caller, db, 8080, true, false],
    ["caller → store", caller, shop, 8080, true, false],
    ["caller → store's other port", caller, shop, 9090, false, true],
    ["a pod that is no bundle's → published", passerBy, published, 8080, true, false],
  ]);
  const now = (policies) => rows.map(([, from, other, port]) => goesThrough(policies, from, other, port));
  assert.deepEqual(now(onCluster(first)), rows.map((row) => row[4]));
  assert.deepEqual(now(onCluster(first, again)), rows.map((row) => row[5]));
  // And a bundle that declared a way out, and does no more, is held again.
  const held = await applied(bundles.map((b) => (b.name === "caller" ? bundle("caller") : b)));
  assert.deepEqual([onCluster(first), onCluster(first, held)].map((policies) => goesThrough(policies, caller, OUTSIDE, 443)), [true, false]);
});

test("every connection into a bundle is admitted, whatever each is called", async () => {
  // a's "b-c" and a-b's "c" are one text once joined, and Kubernetes takes neither of the other two in a name.
  const NAMES_TAKEN = [["a", "b-c"], ["a-b", "c"], ["d", "Orders DB_1"], ["e", 'the "main" one; from "a"']];
  const connections = [to("vm", "db"), ...NAMES_TAKEN.map(([from, name]) => to(from, "db", name))];
  const { policies, pods } = await applied([guest("vm"), ...NAMES_TAKEN.map(([name]) => bundle(name)), bundle("db")], connections, { db: nodePort("db") });
  // The dial through db's node port admits every source at that port, so each caller's own rule is looked at without it.
  const byPods = policies.map((p) => (p.spec.ingress === undefined ? p : { ...p, spec: { ...p.spec, ingress: p.spec.ingress.filter((rule) => rule.from !== undefined) } }));
  for (const [from] of NAMES_TAKEN) assert.equal(goesThrough(onCluster({ policies: byPods }), pods[from], pods.db, 8080), true, from);
  // An object's name is a DNS subdomain, and no two objects of a namespace share one.
  for (const { metadata } of policies) assert.match(metadata.name, /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
  assert.equal(onCluster({ policies }).length, policies.length);
  // The policy says which connection each of its rules is for, in their order.
  const { metadata, spec } = policies.find((p) => p.metadata.name === "cloister-admits-db");
  assert.equal(metadata.annotations["cloister.art/admits"],
    'connection "b-c" from "a"; connection "c" from "a-b"; connection "Orders DB_1" from "d"; connection "the \\"main\\" one; from \\"a\\"" from "e"; ' +
    'connection "db" from "vm", through a node port');
  assert.deepEqual(spec.ingress.map(({ from }) => from?.[0].namespaceSelector), [...NAMES_TAKEN.map(([from]) => podsOf(from).namespaceSelector), undefined]);
});

test("a Worker's connection is its host's pods' to call", async () => {
  const edge = { ...bundle("edge", "kubernetes", { args: ["serve", "/etc/workerd/config.capnp"] }), tier: "hypervisor", hypervisorRationale: "a fixture", workerdServiceName: "edge" };
  const inner = { name: "inner", kind: "workerd", tier: "cluster", workerdServiceName: "inner-worker", workerd: { host: "edge", env: [{ name: "DB", connection: "db" }] } };
  const { policies, pods } = await applied([edge, inner, bundle("db"), bundle("stranger")], [to("inner", "db")]);
  assert.deepEqual(callsOf({ policies }, "edge").spec.egress, [{ to: [OWN, podsOf("db")] }, NAMES]);
  assert.equal(goesThrough(policies, pods.edge, pods.db, 8080), true);
  assert.equal(goesThrough(policies, pods.stranger, pods.db, 8080), false);
  // The Worker has no pod, so no policy is its own.
  assert.deepEqual(policies.filter((p) => p.metadata.name === "cloister-calls-inner"), []);
});
