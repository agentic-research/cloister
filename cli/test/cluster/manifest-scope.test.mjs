// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a bundle's manifest may not hold, since it is the whole cluster's (ADR-0078
// §15): an object of a kind that is in no namespace, but for the bundle's own
// Namespace, an address that it lists for a Service, and what room it says there is
// for storage.
//
//   node --test cli/test/cluster/manifest-scope.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import { OF_THE_CLUSTER } from "../../lib/cluster/manifest-scope.mjs";
import { bundle, declared, HTTP, lowered } from "../fixtures/kubernetes-cluster.mjs";
import { editYaml, objectIn, objectsIn } from "../fixtures/parsed.mjs";

/** What `cluster k8s` makes of `bundles`, from the manifests `cluster lower` writes, each changed by its `edit`, and of these `extra` files beside them. */
async function k8s(bundles, edit = {}, extra = {}) {
  const { cluster, manifests } = await declared(bundles);
  for (const [name, change] of Object.entries(edit)) manifests[name] = editYaml(manifests[name], change);
  return lowered({ cluster, manifests: { ...manifests, ...extra } });
}

/** What it says there is of the whole cluster's, a line each, and nothing where it takes the manifests. */
async function saidOf(...given) {
  try {
    await k8s(...given);
    return [];
  } catch (error) {
    assert.match(error.message, /^a bundle's manifest holds what is in its own namespace, .* \(ADR-0078 §15\)/, "another check refuses it");
    return error.message.split("\n").filter((line) => line.startsWith('  bundle "')).map((line) => line.trimStart());
  }
}

const object = (apiVersion, kind, name = "it", more = {}) => ({ apiVersion, kind, metadata: { name, ...more } });
const holding = (...objects) => (docs) => { docs.push(...structuredClone(objects)); };
const RBAC = "rbac.authorization.k8s.io/v1";
const of = (name, kind, file = name) => `bundle "${name}" manifest ${file}.yaml: ${kind}`;

test("a bundle's manifest holds no object of a kind of Kubernetes' own or Knative's that is in no namespace, in a kubernetes bundle and in a Knative one", async () => {
  const stated = [
    ["v1", "PersistentVolume"], ["v1", "Node"], [RBAC, "ClusterRole"], [RBAC, "ClusterRoleBinding"], ["apiextensions.k8s.io/v1", "CustomResourceDefinition"],
    ["admissionregistration.k8s.io/v1", "MutatingWebhookConfiguration"], ["admissionregistration.k8s.io/v1", "ValidatingWebhookConfiguration"],
    ["admissionregistration.k8s.io/v1", "ValidatingAdmissionPolicyBinding"], ["apiregistration.k8s.io/v1", "APIService"], ["scheduling.k8s.io/v1", "PriorityClass"],
    ["storage.k8s.io/v1", "StorageClass"], ["networking.k8s.io/v1", "IngressClass"], ["node.k8s.io/v1", "RuntimeClass"],
    // Whatever the version.
    ["storage.k8s.io/v1beta1", "StorageClass"], ["resource.k8s.io/v1alpha3", "DeviceClass"],
    // Knative's own, by which a namespace has a name outside the cluster.
    ["networking.internal.knative.dev/v1alpha1", "ClusterDomainClaim"],
  ];
  const all = OF_THE_CLUSTER.filter(({ kind }) => kind !== "Namespace").map(({ group, kind }) => [group === "" ? "v1" : `${group}/v1`, kind]);
  assert.equal(all.length, 39);
  for (const placed of ["kubernetes", "knative"]) for (const [apiVersion, kind] of [...stated, ...all]) {
    assert.deepEqual(await saidOf([bundle("app", placed)], { app: holding(object(apiVersion, kind)) }), [of("app", `${kind} "it"`)], `${apiVersion} ${kind}, ${placed}`);
  }
});

test("an object that is the whole cluster's is so whatever namespace it states", async () => {
  for (const placed of ["kubernetes", "knative"]) for (const namespace of ["app", "other", "db", "", null]) {
    const said = await saidOf([bundle("app", placed), bundle("db")], { app: holding(object(RBAC, "ClusterRole", "it", { namespace })) });
    assert.deepEqual(said, [of("app", 'ClusterRole "it"')], `${placed}, ${namespace}`);
  }
});

test("a manifest may hold what is in a namespace, and cloister does not know a kind that is neither Kubernetes' own nor Knative's", async () => {
  const objects = [
    object("v1", "PersistentVolumeClaim"), object("v1", "ServiceAccount"), object(RBAC, "Role"), object(RBAC, "RoleBinding"),
    object("autoscaling/v2", "HorizontalPodAutoscaler"), object("policy/v1", "PodDisruptionBudget"), object("scheduling.k8s.io/v1beta1", "PodGroup"),
    // Of these, only the object that defines the kind says whether it is in a namespace.
    object("example.com/v1", "ClusterRole"), object("example.com/v1", "Namespace"), object("cert-manager.io/v1", "Certificate"),
  ];
  for (const placed of ["kubernetes", "knative"]) assert.deepEqual(await saidOf([bundle("app", placed)], { app: holding(...objects) }), [], placed);
});

test("a manifest may declare its bundle's own Namespace, and no other", async () => {
  const namespace = (name) => holding(object("v1", "Namespace", name));
  for (const placed of ["kubernetes", "knative"]) assert.deepEqual(await saidOf([bundle("app", placed)], { app: namespace("app") }), [], placed);
  await assert.rejects(k8s([bundle("app")], { app: namespace("shop") }), /^Error: bundle "app" manifest app\.yaml: declares Namespace "shop", but bundle "app" lives in namespace "app"/);
  assert.deepEqual(await saidOf([bundle("app", "knative")], { app: namespace("shop") }), [of("app", 'Namespace "shop"')]);
  // A Knative bundle's is the one that its Service states.
  const inShop = (docs) => { objectIn(docs, "Service", "app").metadata.namespace = "shop"; namespace("shop")(docs); };
  assert.deepEqual(await saidOf([bundle("app", "knative")], { app: inShop }), []);
  const inNone = (docs) => { inShop(docs); delete objectIn(docs, "Service", "app").metadata.namespace; };
  assert.deepEqual(await saidOf([bundle("app", "knative")], { app: inNone }), [of("app", 'Namespace "shop"')]);
});

test("a manifest lists no address for a Service to answer at or to send its callers to, in a kubernetes bundle and in a Knative one", async () => {
  const front = (externalIPs) => holding({ ...object("v1", "Service", "front"), spec: { selector: { app: "front" }, ports: [{ port: 80 }], externalIPs } });
  for (const placed of ["kubernetes", "knative"]) {
    // Another bundle's pod, a host outside the cluster, and a text where the API takes a list.
    for (const listed of [["10.244.1.7"], ["203.0.113.7", "10.244.1.7"], "203.0.113.7"]) {
      assert.deepEqual(await saidOf([bundle("app", placed)], { app: front(listed) }), [of("app", 'the addresses that Service "front" lists (externalIPs)')], `${placed}, ${JSON.stringify(listed)}`);
    }
    for (const none of [[], null, undefined]) assert.deepEqual(await saidOf([bundle("app", placed)], { app: front(none) }), [], `${placed}, ${JSON.stringify(none)}`);
    for (const [apiVersion, kind] of [["v1", "Endpoints"], ["discovery.k8s.io/v1", "EndpointSlice"], ["discovery.k8s.io/v1beta1", "EndpointSlice"]]) {
      assert.deepEqual(await saidOf([bundle("app", placed)], { app: holding(object(apiVersion, kind, "app")) }), [of("app", `the addresses that ${kind} "app" lists`)], `${placed}, ${apiVersion} ${kind}`);
    }
  }
  // That callers outside the cluster reach a port says nothing of the address at which they do.
  const edge = { ...bundle("app"), ports: [{ ...HTTP, expose: "edge" }] };
  const serving = (spec) => (docs) => { Object.assign(objectIn(docs, "Service", "app").spec, spec); };
  const listed = { externalIPs: ["203.0.113.7"] };
  for (const spec of [listed, { ...listed, type: "LoadBalancer" }]) assert.deepEqual(await saidOf([edge], { app: serving(spec) }), [of("app", 'the addresses that Service "app" lists (externalIPs)')]);
  for (const type of ["LoadBalancer", "NodePort"]) assert.deepEqual(await saidOf([edge], { app: serving({ type }) }), [], type);
  // A kind of such a name that is not Kubernetes' own is not read.
  assert.deepEqual(await saidOf([bundle("app")], { app: holding({ ...object("example.com/v1", "Service"), spec: listed }, object("example.com/v1", "Endpoints"), object("v1", "EndpointSlice")) }), []);
});

test("a manifest does not say what room the cluster's storage has, in a kubernetes bundle and in a Knative one", async () => {
  for (const placed of ["kubernetes", "knative"]) for (const version of ["v1", "v1beta1"]) {
    const said = await saidOf([bundle("app", placed)], { app: holding(object(`storage.k8s.io/${version}`, "CSIStorageCapacity", "disk")) });
    assert.deepEqual(said, [of("app", 'the room for storage that CSIStorageCapacity "disk" lists')], `${placed}, ${version}`);
  }
  await assert.rejects(k8s([bundle("app")], { app: holding(object("storage.k8s.io/v1", "CSIStorageCapacity")) }), (error) =>
    error.message.endsWith("\nTake each out of its manifest.\nWhat answers for the whole cluster, such as a controller with kinds of its own, is no bundle: apply all of it apart, and name its Service where a bundle calls it (kubernetesService, ADR-0069 §1)."));
});

test("each file of a bundle's placement is held so, a list in one and one that several bundles name among them", async () => {
  const listing = (one, ...files) => ({ ...one, placements: one.placements.map((row) => ({ ...row, extraManifests: files })) });
  const rights = editYaml("", holding({ apiVersion: "v1", kind: "List", items: [object(RBAC, "ClusterRole", "reads"), object(RBAC, "Role", "reads"), object(RBAC, "ClusterRoleBinding", "reads")] }));
  assert.deepEqual(await saidOf([listing(bundle("app"), "rights.yaml"), bundle("web")], {}, { rights }), [
    of("app", 'ClusterRole "reads"', "rights"), of("app", 'ClusterRoleBinding "reads"', "rights"),
  ]);
  // One export of a whole stack, in one namespace, whose Knative Services are two bundles'.
  const fns = [bundle("app", "knative"), bundle("fn", "knative")];
  const { manifests } = await declared(fns);
  const stack = (docs) => {
    docs.length = 0;
    docs.push(...objectsIn(manifests.app), ...objectsIn(manifests.fn), object("v1", "Namespace", "stack"), object("scheduling.k8s.io/v1", "PriorityClass", "first"));
    for (const { metadata } of docs) metadata.namespace = "stack";
  };
  assert.deepEqual(await saidOf(fns, { app: stack, fn: stack }), [of("app", 'PriorityClass "first"'), of("fn", 'PriorityClass "first"')]);
});

test("the refusal names each such thing at once, with what to do, and what it says may stay in a manifest is taken there", async () => {
  const wide = [
    object("apiextensions.k8s.io/v1", "CustomResourceDefinition", "widgets.example.com"), object(RBAC, "ClusterRole", "app"), object(RBAC, "ClusterRoleBinding", "app"),
    object("v1", "PersistentVolume", "data"), { ...object("v1", "Service", "front"), spec: { selector: { app: "front" }, externalIPs: ["203.0.113.7"] } },
    object("discovery.k8s.io/v1", "EndpointSlice", "front"), object("networking.internal.knative.dev/v1alpha1", "ClusterDomainClaim", "app.example.org"), object("scheduling.k8s.io/v1", "PriorityClass", "first"),
  ];
  const untold = (docs) => { delete objectIn(docs, "Deployment", "db").spec.template.spec.automountServiceAccountToken; };
  const APART = "Take each out of its manifest.\nAn object that is in no namespace is for whoever runs the cluster to apply, before these manifests and apart from them.";
  await assert.rejects(k8s([bundle("app"), bundle("db"), bundle("web", "knative")], { app: holding(...wide), db: untold, web: holding(object("v1", "Namespace", "shop")) }), (error) => {
    const [mine, tokens, ...more] = error.message.split("\na bundle's pods hold a token ");
    assert.deepEqual([more.length, tokens.includes('Deployment "db"')], [0, true], "what else there is to mend is said with it");
    assert.equal(mine, `\
a bundle's manifest holds what is in its own namespace, and nothing that is the whole cluster's (ADR-0078 §15). These are:
  bundle "app" manifest app.yaml: CustomResourceDefinition "widgets.example.com"
  bundle "app" manifest app.yaml: ClusterRole "app"
  bundle "app" manifest app.yaml: ClusterRoleBinding "app"
  bundle "app" manifest app.yaml: PersistentVolume "data"
  bundle "app" manifest app.yaml: the addresses that Service "front" lists (externalIPs)
  bundle "app" manifest app.yaml: the addresses that EndpointSlice "front" lists
  bundle "app" manifest app.yaml: ClusterDomainClaim "app.example.org"
  bundle "app" manifest app.yaml: PriorityClass "first"
  bundle "web" manifest web.yaml: Namespace "shop"
${APART}
What answers for the whole cluster, such as a controller with kinds of its own, is no bundle: apply all of it apart, and name its Service where a bundle calls it \
(kubernetesService, ADR-0069 §1).
What a bundle's account may do in the bundle's own namespace is for a Role and a RoleBinding, which its manifest may hold.
A pod takes a PersistentVolume by a claim (persistentVolumeClaim), which its manifest may hold. The volume is to name that claim (claimRef), since the first that fits takes one that names none, another bundle's too.
The cluster gives a Service its addresses. Where callers outside it reach a port (expose = "edge") of a bundle placed kubernetes, give that port's Service \
type LoadBalancer, or NodePort for a port of each node. One placed knative needs none for it, since Knative gives it a route. Whoever runs the cluster may apply a Service that lists \
an address, apart from these manifests.
The cluster writes by itself which pods answer for a Service, from its selector. A program that calls a host outside the cluster is given that host's address, and needs no Service for it.
A bundle's manifest asks for a name outside the cluster by a DomainMapping. Whoever runs the cluster gives the bundle's namespace that name, or lets each namespace take one \
(autocreate-cluster-domain-claims, in Knative's config-network).
A Knative bundle's manifest may declare the Namespace that its Service states (metadata.namespace), and no other.`);
    return true;
  });
  // Only a kind with something more to be done has more said of it.
  await assert.rejects(k8s([bundle("app")], { app: holding(wide.at(-1)) }), (error) => error.message.endsWith(`PriorityClass "first"\n${APART}`));
  const claiming = (docs) => {
    objectIn(docs, "Deployment", "app").spec.template.spec.volumes = [{ name: "data", persistentVolumeClaim: { claimName: "data" } }];
    docs.push({ ...object("v1", "PersistentVolumeClaim", "data"), spec: { volumeName: "data" } });
  };
  const binding = { ...object(RBAC, "RoleBinding", "app"), roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: "app" }, subjects: [{ kind: "ServiceAccount", name: "default" }] };
  const narrow = (docs) => { claiming(docs); holding({ ...object(RBAC, "Role", "app"), rules: [{ apiGroups: [""], resources: ["configmaps"], verbs: ["get"] }] }, binding)(docs); };
  assert.deepEqual(await saidOf([bundle("app")], { app: narrow }), []);
});
