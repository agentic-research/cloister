// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What brings callers from outside the cluster to a Knative bundle (ADR-0070 §2): a
// route of Knative's, where its port has `expose = "edge"`, and nothing else that its
// manifest holds.
//
//   node --test cli/test/cluster/knative-routes.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import { bundle, declared, HTTP, lowered } from "../fixtures/kubernetes-cluster.mjs";
import { editYaml, objectIn, objectsIn } from "../fixtures/parsed.mjs";

/** What `cluster k8s` makes of `bundles`, from the manifests `cluster lower` writes, each changed by its `edit`. */
async function k8s(bundles, edit = {}) {
  // A bundle that exposes no port has its operator's own Knative Service: `cluster
  // lower` writes one for a bundle with a port alone.
  const ports = (one, expose) => ({ ...one, ports: one.ports.map((port) => ({ ...port, expose: expose(port) })) });
  const { cluster, manifests } = await declared(bundles.map((one) => ports(one, (port) => (port.expose === "none" ? "cluster" : port.expose))));
  for (const [name, change] of Object.entries(edit)) manifests[name] = editYaml(manifests[name], change);
  const exposed = (name) => bundles.find((one) => one.name === name).ports[0].expose;
  return lowered({ cluster: { ...cluster, bundles: cluster.bundles.map((one) => ports(one, () => exposed(one.name))) }, manifests });
}

/** What it says of the ways in from outside, a line each, and nothing where it takes the manifests. */
async function saidOf(...given) {
  try {
    await k8s(...given);
    return [];
  } catch (error) {
    assert.match(error.message, /^callers from outside the cluster reach a Knative bundle by a route of Knative's, .* \(ADR-0070 §2\)/, "another check refuses it");
    return error.message.split("\n").filter((line) => line.startsWith('  bundle "')).map((line) => line.trimStart());
  }
}

const SERVING = "serving.knative.dev/v1";
const LABEL = "networking.knative.dev/visibility";
const object = (apiVersion, kind, name, spec, metadata) => ({ apiVersion, kind, metadata: { name, ...metadata }, spec });
const holding = (...objects) => (docs) => { docs.push(...structuredClone(objects)); };
const of = (name, what) => `bundle "${name}" manifest ${name}.yaml: ${what}`;
/** A bundle placed `kind` whose port has this `expose`. */
const app = (expose, name = "app", kind = "knative") => ({ ...bundle(name, kind), ports: [{ ...HTTP, expose }] });

const route = (traffic, metadata) => object(SERVING, "Route", "more", { traffic }, metadata);
const mapping = (ref, metadata) => object("serving.knative.dev/v1beta1", "DomainMapping", "app.example.org", { ref: { apiVersion: SERVING, kind: "Service", name: "app", ...ref } }, metadata);
const gatewayRoute = (kind) => object("gateway.networking.k8s.io/v1", kind, "way", { rules: [{ backendRefs: [{ name: "pods", port: 80 }] }] });
const grant = (...kinds) => object("gateway.networking.k8s.io/v1beta1", "ReferenceGrant", "from-ops", { from: [{ kind: "HTTPRoute", namespace: "ops" }], to: kinds.map((kind) => ({ group: "", kind })) });
const pods = (spec) => object("v1", "Service", "pods", { selector: { "serving.knative.dev/service": "app" }, ports: [{ port: 80, targetPort: 8080 }], ...spec });

/** What leads callers from outside to a core Service, or to what does not say whose it is, and how each is told. */
const ANOTHER_WAY = [
  [object("networking.k8s.io/v1", "Ingress", "way", { rules: [] }), 'Ingress "way"'],
  [object("networking.internal.knative.dev/v1alpha1", "Ingress", "way", { rules: [] }), 'Ingress "way"'],
  ...["HTTPRoute", "GRPCRoute", "TLSRoute", "TCPRoute", "UDPRoute"].map((kind) => [gatewayRoute(kind), `${kind} "way"`]),
  [grant("Secret", "Service"), 'ReferenceGrant "from-ops"'],
  [pods({ type: "NodePort" }), 'Service "pods", of type NodePort'], [pods({ type: "LoadBalancer" }), 'Service "pods", of type LoadBalancer'],
  [mapping({ apiVersion: "v1", name: "pods" }), 'DomainMapping "app.example.org", which leads to Service "pods" (v1)'],
  [mapping({ apiVersion: "v1" }), 'DomainMapping "app.example.org", which leads to Service "app" (v1)'],
  ...["app-00001", "app"].map((name) => [route([{ revisionName: name, percent: 100 }]), `Route "more", which leads to Revision "${name}" (${SERVING})`]),
];
/** What leads them to the bundle's Knative Service by its name. */
const BY_ITS_NAME = [
  [mapping({}), `DomainMapping "app.example.org", which leads to Service "app" (${SERVING})`],
  [mapping({}, { labels: { [LABEL]: "cluster-local" } }), `DomainMapping "app.example.org", which leads to Service "app" (${SERVING})`],
  [mapping({ kind: "Route" }), `DomainMapping "app.example.org", which leads to Route "app" (${SERVING})`],
  [route([{ configurationName: "app", percent: 100 }]), `Route "more", which leads to Configuration "app" (${SERVING})`],
];

test("callers from outside the cluster reach a Knative bundle by a route of Knative's where its port says so, and by nothing else in its manifest", async () => {
  for (const [one, said] of ANOTHER_WAY) for (const expose of ["edge", "cluster", "none"]) {
    assert.deepEqual(await saidOf([app(expose)], { app: holding(one) }), [of("app", said)], `${said}, expose = ${expose}`);
  }
  for (const [one, said] of BY_ITS_NAME) for (const [expose, told] of [["edge", []], ["cluster", [said]], ["none", [said]]]) {
    assert.deepEqual(await saidOf([app(expose)], { app: holding(one) }), told.map((it) => of("app", it)), `${said}, expose = ${expose}`);
  }
});

test("a Knative bundle that exposes no port says that its Service is the cluster's alone", async () => {
  const unlabelled = (docs) => { delete objectIn(docs, "Service", "app").metadata.labels[LABEL]; };
  await assert.rejects(k8s([app("none")], { app: unlabelled }), new Error(
    `bundle "app" manifest app.yaml: Knative Service "app" is not labelled ${LABEL}: cluster-local, so Knative gives it a route from outside the cluster, and bundle "app" ` +
      'exposes no port. Add the label to its metadata.labels, or declare the port, with expose = "edge" if that is intended',
  ));
  assert.deepEqual(await saidOf([app("none")]), []);
});

test("what leads nobody in from outside is taken, whatever the port says", async () => {
  const local = { labels: { [LABEL]: "cluster-local" } };
  const quiet = [
    route([{ configurationName: "app", percent: 90 }, { revisionName: "app-00001", percent: 10 }], local), grant("Secret"), pods({}), pods({ type: "ClusterIP" }),
    object("gateway.networking.k8s.io/v1", "Gateway", "door", { gatewayClassName: "eg", listeners: [] }),
    // A kind of such a name that is another's is not read.
    ...["Ingress", "Route", "HTTPRoute"].map((kind) => object("example.com/v1", kind, "other", {})),
  ];
  for (const expose of ["edge", "cluster", "none"]) for (const one of quiet) assert.deepEqual(await saidOf([app(expose)], { app: holding(one) }), [], `${one.kind}, expose = ${expose}`);
  // The label with another value, or as an annotation, is not that.
  for (const metadata of [{ labels: { [LABEL]: "" } }, { labels: { [LABEL]: "cluster" } }, { annotations: { [LABEL]: "cluster-local" } }]) {
    assert.deepEqual((await saidOf([app("cluster")], { app: holding(route([{ configurationName: "app" }], metadata)) })).length, 1, JSON.stringify(metadata));
  }
});

test("a Route and a DomainMapping lead to a Knative Service of their own namespace, and each is held to that one's port", async () => {
  // One export of a whole stack, which both bundles name, in one namespace.
  const [shown, kept] = [app("edge", "shown"), app("cluster", "kept")];
  const { manifests } = await declared([shown, kept]);
  const stack = (...objects) => (docs) => {
    docs.length = 0;
    docs.push(...objectsIn(manifests.shown), ...objectsIn(manifests.kept), ...structuredClone(objects));
    for (const { metadata } of docs) metadata.namespace = "stack";
  };
  const inStack = async (...objects) => saidOf([shown, kept], { shown: stack(...objects), kept: stack(...objects) });
  assert.deepEqual(await inStack(mapping({ name: "shown" }), route([{ configurationName: "shown", percent: 100 }])), []);
  const both = [mapping({ name: "kept" }), route([{ configurationName: "shown", percent: 50 }, { configurationName: "kept", percent: 50 }])];
  const said = [`DomainMapping "app.example.org", which leads to Service "kept" (${SERVING})`, `Route "more", which leads to Configuration "kept" (${SERVING})`];
  assert.deepEqual(await inStack(...both), ["shown", "kept"].flatMap((name) => said.map((it) => of(name, it))));
  assert.deepEqual(await inStack(route([{ configurationName: "kept", percent: 50 }, { configurationName: "shown", percent: 50 }])), ["shown", "kept"].map((name) => of(name, said[1])));
  // In another namespace the name is another Service's.
  assert.deepEqual(await saidOf([shown, kept], { kept: holding(mapping({ name: "shown" })) }), [of("kept", `DomainMapping "app.example.org", which leads to Service "shown" (${SERVING})`)]);
  // A bundle whose Service states none may hold an object that states one, which is where that is read.
  const unstated = (one) => (docs) => { delete objectIn(docs, "Service", "kept").metadata.namespace; docs.push(structuredClone(one)); };
  const stating = (namespace) => ({ ...mapping({ name: "shown" }), metadata: { name: "app.example.org", namespace } });
  assert.deepEqual(await saidOf([shown, kept], { kept: unstated(stating("shown")) }), []);
  assert.deepEqual((await saidOf([shown, kept], { kept: unstated(stating("other")) })).length, 1);
  // The name is the Service's, which may not be its bundle's.
  const called = (name) => (docs) => { objectIn(docs, "Service", "shown").metadata.name = "front"; docs.push(mapping({ name })); };
  assert.deepEqual(await saidOf([shown], { shown: called("front") }), []);
  assert.deepEqual(await saidOf([shown], { shown: called("shown") }), [of("shown", `DomainMapping "app.example.org", which leads to Service "shown" (${SERVING})`)]);
});

test("who calls a kubernetes bundle is its policies' to say, so its manifest may hold each of them", async () => {
  for (const expose of ["edge", "cluster"]) for (const [one] of [...ANOTHER_WAY, ...BY_ITS_NAME].filter(([{ kind }]) => kind !== "Service")) {
    assert.deepEqual(await saidOf([app(expose, "app", "kubernetes")], { app: holding(one) }), [], `${one.kind}, expose = ${expose}`);
  }
});

test("each way in is told at once, with what a port with expose = \"edge\" admits and what is the cluster's", async () => {
  await assert.rejects(k8s([app("cluster")], { app: holding(mapping({}), object("networking.internal.knative.dev/v1alpha1", "Ingress", "way", {}), pods({ type: "NodePort" }), mapping({ apiVersion: undefined })) }), new Error([
    'callers from outside the cluster reach a Knative bundle by a route of Knative\'s, where its port has expose = "edge" (ADR-0070 §2). These would bring them in otherwise:',
    `  ${of("app", `DomainMapping "app.example.org", which leads to Service "app" (${SERVING})`)}`, `  ${of("app", 'Ingress "way"')}`, `  ${of("app", 'Service "pods", of type NodePort')}`,
    `  ${of("app", 'DomainMapping "app.example.org", which leads to Service "app" (no apiVersion)')}`,
    "Take each out of its manifest.",
    'Where a bundle\'s port has expose = "edge", a DomainMapping may name its Knative Service (spec.ref), and a Route its Configuration (configurationName), which has that Service\'s name. ' +
      `A Route with the label ${LABEL}: cluster-local leads nobody in from outside.`,
    "Knative makes an Ingress of its own (networking.internal.knative.dev) of each Route.",
    "Knative's own ingress is what answers for a Knative Service. Whoever runs the cluster may put another in front of that, apart from these manifests.",
  ].join("\n")));
});
