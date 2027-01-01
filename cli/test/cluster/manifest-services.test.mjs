// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Services of a kubernetes bundle's manifest (ADR-0070 §2, amendment of
// 2026-12-31): which of them present the ports cluster.toml declares, which pods
// answer there, what they may publish, and which of them another bundle's
// containers may name (cli/lib/cluster/manifest-services.mjs). Who gets through to
// which pod is worked out with every policy `cluster k8s` writes in force
// (cli/test/fixtures/kubernetes-cluster.mjs). dev/lowered-kind.sh makes such calls
// on a real cluster.
//
//   node --test cli/test/cluster/manifest-services.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import { bridgedEdges } from "../../lib/cluster/emit-k8s.mjs";
import { clusterGraph } from "../../lib/cluster/graph.mjs";
import { ENV, HTTP, OUTSIDE, bundle, declared, goesThrough, guest, held, lowered, nodePort, to } from "../fixtures/kubernetes-cluster.mjs";
import { editYaml, headerOf, objectIn, objectsIn } from "../fixtures/parsed.mjs";

const NAME = "app.kubernetes.io/name";
const POD_NAME = "statefulset.kubernetes.io/pod-name";

/** A Deployment whose pods have `labels`, and give their ports these names. */
const workload = (name, labels, ports) => ({
  apiVersion: "apps/v1", kind: "Deployment", metadata: { name },
  spec: {
    selector: { matchLabels: { ...labels } },
    template: {
      metadata: { labels: { ...labels } },
      spec: { automountServiceAccountToken: false, containers: [{ name, image: `example.com/${name}:1`, ports: Object.entries(ports).map(([port, containerPort]) => ({ name: port, containerPort })), securityContext: held() }] },
    },
  },
});
const service = (name, selector, ports, spec = {}) => ({ apiVersion: "v1", kind: "Service", metadata: { name }, spec: { selector: { ...selector }, ports, ...spec } });
/** A Service port that presents shop's declared port "http", and one of that name and number that does not. */
const http = (more = {}) => ({ name: "http", port: 8080, appProtocol: "art.http", ...more });
const unmarked = (more = {}) => ({ name: "http", port: 8080, ...more });
const ADMIN = { ...HTTP, name: "admin", port: 9090 };

const EDGE = { ...HTTP, expose: "edge" };
const admin = (more = {}) => ({ name: "admin", port: 9090, appProtocol: "art.http", ...more });

const WEB = { [NAME]: "web" };
const web = workload("web", WEB, { http: 8080, admin: 9090 });
const webService = service("web", WEB, [http()]);
const headless = (targetPort) => service("web", WEB, [http({ targetPort })], { clusterIP: "None" });

/**
 * What `cluster k8s` makes of a cluster whose bundle shop has `objects` for its
 * manifest. orders declares a connection to shop's port "http", and `more` is what
 * else is declared.
 */
async function shop(objects, { ports = [HTTP], bundles = [], connections = [], orders = {}, edit = {} } = {}) {
  const { cluster, manifests } = await declared([{ ...bundle("shop"), ports }, bundle("orders", "kubernetes", orders), ...bundles], [to("orders", "shop"), ...connections]);
  manifests.shop = editYaml(manifests.shop, (docs) => { docs.splice(0, docs.length, ...objects); });
  for (const [name, change] of Object.entries(edit)) manifests[name] = change(manifests[name]);
  const made = lowered({ cluster, manifests });
  const policies = made.files.filter(({ path }) => path.endsWith("/20-networkpolicy.yaml")).flatMap(({ content }) => objectsIn(content));
  return { ...made, policies, admits: policies.find(({ metadata }) => metadata.name === "cloister-admits-shop").spec };
}
const refused = (promise, message) => assert.rejects(promise, new Error(`bundle "shop" manifest shop.yaml: ${message}`));

// ── which pods answer, and at which ports ─────────────────────────────────

/** Each number a pod of these manifests may listen at. */
const NUMBERS = [5556, 8080, 8081, 9090];
const podOf = ({ spec: { template } }) => ({
  namespace: "shop", labels: template.metadata.labels, ports: Object.fromEntries(template.spec.containers[0].ports.map((p) => [p.name, p.containerPort])),
});
/** The same of the Deployment `name` in a manifest's text. */
const podAt = (text, name) => ({ ...podOf(objectIn(objectsIn(text), "Deployment", name)), namespace: name });
const one = (labels) => ({ matchLabels: labels });
const eitherOf = (key, ...values) => ({ key, operator: "In", values });

/**
 * What it is, the manifest, the pods the policy on callers selects with the ports
 * its one rule lists, and where orders gets through to each pod, `made` among them
 * where a controller makes it.
 */
const ARRANGEMENTS = [
  ["one Service", [web, webService], [one(WEB), 8080], { web: [8080] }],
  ["a headless one, which its pods answer for themselves", [web, service("web", WEB, [http({ targetPort: "http" })], { clusterIP: "None" })], [one(WEB), "http"], { web: [8080] }],
  ["a headless one beside one with an address", [web, webService, service("web-pods", WEB, [http()], { clusterIP: "None" })], [one(WEB), 8080], { web: [8080] }],
  ["one for metrics beside it", [web, webService, service("web-metrics", WEB, [{ name: "metrics", port: 9090, targetPort: "admin" }])], [one(WEB), 8080], { web: [8080] }],
  ["one that sends the declared port to another port of the pods", [web, webService, service("web-internal", WEB, [http({ targetPort: "admin" })])], [one(WEB), 8080, "admin"], { web: [8080, 9090] }],
  ["one for each of two workloads", [
    web, webService, workload("replica", { [NAME]: "replica" }, { http: 8080, admin: 9090 }), service("replica", { [NAME]: "replica" }, [http()]),
  ], [{ matchExpressions: [eitherOf(NAME, "replica", "web")] }, 8080], { web: [8080], replica: [8080] }],
  ["one for each of two workloads that number the port otherwise, by its name", [
    web, service("web", WEB, [http({ targetPort: "http" })]),
    workload("replica", { [NAME]: "replica" }, { http: 8081, admin: 8080 }), service("replica", { [NAME]: "replica" }, [http({ targetPort: "http" })]),
  ], [{ matchExpressions: [eitherOf(NAME, "replica", "web")] }, "http"], { web: [8080], replica: [8081] }],
  ["one for each of two workloads, by a number in one and its name in the other", [
    web, webService, workload("replica", { [NAME]: "replica" }, { http: 8080 }), service("replica", { [NAME]: "replica" }, [http({ targetPort: "http" })]),
  ], [{ matchExpressions: [eitherOf(NAME, "replica", "web")] }, 8080, "http"], { web: [8080], replica: [8080] }],
  ["one for each of two of three workloads with a label in common", [
    ...["reads", "writes"].flatMap((role) => [workload(role, { app: "shop", role }, { http: 8080 }), service(role, { role, app: "shop" }, [http()])]),
    workload("sweeper", { app: "shop", role: "sweeps" }, { http: 8080 }),
  ], [{ matchLabels: { app: "shop" }, matchExpressions: [eitherOf("role", "reads", "writes")] }, 8080], { reads: [8080], writes: [8080], sweeper: [] }],
  ["one for some of the pods another selects", [
    web, webService, workload("primary", { ...WEB, role: "primary" }, { http: 8080 }), service("web-primary", { ...WEB, role: "primary" }, [http()]),
  ], [one(WEB), 8080], { web: [8080], primary: [8080] }],
  ["one for each pod, by a label its controller gives it", [
    { ...web, kind: "StatefulSet" }, ...["web-0", "web-1"].map((pod) => service(pod, { [POD_NAME]: pod }, [http()])),
  ], [{ matchExpressions: [eitherOf(POD_NAME, "web-0", "web-1")] }, 8080], { "web-0": [8080], "web-2": [] },
  Object.fromEntries(["web-0", "web-2"].map((pod) => [pod, { ...podOf(web), labels: { ...WEB, [POD_NAME]: pod } }]))],
  ["one for pods that no manifest shows", [service("web", WEB, [http({ targetPort: "http" })])], [one(WEB), "http"], { made: [8081] }, { made: { namespace: "shop", labels: { ...WEB, by: "a controller" }, ports: { http: 8081 } } }],
  ["one for the bundle's own use, on other pods", [
    web, webService, workload("cache", { [NAME]: "cache" }, { cache: 9090 }), service("cache", { [NAME]: "cache" }, [{ port: 9090 }]),
  ], [one(WEB), 8080], { web: [8080], cache: [] }],
  ["one whose port has the declared name, and another number", [
    web, webService, workload("dex", { [NAME]: "dex" }, { http: 5556 }), service("dex", { [NAME]: "dex" }, [http({ port: 5556 })]),
  ], [one(WEB), 8080], { web: [8080], dex: [] }],
  ["one whose port has the declared name and number, and no appProtocol", [
    web, webService, workload("dex", { [NAME]: "dex" }, { http: 8080 }), service("dex", { [NAME]: "dex" }, [unmarked()]),
  ], [one(WEB), 8080], { web: [8080], dex: [] }],
];
const ORDERS = { namespace: "orders", labels: { [NAME]: "orders" } };
const PASSER_BY = { namespace: "elsewhere", labels: {} };

for (const [what, objects, [podSelector, ...ports], reached, made = {}] of ARRANGEMENTS) {
  test(`a declared caller gets through where a Service presents its port, and nowhere else: ${what}`, async () => {
    const { policies, admits } = await shop(objects);
    assert.deepEqual([admits.podSelector, admits.ingress.map((rule) => rule.ports)], [podSelector, [ports.map((port) => ({ protocol: "TCP", port }))]]);
    const pods = { ...Object.fromEntries(objects.filter((o) => o.kind === "Deployment").map((o) => [o.metadata.name, podOf(o)])), ...made };
    const to = (from) => Object.fromEntries(Object.entries(pods).map(([name, pod]) => [name, NUMBERS.filter((port) => goesThrough(policies, from, pod, port))]));
    assert.deepEqual(to(ORDERS), reached);
    for (const other of [PASSER_BY, OUTSIDE]) assert.deepEqual(Object.values(to(other)).flat(), []);
    // The bundle's own pods call one another, by a Service that presents nothing too.
    for (const own of Object.values(pods)) assert.deepEqual(Object.values(to(own)), Object.values(pods).map(() => NUMBERS));
  });
}

test("a manifest's ports and types are read as the API reads them where they are not set", async () => {
  const plain = await shop([web, webService]);
  for (const more of [{ targetPort: 0 }, { targetPort: "" }, { targetPort: null }, { protocol: "" }, { protocol: null }, { protocol: "TCP" }]) {
    assert.deepEqual((await shop([web, service("web", WEB, [http(more)])])).admits, plain.admits, JSON.stringify(more));
  }
  for (const spec of [{ type: "" }, { type: null }, { type: "ClusterIP" }, { clusterIP: "" }, { clusterIP: "None" }, { clusterIP: "10.96.0.12" }, { externalIPs: null }, { externalIPs: [] }]) {
    assert.deepEqual((await shop([web, service("web", WEB, [http()], spec)])).admits, plain.admits, JSON.stringify(spec));
  }
  for (const more of [{ protocol: "" }, { protocol: null }, { protocol: "TCP" }, { hostPort: 80 }, { hostPort: 80, protocol: "" }]) {
    const pods = workload("web", WEB, { http: 8080 });
    Object.assign(pods.spec.template.spec.containers[0].ports[0], more);
    assert.deepEqual((await shop([pods, headless("http")], { ports: [EDGE] })).admits.podSelector, one(WEB), JSON.stringify(more));
  }
});

// ── what is refused, by name ──────────────────────────────────────────────

const none = (found) =>
  `no Service presents port "http" of bundle "shop", which cluster.toml declares with expose "cluster". ${found}. ` +
  'A Service presents it with a TCP port that has name "http", port 8080 and appProtocol "art.http"';
const IGNORED = `which "is ignored for services with clusterIP=None, and should be omitted or set equal to the 'port' field" (ServicePort.targetPort, core/v1)`;
const NO_PODS = 'so "the service is assumed to have an external process managing its endpoints" (ServiceSpec.selector, core/v1), and nothing says that bundle "shop"\'s pods answer there. Give it the labels of the pods that do';
const ONE_POLICY = 'one NetworkPolicy says who may call bundle "shop", and ';
const reachedToo = (port, at, one, other) =>
  `${ONE_POLICY}each of its rules holds for every pod it selects. So the callers of port "${port}" would reach port ${JSON.stringify(at)} of the pods that Service "${one}" selects, where no ` +
  `Service sends them: Service "${other}" sends "${port}" to that port of its own. Name the port in the containers that answer it, and give that name as the targetPort of each Service ` +
  `that presents "${port}", so that the rule opens the port of that name alone. Or make what one of the two selects a bundle of its own`;
const beside = (...more) => [web, webService, ...more];

for (const [what, objects, says, options] of [
  ["no Service", [web], none("The manifest holds no core v1 Service")],
  ["none with a port of the declared name", [web, service("web", WEB, [http({ name: "web" })]), service("web-admin", WEB, [{ port: 9090 }])], none('Service "web" has no port "http", and Service "web-admin" has no port "http"')],
  ["one that differs in each part, and one with no such port", [web, service("web", WEB, [{ name: "http", port: 80, protocol: "UDP" }]), service("web-admin", WEB, [{ port: 9090 }])],
    none('Service "web" port "http" has port 80 and has appProtocol null and has protocol "UDP"')],
  ["a headless one of another number", [web, service("web", WEB, [http({ port: 80 })], { clusterIP: "None" })], none('Service "web" port "http" has port 80')],
  ["a headless one whose pods answer at another number", [web, headless(9090)], none(`Service "web" port "http" has targetPort 9090, ${IGNORED}`)],
  ["a headless one whose pods answer at another number, by its name", [web, headless("admin")], none(`Service "web" port "http" has targetPort "admin", ${IGNORED}`)],
  ["a headless one whose pods no manifest shows, by a name", [headless("http")], none(`Service "web" port "http" has targetPort "http", ${IGNORED}`)],
  ["one for a name outside the cluster", beside({ apiVersion: "v1", kind: "Service", metadata: { name: "db" }, spec: { type: "ExternalName", externalName: "db.example.com" } }),
    'Service "db" has type "ExternalName", which "consists of only a reference to an external name" with "no exposing or proxying of any pods involved" (ServiceType, core/v1), so a caller ' +
      'that dials it does not reach bundle "shop"\'s pods. Give it a selector in place of the type, or take it out and give the containers that dial it the name it stands for'],
  ["one that selects no pod", beside({ apiVersion: "v1", kind: "Service", metadata: { name: "db" }, spec: { ports: [{ port: 5432 }] } }), `Service "db" has no spec.selector, ${NO_PODS}`],
  ["one whose selector is empty", beside(service("db", {}, [{ port: 5432 }])), `Service "db" has no spec.selector, ${NO_PODS}`],
  ["one of a type the API does not define", beside(service("web-public", WEB, [http()], { type: "Nodeport" })),
    'Service "web-public" has type "Nodeport", which is not a type the API defines (ClusterIP, NodePort, LoadBalancer, ExternalName: ServiceType, core/v1)'],
  ["two of one name", beside(service("web", WEB, [http()], { clusterIP: "None" })), 'Service "web" is defined twice, and the one applied last replaces the other. Leave one'],
  ["two whose pods no one selector names", beside(service("web-2", { app: "two" }, [http()])),
    `${ONE_POLICY}no one selector names the pods that answer for it: Service "web" selects {"${NAME}":"web"}, and Service "web-2" selects {"app":"two"}. ` +
      "One does where the Services that present its declared ports select by the same labels, but for the value of one. Or make what one of them selects a bundle of its own"],
  ["two whose labels differ in two values", [service("a", { app: "a", role: "a" }, [http()]), service("b", { app: "b", role: "b" }, [http()])],
    `${ONE_POLICY}no one selector names the pods that answer for it: Service "a" selects {"app":"a","role":"a"}, and Service "b" selects {"app":"b","role":"b"}. ` +
      "One does where the Services that present its declared ports select by the same labels, but for the value of one. Or make what one of them selects a bundle of its own"],
  ["three, of which one differs from another in one label and from the third in another", [["shop", "a"], ["shop", "b"], ["till", "a"]].map(([app, role]) => service(`${app}-${role}`, { app, role }, [http()])),
    `${ONE_POLICY}no one selector names the pods that answer for it: Service "shop-a" selects {"app":"shop","role":"a"}, and Service "shop-b" selects {"app":"shop","role":"b"}, ` +
      'and Service "till-a" selects {"app":"till","role":"a"}. One does where the Services that present its declared ports select by the same labels, but for the value of one. ' +
      "Or make what one of them selects a bundle of its own"],
  ["one that sends its callers to another number of its own pods", beside(workload("replica", { [NAME]: "replica" }, { http: 9090 }), service("replica", { [NAME]: "replica" }, [http({ targetPort: 9090 })])),
    reachedToo("http", 9090, "web", "replica")],
  ["one for some of another's pods, that sends its callers to a number of theirs", [
    workload("primary", { ...WEB, role: "primary" }, { http: 8080, admin: 9090 }), web, webService, service("web-primary", { ...WEB, role: "primary" }, [http({ targetPort: 9090 })]),
  ], reachedToo("http", 9090, "web", "web-primary")],
  ["one that sends its callers to the number that another declared port is in the next", [
    web, service("web", WEB, [http(), admin()]), workload("replica", { [NAME]: "replica" }, { http: 9090 }), service("replica", { [NAME]: "replica" }, [http({ targetPort: 9090 })]),
  ], reachedToo("http", 9090, "web", "replica"), { ports: [HTTP, ADMIN] }],
  ["two that send their callers to two numbers of pods no manifest shows", [service("web-0", { [POD_NAME]: "web-0" }, [http()]), service("web-1", { [POD_NAME]: "web-1" }, [http({ targetPort: 8081 })])],
    reachedToo("http", 8081, "web-0", "web-1")],
]) {
  test(`cluster k8s refuses by name: ${what}`, () => refused(shop(objects, options), says));
}

test("a name of a port that another workload gives another port is no name for both", async () => {
  const replica = workload("replica", { [NAME]: "replica" }, { web: 8080, http: 9090 });
  const services = (targetPort) => [service("web", WEB, [http({ targetPort: "http" })]), service("replica", { [NAME]: "replica" }, [http({ targetPort })])];
  await refused(shop([web, replica, ...services("web")]), reachedToo("http", "http", "replica", "web"));
  // The way out it names.
  await shop([web, workload("replica", { [NAME]: "replica" }, { http: 8080, admin: 9090 }), ...services("http")]);
});

// ── what may be published outside the cluster's network ───────────────────

/** shop with "http" open to callers of any kind and "admin" to declared ones, both presented by Service "web" at pods of these labels, and `more` beside it. */
const open = (more, { labels = WEB, ...options } = {}) =>
  shop([workload("web", labels, { http: 8080, admin: 9090 }), service("web", labels, [http(), admin()]), ...more], { ports: [EDGE, ADMIN], ...options });
const outside = (ports, spec = { type: "NodePort" }, labels = WEB) => service("web-outside", labels, ports, spec);
const ofPod = (pod, port) => service(pod, { ...WEB, [POD_NAME]: pod }, [unmarked({ nodePort: port })], { type: "NodePort" });

test("a second Service may publish a port with expose = \"edge\", and kind.conf publishes each node port it states", async () => {
  const at = (hostPort) => ({ bundle: "shop", port: "http", hostPort });
  for (const [more, published] of [
    [[outside([http({ nodePort: 30080 })])], [at(30080)]],
    // Where it goes says which port it is: its own name and number are those callers from outside use.
    [[outside([{ port: 80, targetPort: "http", nodePort: 30080 }])], [at(30080)]],
    [[outside([{ port: 80, targetPort: 8080 }], { type: "LoadBalancer" })], []],
    [[ofPod("web-0", 30081), ofPod("web-1", 30082)], [at(30081), at(30082)]],
  ]) assert.deepEqual((await open(more)).published, published);
});

const IN = 'so it publishes its ports outside the cluster\'s network, ';
const WHY = 'A caller from outside may reach the pod as its node, which NetworkPolicy always admits ("the pod\'s local node": NetworkPolicySpec.ingress, networking/v1). ' +
  'An edge into such a port of "shop" would then not be held at "policy" (ADR-0070 §3). ';
/** The other way out, with where the open port is: at the pods of `services`, or nowhere. */
const ways = (which, services = 'Service "web"') => ` Or, if ${which} is to be reached from outside the cluster, say so in cluster.toml: by expose = "edge", or by the connection of the ` +
  `microvm bundle that dials it through a node port. An edge into it is then "none"${services ? ` (one into port "http" is, at port 8080 of the pods of ${services})` : ""}`;
const BY_NODE = 'has type "NodePort", "exposed on one port of every node" (ServiceType, core/v1), ';
const STAYS_INSIDE = "Remove `type` and any `nodePort`, so the Service is ClusterIP";

for (const [what, more, says, labels] of [
  ["a port of the pods that is not open, beside one that is", [outside([http(), { name: "admin", port: 9090, nodePort: 30091 }])],
    `Service "web-outside" ${BY_NODE}${IN}"admin" among them. ${WHY}${STAYS_INSIDE}, and publish "http" by a second Service after it, for that port alone.${ways('"admin"', 'Service "web" and Service "web-outside"')}`],
  ["two such ports beside two that are", [outside([http(), { port: 80, targetPort: "http" }, { name: "admin", port: 9090 }, { port: 9200 }])],
    `Service "web-outside" ${BY_NODE}${IN}"admin" and 9200 among them. ${WHY}${STAYS_INSIDE}, and publish "http" and 80 by a second Service after it, for those ports alone.` +
      ways('"admin" or 9200', 'Service "web" and Service "web-outside"')],
  ["a port that has the open one's name alone", [outside([unmarked({ targetPort: 9090 })])], `Service "web-outside" ${BY_NODE}${IN}"http" among them. ${WHY}${STAYS_INSIDE}.${ways('"http"')}`],
  ["the open port's number over UDP", [outside([{ port: 8080, protocol: "UDP" }])], `Service "web-outside" ${BY_NODE}${IN}8080 among them. ${WHY}${STAYS_INSIDE}.${ways("8080")}`],
  ["the open port's number of other pods", [workload("cache", { [NAME]: "cache" }, { http: 8080 }), outside([unmarked()], { type: "NodePort" }, { [NAME]: "cache" })],
    `Service "web-outside" ${BY_NODE}${IN}"http" among them. ${WHY}${STAYS_INSIDE}.${ways('"http"')}`],
  ["the open port of more pods than the Service that presents it sends to", [workload("cache", { [NAME]: "cache", app: "shop" }, { http: 8080 }), outside([unmarked()], { type: "NodePort" }, { app: "shop" })],
    `Service "web-outside" ${BY_NODE}${IN}"http" among them. ${WHY}${STAYS_INSIDE}.${ways('"http"')}`, { ...WEB, app: "shop" }],
  ["a port that is not open, of a pod that no manifest shows", [outside([{ name: "admin", port: 9090 }], { type: "NodePort" }, { ...WEB, [POD_NAME]: "web-0" })],
    `Service "web-outside" ${BY_NODE}${IN}"admin" among them. ${WHY}${STAYS_INSIDE}.${ways('"admin"')}`],
]) {
  test(`cluster k8s refuses a Service that publishes ${what}`, async () => {
    await refused(open(more, { labels }), says);
    // The same where a microvm bundle's connection, and no `expose`, says that "http" is reached from outside.
    await refused(open(more, { labels, ports: [HTTP, ADMIN], bundles: [guest("vm")], connections: [to("vm", "shop")] }), says);
  });
}

test("a Service publishes an open port by its number only where it is that in each pod it sends to", async () => {
  const turns = ["a", "b"].map((turn) => workload(turn, { ...WEB, turn }, turn === "a" ? { http: 8080 } : { http: 8081, admin: 8080 }));
  const beside = (labels, sp) => shop([...turns, service("web", WEB, [http({ targetPort: "http" })]), outside([sp], { type: "NodePort" }, labels)], { ports: [EDGE] });
  await beside(WEB, unmarked({ targetPort: "http" }));
  await beside({ ...WEB, turn: "a" }, unmarked());
  for (const labels of [WEB, { ...WEB, turn: "b" }]) await assert.rejects(beside(labels, unmarked()), /Service "web-outside" has type "NodePort", .*, "http" among them\. .* \(one into port "http" is, at port "http" of the pods of Service "web"\)$/);
});

/** What makes shop's "http" a port reached from outside the cluster: its `expose`, or the connection of a microvm bundle. */
const OPEN = [
  ['cluster.toml gives the second alone expose = "edge"', { ports: [EDGE, ADMIN] }],
  ["a microvm bundle dials the second alone, through a node port", { ports: [HTTP, ADMIN], bundles: [guest("vm")], connections: [to("vm", "shop")] }],
];

test("a port that two Services send to is open or not at each alike", async () => {
  const both = (inside, open, how = OPEN[0][0]) => `Service "${inside}" port "admin" goes to the port of its pods that port "http" of Service "${open}" goes to (8080), and ${how}. ` +
    'Whoever reaches the second reaches the first, so an edge into "admin" would not be held at "policy" (ADR-0070 §3). Give each a port of its own, or give "admin" expose = "edge" too';
  for (const [how, options] of OPEN) {
    const split = (targetPort) => shop([web, service("web", WEB, [http()]), service("web-admin", WEB, [admin({ targetPort })])], options);
    await split("admin");
    for (const targetPort of [8080, "http"]) await refused(split(targetPort), both("web-admin", "web", how));
  }
  // It is told of the Service that sends to those pods, where another has the open port too.
  const replica = (...ports) => service(`replica${ports[0].name === "admin" ? "-admin" : ""}`, { [NAME]: "replica" }, ports);
  await refused(shop([
    workload("web", WEB, { http: 8080 }), service("web", WEB, [http({ targetPort: "http" })]),
    workload("replica", { [NAME]: "replica" }, { http: 8080, admin: 8080 }), replica(http({ targetPort: "http" })), replica(admin({ targetPort: "admin" })),
  ], { ports: [EDGE, ADMIN] }), both("replica-admin", "replica"));
  // The same number is another port in another workload's pods.
  await shop([
    workload("web", WEB, { http: 8080 }), service("web", WEB, [http({ targetPort: "http" })]),
    workload("admin", { [NAME]: "admin" }, { admin: 8080 }), service("web-admin", { [NAME]: "admin" }, [admin({ targetPort: "admin" })]),
  ], { ports: [EDGE, ADMIN] });
});

test("a container's port on its host is taken in a pod that answers at an open port, and in no other", async () => {
  const onHost = (name, labels, port = {}) => {
    const made = workload(name, labels, { http: 8080 });
    Object.assign(made.spec.template.spec.containers[0].ports[0], { hostPort: 80, ...port });
    return made;
  };
  await shop([onHost("web", WEB), webService], { ports: [EDGE] });
  for (const [objects, workloadName, port] of [
    [[web, webService, onHost("worker", { [NAME]: "worker" })], "worker", 8080],
    [[onHost("web", WEB, { containerPort: 9090 }), webService], "web", 9090],
    [[onHost("web", WEB, { protocol: "UDP" }), webService], "web", 8080],
  ]) {
    await refused(
      shop(objects, { ports: [EDGE] }),
      `Deployment "${workloadName}" container "${workloadName}" sets hostPort 80, a port "to expose on the host" (ContainerPort, core/v1), so it publishes its port ${port} outside the ` +
        `cluster's network. ${WHY}Remove hostPort.${ways(`port ${port}`)}`,
    );
  }
});

test("an operator's own policy is told each port of the pods that an open port is", async () => {
  const theirs = { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: "theirs" }, spec: { podSelector: {}, policyTypes: ["Ingress"], ingress: [{ ports: [{ port: 7070 }] }] } };
  await refused(
    shop([web, webService, service("web-internal", WEB, [http({ targetPort: "admin" })]), theirs], { ports: [EDGE] }),
    'NetworkPolicy "theirs" admits every source at TCP port 7070, and cluster.toml says who calls "shop". The policies that select a pod add up, so those this command writes would not refuse ' +
      'that caller (ADR-0070 §3). If the caller is a bundle, declare its connection to "shop", and this command writes the rule. If it is not one, declare the port it reaches with ' +
      `expose = "edge": callers of any kind may reach "http" (TCP port 8080 and TCP port "admin" of its pods) of "shop" in env "${ENV}" now. Or take the rule out`,
  );
});

// ── which Service another bundle's containers may name ────────────────────

const DIALS = { env: [{ name: "SHOP_URL", connection: "shop" }] };
/** orders' container given `address` in place of the one its lowered manifest holds. */
const dialling = (address) => ({
  orders: DIALS, edit: { orders: (text) => { assert.ok(text.includes("http://shop.shop.svc.cluster.local:8080")); return text.replaceAll("http://shop.shop.svc.cluster.local:8080", () => address); } },
});
const several = [web, webService, service("web-pods", WEB, [http()], { clusterIP: "None" }), service("web-0", WEB, [unmarked()]), service("web-admin", WEB, [{ name: "admin", port: 9090 }])];

test("a declared caller names any Service that presents its port, or a pod by a headless one", async () => {
  for (const host of ["web.shop.svc.cluster.local", "web-pods.shop.svc", "web-0.web-pods.shop.svc.cluster.local", "web-pods.shop"]) {
    const { references, unreferenced } = await shop(several, dialling(`http://${host}:8080`));
    assert.deepEqual(references, [{ bundle: "orders", container: "orders", where: "env SHOP_URL", address: `${host}:8080`, to: "shop", connections: ["shop"] }]);
    assert.deepEqual(unreferenced, []);
  }
});

const from = (address) => `bundle "orders" manifest orders.yaml: container "orders" env SHOP_URL names ${address}`;
const elsewhere = (name, lack) =>
  `, which is Service "${name}" of bundle "shop", and no declared connection reaches a port it presents: connection "shop" reaches port "http", which Service "web" or "web-pods" presents, and Service "${name}" ${lack}`;

test("a Service that presents no port the caller declares is refused by name, with what presents it", async () => {
  for (const [host, says] of [
    ["web-admin.shop.svc:9090", elsewhere("web-admin", 'has no port "http"')],
    ["web-0.shop.svc:8080", elsewhere("web-0", 'port "http" has appProtocol null')],
    ["web-none.shop.svc:8080", '. Namespace "shop" is bundle "shop"\'s own, and the Services in it are "web" and "web-pods" and "web-0" and "web-admin". A kubernetes bundle is reached only through a ' +
      "Service of its manifest (one namespace per bundle). Correct the name, or make what it names a bundle of its own"],
  ]) await assert.rejects(shop(several, dialling(`http://${host}`)), new Error(`${from(host)}${says}`));
});

test("each connection is held to the Services that present its port", async () => {
  const two = [web, webService, service("web-admin", WEB, [admin()])];
  // The variable is the operator's own, so any address may stand in it.
  const both = (address) => shop(two, {
    ports: [HTTP, ADMIN], connections: [to("orders", "shop", "admin", "admin")],
    edit: { orders: (text) => editYaml(text, (docs) => { objectIn(docs, "Deployment", "orders").spec.template.spec.containers[0].env = [{ name: "UPSTREAM", value: address }]; }) },
  });
  const named = async (address) => (await both(address)).references.map((r) => r.connections);
  assert.deepEqual(await named("http://web.shop.svc:8080"), [["shop"]]);
  assert.deepEqual(await named("http://web-admin.shop.svc:9090"), [["admin"]]);
  // With no port stated it names what the Service presents, and not the other connection.
  assert.deepEqual(await named("web-admin.shop.svc"), [["admin"]]);
  await assert.rejects(both("http://web-admin.shop.svc:8080"), new Error(
    `${from("web-admin.shop.svc:8080").replace("SHOP_URL", "UPSTREAM")} (bundle "shop"), but the declared connection "admin" reaches port 9090`,
  ));
});

test("a bundle's own containers name any Service of its manifest, and one that is not there is refused", async () => {
  const calling = (address) => {
    const made = workload("web", WEB, { http: 8080 });
    made.spec.template.spec.containers[0].args = [address];
    return [made, ...several.slice(1)];
  };
  for (const host of ["web-admin", "web-0", "web-pods"]) await shop(calling(`http://${host}.shop.svc:9090`));
  await assert.rejects(shop(calling("http://web-none.shop.svc:9090")), /container "web" args names web-none\.shop\.svc:9090\. Namespace "shop" is bundle "shop"'s own, and the Services in it are "web" and /);
});

test("a bundle that exposes no port may hold a Service, for its own pods alone", async () => {
  const worker = { ...bundle("worker"), ports: [] };
  const own = [workload("worker", { [NAME]: "worker" }, { metrics: 9090 }), service("worker-metrics", { [NAME]: "worker" }, [{ port: 9090 }])];
  const having = (objects) => ({ worker: (text) => editYaml(text, (docs) => { docs.splice(0, docs.length, ...objects); }) });
  const edit = having(own);
  const { policies } = await shop([web, webService], { bundles: [worker], edit });
  assert.deepEqual(policies.find(({ metadata }) => metadata.name === "cloister-admits-worker").spec, { podSelector: {}, policyTypes: ["Ingress"] });
  const pod = { namespace: "worker", labels: { [NAME]: "worker" } };
  assert.deepEqual([ORDERS, PASSER_BY, OUTSIDE, pod].map((caller) => goesThrough(policies, caller, pod, 9090)), [false, false, false, true]);
  const dials = dialling("http://worker-metrics.worker.svc:9090");
  await assert.rejects(
    shop([web, webService], { bundles: [worker], ...dials, edit: { ...edit, ...dials.edit } }),
    new Error(`${from("worker-metrics.worker.svc:9090")} (bundle "worker"), but cluster.toml declares no connection from "orders" to "worker" for env "${ENV}"`),
  );
  await assert.rejects(
    shop([web, webService], { bundles: [worker], ...dials, edit: { ...having(own.slice(0, 1)), ...dials.edit } }),
    new Error(`${from("worker-metrics.worker.svc:9090")}. Namespace "worker" is bundle "worker"'s own, and it holds no Service: "worker" exposes no port. A kubernetes bundle is reached only ` +
      "through a Service of its manifest (one namespace per bundle). Correct the name, or make what it names a bundle of its own"),
  );
});

// ── the node port a microvm bundle dials ──────────────────────────────────

test("a microvm bundle dials the node port of the Service that presents the port, on the number its placement gives it", async () => {
  const placed = bundle("shop");
  placed.placements[0].ports = [{ name: "http", port: 80 }];
  const { cluster, manifests } = await declared([placed, guest("vm")], [to("vm", "shop")]);
  const read = (change) => {
    const text = editYaml(manifests.shop, change);
    return bridgedEdges({ cluster, env: ENV, readManifest: () => text }).map((e) => e.hostPort);
  };
  const beside = (ports) => (docs) => {
    assert.equal(objectIn(docs, "Service", "shop").spec.ports[0].port, 80);
    docs.push(service("shop-outside", objectIn(docs, "Service", "shop").spec.selector, ports, { type: "NodePort" }));
  };
  assert.deepEqual(read(nodePort("shop")), [30080]);
  assert.deepEqual(read(beside([http({ port: 80, targetPort: 8080, nodePort: 30090 })])), [30090]);
  // One of the declared number is not what is dialled in this env.
  assert.throws(() => read(beside([http({ nodePort: 30090 })])), /^Error: bundle "shop" manifest shop\.yaml: a microvm bundle dials port "http" of bundle "shop" at a node port on this host, and no Service states one for it: Service "shop" has type "ClusterIP"\. /);
});

test("the port a microvm bundle dials has a Service of its own, as its manifest's header says, and the bundle's others are held", async () => {
  const { cluster, manifests } = await declared(
    [{ ...bundle("shop"), ports: [HTTP, ADMIN] }, bundle("ops"), guest("vm")],
    [to("vm", "shop"), { ...to("ops", "shop", "shop", "admin"), minStrength: "policy" }],
  );
  const says = 'bundle "shop" manifest shop.yaml: ';
  assert.deepEqual(headerOf(manifests.shop).slice(-8), [
    '`cloister cluster k8s` admits its declared callers: vm, ops, and on port "http" every source.',
    '"vm" dials it from the host, through a node port that a Service states, and a caller',
    'through a node port has no pod to select. So an edge into port "http" is "none" (ADR-0070 §3).',
    "",
    "The node port is yours to choose, in this file (ADR-0070 §2): add a second Service, of",
    '`type: NodePort`, for port "http" alone, with a `nodePort`. `cloister cluster k8s` reads it here,',
    'and refuses the manifest until it has one. The Service here stays ClusterIP: it has port "admin"',
    "too, which cluster.toml lets nobody outside the cluster reach.",
  ]);
  const place = (change = () => {}) => {
    const made = { ...manifests, shop: editYaml(manifests.shop, change) };
    const [edge] = bridgedEdges({ cluster, env: ENV, readManifest: (path) => made[path.replace(/\.yaml$/, "")] });
    return { edge, ...lowered({ cluster, manifests: made }) };
  };
  const at = `${says}a microvm bundle dials port "http" of bundle "shop" at a node port on this host, and no Service states one for it: Service "shop" has type "ClusterIP". `;
  assert.throws(() => place(), new Error(`${at}Cloister reads the port from the operator's manifest and does not choose it: add a Service of \`type: NodePort\` for port "http" alone, with a \`nodePort\``));
  // The Service that has both would put both on the nodes.
  assert.throws(() => place(nodePort("shop")), new Error(
    `${says}Service "shop" ${BY_NODE}${IN}"admin" among them. ${WHY}${STAYS_INSIDE}, and publish "http" by a second Service after it, for that port alone.${ways('"admin"', 'Service "shop"')}`,
  ));

  const { edge, files, published } = place((docs) => {
    const { spec } = objectIn(docs, "Service", "shop");
    docs.push(service("shop-http", spec.selector, [{ ...spec.ports[0], nodePort: 30080 }], { type: "NodePort" }));
  });
  assert.deepEqual([edge.port, edge.hostPort, published], ["http", 30080, []]);
  const policies = files.filter(({ path }) => path.endsWith("/20-networkpolicy.yaml")).flatMap(({ content }) => objectsIn(content));
  const pod = podAt(manifests.shop, "shop");
  const reached = [["ops", podAt(manifests.ops, "ops")], ["a pod that is no bundle's", PASSER_BY], ["the host", OUTSIDE]]
    .map(([from, caller]) => [from, NUMBERS.filter((port) => goesThrough(policies, caller, pod, port))]);
  assert.deepEqual(reached, [["ops", [8080, 9090]], ["a pod that is no bundle's", [8080]], ["the host", [8080]]]);
  assert.deepEqual(clusterGraph(cluster, ENV).edges.map((e) => [e.from, e.carrier.match(/port "[a-z]+"/)[0], e.strength]), [["vm", 'port "http"', "none"], ["ops", 'port "admin"', "policy"]]);
});

test("a port is dialled in the bundle that a microvm bundle's connection names, and in no other that has one of its name", async () => {
  const published = [web, service("web", WEB, [http()], { type: "NodePort" })];
  const dialled = (target) => shop(published, { bundles: [bundle("other"), guest("vm")], connections: [to("vm", target)] });
  await dialled("shop");
  await refused(dialled("other"), `Service "web" ${BY_NODE}${IN}"http" among them. ${WHY}${STAYS_INSIDE}.${ways('"http"', null)}`);
});

test("each microvm bundle that dials a port is named, in its manifest's header and in the reason cluster graph gives", async () => {
  const { cluster, manifests } = await declared([bundle("shop"), guest("vm"), guest("other")], [to("vm", "shop"), to("other", "shop", "till")]);
  assert.ok(headerOf(manifests.shop).includes('"vm", "other" dial it from the host, through a node port that a Service states, and a caller'));
  for (const { strength, why } of clusterGraph(cluster, ENV).edges) {
    assert.equal(strength, "none");
    assert.ok(why.startsWith('port "http" of "shop" is dialled from the host through its node port, for "vm"\'s connection "shop" and "other"\'s connection "till". '), why);
  }
});

test("a lowered manifest's header and cluster k8s say alike which Service states a dialled port's node port", async () => {
  const [IT, SECOND] = ["give the Service `type: NodePort`", "add a second Service, of"];
  const STATE = 'state a `nodePort` on that port of Service "shop"';
  const ADD = 'add a Service of `type: NodePort` for port "http" alone, with a `nodePort`';
  for (const [what, ports, connections, header, says] of [
    ["the bundle's one port", [HTTP], [], IT, `${STATE}, with \`type: NodePort\``],
    ["one beside a port that callers of any kind reach", [HTTP, { ...ADMIN, expose: "edge" }], [], IT, `${STATE}, with \`type: NodePort\``],
    ["one beside another that is dialled", [HTTP, ADMIN], [to("vm", "shop", "second", "admin")], IT, `${STATE}, with \`type: NodePort\``],
    ["one beside a port that nobody outside the cluster reaches", [HTTP, ADMIN], [], SECOND, ADD],
  ]) {
    const { cluster, manifests } = await declared([{ ...bundle("shop"), ports }, guest("vm")], [to("vm", "shop"), ...connections]);
    const line = headerOf(manifests.shop).find((l) => l.startsWith("The node port is yours to choose"));
    assert.equal(line, `The node port is yours to choose, in this file (ADR-0070 §2): ${header}`, what);
    const read = (text) => bridgedEdges({ cluster, env: ENV, readManifest: () => text }).map((e) => [e.port, e.hostPort]);
    const refusal = (port, advice) => (error) => error.message.startsWith(`bundle "shop" manifest shop.yaml: a microvm bundle dials port "${port}" of bundle "shop" `) && error.message.endsWith(`does not choose it: ${advice}`);
    assert.throws(() => read(manifests.shop), refusal("http", says), what);
    if (header === SECOND) continue; // The test above adds it.
    const published = editYaml(manifests.shop, nodePort("shop"));
    // A second port that is dialled states one too, on the Service that has the type now.
    if (connections.length > 0) assert.throws(() => read(published), refusal("admin", STATE), what);
    else assert.deepEqual(read(published), [["http", 30080]], what);
    lowered({ cluster, manifests: { ...manifests, shop: published } });
  }
});
