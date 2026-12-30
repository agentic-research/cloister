// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Who a kubernetes bundle's own manifest lets call its pods (ADR-0070 §3,
// amendment of 2026-12-30). A rule of a NetworkPolicy there is taken exactly when
// cluster.toml declares each call it admits. A port with `expose = "edge"` is
// reached by the callers the manifest names, and every edge into it is "none"
// (cli/lib/cluster/manifest-policies.mjs, and `strengthsIn` in
// cli/lib/cluster/connections.mjs).
//
//   node --test cli/test/cluster/manifest-policies.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import { clusterGraph } from "../../lib/cluster/graph.mjs";
import { edgeNotes, holdPolicies } from "../../lib/cluster/manifest-policies.mjs";
import { ENV, HTTP, KNATIVE_POD, OUTSIDE, applied, bundle, declared, entryOpens, goesThrough, guest, lowered, peerNames, selects, to } from "../fixtures/kubernetes-cluster.mjs";
import { editYaml, headerOf, named, objectIn, objectsIn } from "../fixtures/parsed.mjs";

const NAMESPACE_NAME = "kubernetes.io/metadata.name";
const inNamespace = (name) => ({ namespaceSelector: { matchLabels: { [NAMESPACE_NAME]: name } } });
const oneOf = (key, ...values) => ({ key, operator: "In", values });

/** A NetworkPolicy of an operator's, in the namespace its manifest is applied in, on callers. */
const policy = (name, ...ingress) => ({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name }, spec: { podSelector: {}, policyTypes: ["Ingress"], ingress } });

// ── each rule, held to what is declared ───────────────────────────────────

/**
 * web's pods, by the numbers of the ports they name: those its Service selects,
 * and a workload beside them that gives two of the names to other ports.
 */
const PODS = { web: { http: 8080, admin: 9090, side: 7070 }, worker: { http: 7071, admin: 9090, side: 7072 } };
const deployment = (name) => ({
  apiVersion: "apps/v1", kind: "Deployment", metadata: { name },
  spec: { template: { metadata: { labels: { app: name } }, spec: { containers: [{ name, ports: Object.entries(PODS[name]).map(([port, containerPort]) => ({ name: port, containerPort })) }] } } },
});
/** Who is declared to reach web, and where: every pod of orders and of billing, and those of the Knative Service queue. */
const DIALS = [["orders", {}, "admin"], ["billing", {}, "admin"], ["billing", {}, "side"], ["platform", { [KNATIVE_POD]: "queue" }, "admin"]];
const held = (podSelector, rule, at) => holdPolicies(
  [{ label: "web.yaml", objects: [deployment("web"), deployment("worker"), { ...policy("theirs"), spec: { podSelector, policyTypes: ["Ingress"], ingress: [rule] } }] }],
  {
    bundle: "web", env: ENV, selector: { app: "web" },
    callers: DIALS.map(([namespace, labels, port]) => ({ source: { namespace, labels }, port: at[port] })),
    open: [{ name: "http", at: at.http }],
  },
);
/** The same, said of one call: web's own pods call one another, anyone reaches http, and each of those the port it dials. */
const isDeclared = (caller, port, protocol) =>
  caller?.namespace === "web" ||
  (protocol === "TCP" && (port === PODS.web.http ||
    DIALS.some(([namespace, labels, dialled]) => port === PODS.web[dialled] && caller?.namespace === namespace && selects({ matchLabels: labels }, caller.labels))));

test("a rule is taken exactly when cluster.toml declares each call it admits, whichever way it names the callers and the ports", () => {
  const namespaces = [
    {},
    ...["web", "orders", "billing", "platform", "elsewhere"].map((name) => inNamespace(name).namespaceSelector),
    ...[["orders", "billing"], ["web", "orders"], ["orders", "elsewhere"], ["billing", "platform"]].map((names) => ({ matchExpressions: [oneOf(NAMESPACE_NAME, ...names)] })),
    { matchLabels: { [NAMESPACE_NAME]: "orders", team: "shop" } },
    { matchLabels: { [NAMESPACE_NAME]: "orders" }, matchExpressions: [oneOf(NAMESPACE_NAME, "orders", "elsewhere")] },
    // No namespace has both names.
    { matchLabels: { [NAMESPACE_NAME]: "elsewhere" }, matchExpressions: [oneOf(NAMESPACE_NAME, "orders")] },
    { matchLabels: { team: "shop" } },
    { matchExpressions: [{ key: NAMESPACE_NAME, operator: "Exists" }] },
  ];
  const pods = [
    {}, { matchLabels: { app: "a" } }, { matchLabels: { [KNATIVE_POD]: "queue" } }, { matchLabels: { [KNATIVE_POD]: "other" } }, { matchLabels: { [KNATIVE_POD]: "queue", app: "a" } },
    { matchExpressions: [oneOf(KNATIVE_POD, "queue")] }, { matchExpressions: [oneOf(KNATIVE_POD, "queue", "other")] }, { matchExpressions: [{ key: KNATIVE_POD, operator: "Exists" }] },
  ];
  const peers = [
    undefined, { ipBlock: { cidr: "203.0.113.0/24" } }, ...pods.map((podSelector) => ({ podSelector })),
    ...namespaces.flatMap((namespaceSelector) => [{ namespaceSelector }, ...pods.map((podSelector) => ({ namespaceSelector, podSelector }))]),
  ];
  const entries = [
    undefined, ...[8080, 9090, 7070, "http", "admin", "side"].map((port) => ({ port })), ...[8080, 8081, 9090].map((endPort) => ({ port: 8080, endPort })), { port: 9090, endPort: 9090 },
    { protocol: "TCP" }, { protocol: "TCP", port: 8080 }, { protocol: "UDP" }, { protocol: "UDP", port: 9090 }, { protocol: "SCTP", port: 8080 },
  ];
  const selectors = [{}, { matchLabels: { app: "web" } }, { matchLabels: { app: "worker" } }, { matchExpressions: [oneOf("app", "web", "worker")] }, { matchExpressions: [oneOf("app", "web")] }];

  // Every caller those peers may tell apart, and every port those entries may.
  const callers = [OUTSIDE, ...["web", "orders", "billing", "platform", "elsewhere"].flatMap((namespace) => [{}, { team: "shop" }].flatMap((namespaceLabels) =>
    [{}, { app: "a" }, { [KNATIVE_POD]: "queue" }, { [KNATIVE_POD]: "other" }, { [KNATIVE_POD]: "queue", app: "a" }].map((labels) => ({ namespace, namespaceLabels, labels }))))];
  const calls = Object.entries(PODS).flatMap(([name, ports]) => [8080, 8081, 9090, 7070, 7071, 7072, 5000].flatMap((port) => ["TCP", "UDP", "SCTP"].map((protocol) => ({ pod: { labels: { app: name }, ports }, port, protocol }))));
  const from = new Map(peers.map((peer) => [peer, callers.filter((caller) => peer === undefined || peerNames(peer, "web", caller))]));

  const seen = { taken: 0, refused: 0 };
  const wrong = [];
  for (const podSelector of selectors) for (const entry of entries) {
    const opened = calls.filter(({ pod, port, protocol }) => selects(podSelector, pod.labels) && (entry === undefined || entryOpens(entry, pod, port, protocol)));
    for (const peer of peers) for (const at of [PODS.web, { http: "http", admin: "admin", side: "side" }]) {
      const undeclared = from.get(peer).some((caller) => opened.some(({ port, protocol }) => !isDeclared(caller, port, protocol)));
      let taken = true;
      try {
        held(podSelector, { ...(peer && { from: [peer] }), ...(entry && { ports: [entry] }) }, at);
      } catch (error) {
        assert.match(error.message, /and cluster\.toml says who calls "web"/);
        taken = false;
      }
      seen[taken ? "taken" : "refused"] += 1;
      if (taken === undeclared) wrong.push({ taken, podSelector, peer, entry, at });
    }
  }
  assert.deepEqual(wrong.slice(0, 5), []);
  // It is a rule of both kinds many times over.
  assert.ok(seen.taken > 3_000 && seen.refused > 3_000, JSON.stringify(seen));
});

test("each peer and each port of a rule is read, each rule of a policy, and each policy", () => {
  const [orders, elsewhere] = [inNamespace("orders"), inNamespace("elsewhere")];
  const good = { from: [orders], ports: [{ port: 9090 }] };
  const run = (...policies) => holdPolicies([{ label: "web.yaml", objects: [deployment("web")] }, ...policies.map((p) => ({ label: `${p.metadata.name}.yaml`, objects: [p] }))], {
    bundle: "web", env: ENV, selector: { app: "web" }, callers: [{ source: { namespace: "orders", labels: {} }, port: 9090 }], open: [],
  });
  // One that isolates a pod and admits nobody adds nothing, whichever way that is written.
  assert.deepEqual(run(policy("good", good), policy("none"), { ...policy("bare"), spec: { podSelector: {} } }, { ...policy("calls"), spec: { podSelector: {}, policyTypes: ["Egress"], egress: [{}] } }), []);
  for (const [what, policies, says] of [
    ["the second peer", [policy("p", { ...good, from: [orders, elsewhere] })], /^Error: p\.yaml: NetworkPolicy "p" admits \{"namespaceSelector":\{"matchLabels":\{"kubernetes\.io\/metadata\.name":"elsewhere"\}\}\} at TCP port 9090,/],
    ["the second port", [policy("p", { ...good, ports: [{ port: 9090 }, { port: 7070 }] })], /^Error: p\.yaml: NetworkPolicy "p" admits .*"orders".* at TCP port 7070,/],
    ["the second rule", [policy("p", good, {})], /^Error: p\.yaml: NetworkPolicy "p" admits every source at every port,/],
    ["the second policy, in a file of its own", [policy("good", good), policy("p", {})], /^Error: p\.yaml: NetworkPolicy "p" admits every source at every port,/],
    // Nothing says that these are the bundle's own pods.
    ["a peer that names nobody", [policy("p", { ...good, from: [{}] })], /^Error: p\.yaml: NetworkPolicy "p" admits \{\} at TCP port 9090,/],
  ]) assert.throws(() => run(...policies), says, what);
});

test("a port's name is each number a container gives it, in the pods a policy may select or the Service does", () => {
  const pods = (labels, ports, init = []) => ({
    apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "d" },
    spec: { template: { metadata: { labels }, spec: { initContainers: [{ name: "i", ports: init }], containers: [{ name: "c", ports }] } } },
  });
  const run = (at, entry, ...workloads) => holdPolicies([{ label: "web.yaml", objects: [...workloads, policy("p", { ports: [entry] })] }],
    { bundle: "web", env: ENV, selector: { app: "web", tier: "front" }, callers: [], open: [{ name: "http", at }] }).length;
  const front = { app: "web", tier: "front" };
  const http = { name: "http", containerPort: 8080 };
  // An init container may serve one too.
  assert.equal(run(8080, { port: "http" }, pods(front, [], [http])), 1);
  // A port of another protocol is none that a rule for TCP names.
  assert.equal(run(8080, { port: "http" }, pods(front, [http]), pods({ app: "dns" }, [{ ...http, containerPort: 53, protocol: "UDP" }])), 1);
  assert.throws(() => run(8080, { port: "http" }, pods(front, [http]), pods({ app: "cache" }, [{ ...http, containerPort: 6379 }])), /at TCP port "http",/);
  // The Service selects by each of its labels.
  assert.throws(() => run("http", { port: 6379 }, pods(front, [http]), pods({ app: "web", tier: "back" }, [{ ...http, containerPort: 6379 }])), /at TCP port 6379,/);
});

// ── a bundle with a port that callers of any kind reach ───────────────────

const ADMIN = { ...HTTP, name: "admin", port: 9090 };
/** web serves http to callers of any kind, and admin to its declared ones. */
const WEB = { ...bundle("web"), ports: [{ ...HTTP, expose: "edge" }, ADMIN] };
const SHOP = [WEB, bundle("orders"), bundle("stranger"), bundle("queue", "knative")];
const INTO_ADMIN = [to("orders", "web", "admin", "admin"), to("queue", "web", "admin", "admin")];

/** An edit of web's manifest that puts `policies` in the place of those it was lowered with. */
const having = (...policies) => (docs) => {
  docs.splice(0, docs.length, ...docs.filter((o) => o.kind !== "NetworkPolicy"), ...policies);
};
const refused = (edit, message) => assert.rejects(applied(SHOP, INTO_ADMIN, { web: edit }), new Error(message));

test("a refusal names the policy, whom it admits and where, and each way out", async () => {
  const adds = 'and cluster.toml says who calls "web". The policies that select a pod add up, so those this command writes would not refuse that caller (ADR-0070 §3). ';
  await refused(
    having(policy("scrape", { from: [inNamespace("monitoring")], ports: [{ port: 9100 }] })),
    `bundle "web" manifest web.yaml: NetworkPolicy "scrape" admits {"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"monitoring"}}} at TCP port 9100, ${adds}` +
      'If the caller is a bundle, declare its connection to "web", and this command writes the rule. If it is not one, declare the port it reaches with ' +
      'expose = "edge": callers of any kind may reach "http" (TCP port 8080 of its pods) of "web" in env "prod" now. Or take the rule out',
  );
  await refused(
    having(policy("dns", { ports: [{ protocol: "UDP", port: 53 }] })),
    `bundle "web" manifest web.yaml: NetworkPolicy "dns" admits every source at UDP port 53, ${adds}` +
      "A declared port is a TCP port (ADR-0075 §9), so cluster.toml can declare no caller there. Take the rule out",
  );
  // A bundle with no such port says so.
  await assert.rejects(
    applied(SHOP, INTO_ADMIN, { orders: (docs) => docs.push(policy("open", { ports: [{ port: 8080, endPort: 8090 }] })) }),
    /NetworkPolicy "open" admits every source at TCP ports 8080 to 8090, and cluster\.toml says who calls "orders"\..* callers of any kind may reach no port of "orders" in env "prod" now\./,
  );
});

test("a policy cluster k8s wrote is refused in a manifest, by its label or its name", async () => {
  const written = (name, labels) => ({ ...policy(name), metadata: { name, ...(labels && { labels }) } });
  const says = (name, why) => `NetworkPolicy "${name}" ${why}. Take it out of the manifest: this command writes the policies cluster.toml asks for`;
  await refused(having(written("kept", { "app.kubernetes.io/managed-by": "cloister" })),
    `bundle "web" manifest web.yaml: ${says("kept", "has the label app.kubernetes.io/managed-by: cloister, which is on what this command writes")}`);
  for (const name of ["cloister-default-deny-ingress", "cloister-admits-web", "cloister-calls-web"]) {
    await refused(having(written(name)), `bundle "web" manifest web.yaml: ${says(name, 'has the name of one this command writes for bundle "web"')}`);
  }
  // One of these alone is written for a knative bundle, whose namespace may hold what is no bundle's.
  const beside = (name) => applied(SHOP, INTO_ADMIN, { queue: (docs) => docs.push(written(name)) });
  await assert.rejects(beside("cloister-calls-queue"), new Error(`bundle "queue" manifest queue.yaml: ${says("cloister-calls-queue", 'has the name of one this command writes for bundle "queue"')}`));
  await beside("cloister-default-deny-ingress");
});

/** Who gets through to web's two ports, with every policy of the cluster in force. */
const reached = ({ policies, theirs, pods }, callers) => Object.entries(callers).map(([who, from]) =>
  [who, ...[8080, 9090].map((port) => goesThrough([...policies, ...theirs.map((p) => ({ ...p, metadata: { namespace: "web", ...p.metadata } }))], from, pods.web, port))]);
const PASSERS_BY = { "a pod that is no bundle's": { namespace: "ingress", labels: { app: "ingress" } }, "another": { namespace: "default", labels: {} }, "an address outside": OUTSIDE };

test("a port with expose = \"edge\" is open to every source as cluster lower writes it, and to those its operator names once they narrow it", async () => {
  const open = await applied(SHOP, INTO_ADMIN);
  const callers = { orders: open.pods.orders, queue: open.pods.queue, stranger: open.pods.stranger, ...PASSERS_BY };
  assert.deepEqual(open.theirs.map(({ metadata, spec }) => [metadata.name, spec]), [["web-edge", {
    podSelector: { matchLabels: { "app.kubernetes.io/name": "web" } }, policyTypes: ["Ingress"], ingress: [{ ports: [{ protocol: "TCP", port: 8080 }] }],
  }]]);
  assert.deepEqual(reached(open, callers), [
    // orders and queue declare a connection to admin, and may call web's pods. What holds the port is web.
    ["orders", true, true], ["queue", true, true],
    // A bundle that declares no connection is held where it calls from.
    ["stranger", false, false],
    ["a pod that is no bundle's", true, false], ["another", true, false], ["an address outside", true, false],
  ]);
  const narrowed = await applied(SHOP, INTO_ADMIN, { web: (docs) => { objectIn(docs, "NetworkPolicy", "web-edge").spec.ingress[0].from = [inNamespace("ingress")]; } });
  assert.deepEqual(reached(narrowed, PASSERS_BY), [["a pod that is no bundle's", true, false], ["another", false, false], ["an address outside", false, false]]);
  // It names the port web listens on, whatever number its Service has.
  const onEighty = { ...WEB, placements: [{ ...WEB.placements[0], ports: [{ name: "http", port: 80 }] }] };
  assert.deepEqual((await applied([onEighty, ...SHOP.slice(1)], INTO_ADMIN)).theirs, open.theirs);
  const shut = await applied(SHOP, INTO_ADMIN, { web: having() });
  assert.deepEqual(reached(shut, { orders: shut.pods.orders, ...PASSERS_BY }), [["orders", false, true], ["a pod that is no bundle's", false, false], ["another", false, false], ["an address outside", false, false]]);
});

test("whom a manifest admits to a port with expose = \"edge\" is a note, and that it admits nobody is an unknown one", async () => {
  const notesOf = async (edit, web = WEB) => {
    const { cluster, manifests } = await declared([web, ...SHOP.slice(1)], INTO_ADMIN);
    return edgeNotes(lowered({ cluster, manifests: { ...manifests, web: editYaml(manifests.web, edit) } }).edgePorts);
  };
  const edge = '"web" port "http" has expose = "edge"';
  assert.deepEqual(await notesOf(() => {}), [{ kind: "evidenced", text: `${edge}: NetworkPolicy "web-edge" admits every source to it` }]);
  // Each caller once, whichever way a policy names the port.
  const cidr = { ipBlock: { cidr: "203.0.113.0/24" } };
  assert.deepEqual(await notesOf(having(policy("edge", { from: [inNamespace("ingress"), cidr], ports: [{ port: 8080 }, { port: "http" }] }))), [
    { kind: "evidenced", text: `${edge}: NetworkPolicy "edge" admits {"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"ingress"}}} to it` },
    { kind: "evidenced", text: `${edge}: NetworkPolicy "edge" admits {"ipBlock":{"cidr":"203.0.113.0/24"}} to it` },
  ]);
  // A declared caller, and the bundle's own pods, are no such callers.
  const nobody = [{
    kind: "unknown", text: `${edge}, and no NetworkPolicy in its manifest admits a caller besides the declared ones`,
    more: "only its declared callers reach it, unless a policy applied apart from the manifest admits others",
  }];
  assert.deepEqual(await notesOf(having()), nobody);
  assert.deepEqual(await notesOf(having(policy("theirs", { from: [inNamespace("orders")], ports: [{ port: 9090 }] }, { from: [{ podSelector: {} }] }))), nobody);
  // Each such port has its own.
  const both = { ...WEB, ports: WEB.ports.map((p) => ({ ...p, expose: "edge" })) };
  assert.deepEqual((await notesOf(having(policy("half", { ports: [{ port: 9090 }] })), both)).map((n) => n.text), [
    nobody[0].text, '"web" port "admin" has expose = "edge": NetworkPolicy "half" admits every source to it',
  ]);
});

test("a port a microvm bundle dials admits every source already, so no note is made of it and none need be lowered for it", async () => {
  const bundles = [...SHOP, guest("vm")];
  const publish = (docs) => {
    const { spec } = objectIn(docs, "Service", "web");
    spec.type = "NodePort";
    for (const [i, port] of spec.ports.entries()) port.nodePort = 30080 + i;
  };
  const run = async (port, edit = () => {}) => {
    const { cluster, manifests } = await declared(bundles, [...INTO_ADMIN, to("vm", "web", "dial", port)]);
    const web = editYaml(manifests.web, (docs) => { publish(docs); edit(docs); });
    return { lowered: manifests.web, ...lowered({ cluster, manifests: { ...manifests, web } }) };
  };
  const dialled = await run("http");
  assert.deepEqual([objectsIn(dialled.lowered).map((o) => o.kind), dialled.edgePorts], [["Deployment", "Service"], []]);
  // Any source may be named at that port, and at no other of the bundle's.
  await run("admin", having(policy("theirs", { ports: [{ port: 9090 }] })));
  await assert.rejects(run("http", having(policy("theirs", { ports: [{ port: 9090 }] }))), /NetworkPolicy "theirs" admits every source at TCP port 9090, .*callers of any kind may reach "http" \(TCP port 8080 of its pods\) of "web"/);
  // With an edge port beside the one it dials, that one's policy is lowered. The Service publishes each of its ports whatever they are.
  const both = await run("admin");
  assert.deepEqual(objectsIn(both.lowered).map((o) => o.metadata.name), ["web", "web", "web-edge"]);
  assert.deepEqual(both.edgePorts.map(({ port, admitted }) => [port, admitted.map((a) => a.source)]), [["http", ["every source"]]]);
  assert.match(headerOf(both.lowered).join("\n"), /an Ingress or an\nHTTPRoute, or the type NodePort or LoadBalancer on the Service\.$/);
});

// ── the strength of an edge into such a port ──────────────────────────────

const INTO_HTTP = [to("orders", "web", "pages"), to("queue", "web", "pages")];
const LETS = 'cluster.toml lets callers of any kind reach port "http" of "web" in env "prod" (expose = "edge"), and leaves it to the manifest to say which';

test("an edge into a port with expose = \"edge\" is none, whoever dials, and an edge into the bundle's other port is policy", async () => {
  const { cluster } = await declared(SHOP, [...INTO_HTTP, ...INTO_ADMIN]);
  const strengths = clusterGraph(cluster, ENV).edges.map((e) => [e.from, e.name, e.strength, e.why]);
  const POLICY = "a NetworkPolicy on the target admits the declared callers and refuses the rest";
  assert.deepEqual(strengths, [["orders", "pages", "none", LETS], ["queue", "pages", "none", LETS], ["orders", "admin", "policy", POLICY], ["queue", "admin", "policy", POLICY]]);
  // The placement decides it: here the same port is one for declared callers alone.
  const inside = { ...WEB, placements: [{ ...WEB.placements[0], ports: [{ name: "http", expose: "cluster" }] }] };
  const kept = await declared([inside, ...SHOP.slice(1)], INTO_HTTP);
  assert.deepEqual(clusterGraph(kept.cluster, ENV).edges.map((e) => [e.strength, e.why]), [["policy", POLICY], ["policy", POLICY]]);
});

test("a minStrength above none fails into a port with expose = \"edge\", with the reason the graph gives", async () => {
  const atLeast = (c) => ({ ...c, minStrength: "policy" });
  await assert.rejects(declared(SHOP, [atLeast(INTO_HTTP[0])]), (error) => {
    assert.ok(error.message.endsWith(`minStrength "policy" is not met — the edge's strength is "none": ${LETS} (ADR-0070 §3)`), error.message);
    return true;
  });
  await declared(SHOP, INTO_ADMIN.map(atLeast));
});

// ── what may be published outside the cluster's network ───────────────────

/** web with http alone, and its Service with `spec` set, and each port's row with `port`. */
const ONE_PORT = [{ ...WEB, ports: [WEB.ports[0]] }];
const serving = (spec, port = {}) => (docs) => {
  const service = objectIn(docs, "Service", "web").spec;
  Object.assign(service, spec);
  for (const row of service.ports) Object.assign(row, port);
};
const publishedBy = async (bundles, edit) => {
  const { cluster, manifests } = await declared(bundles);
  return lowered({ cluster, manifests: { ...manifests, web: editYaml(manifests.web, edit) } }).published;
};

test("a Service whose every port has expose = \"edge\" may publish them, and one that has another may not", async () => {
  const ways = [{ type: "NodePort" }, { type: "LoadBalancer" }, { externalIPs: ["192.0.2.10"] }];
  for (const spec of ways) assert.deepEqual(await publishedBy(ONE_PORT, serving(spec)), []);
  // The node port it states is the one kind.conf publishes on this host.
  assert.deepEqual(await publishedBy(ONE_PORT, serving({ type: "NodePort" }, { nodePort: 30081 })), [{ bundle: "web", port: "http", hostPort: 30081 }]);
  assert.deepEqual(await publishedBy(ONE_PORT, serving({}, { nodePort: 30081 })), []);
  await assert.rejects(publishedBy(ONE_PORT, serving({ type: "NodePort" }, { nodePort: "30081" })), /Service "web" port "http" has nodePort "30081", which is not an integer 1-65535/);
  for (const spec of ways) {
    await assert.rejects(publishedBy([WEB], serving(spec)), /so it publishes its ports outside the cluster's network, "admin" among them\..*declare it with expose = "edge"/s);
  }
  // A port of the Service that cluster.toml does not declare is published with the rest.
  const extra = (docs) => { serving({ type: "NodePort" })(docs); objectIn(docs, "Service", "web").spec.ports.push({ name: "metrics", port: 9100 }, { port: 9200 }); };
  await assert.rejects(publishedBy(ONE_PORT, extra), /outside the cluster's network, "metrics" and 9200 among them\./);
});

test("a container's port on its host is taken where it is a port with expose = \"edge\", and refused elsewhere", async () => {
  const onHost = (name, row = {}) => (docs) => {
    const { ports } = objectIn(docs, "Deployment", "web").spec.template.spec.containers[0];
    Object.assign(named(ports, name, "ports"), { hostPort: 80 }, row);
  };
  assert.deepEqual(await publishedBy([WEB], onHost("http")), []);
  const says = (port) => new RegExp(`Deployment "web" container "web" sets hostPort 80, a port "to expose on the host" \\(ContainerPort, core/v1\\), so it publishes its port ${port} outside the cluster's network\\.`);
  await assert.rejects(publishedBy([WEB], onHost("admin")), says(9090));
  await assert.rejects(publishedBy([WEB], onHost("http", { protocol: "UDP" })), says(8080));
});

test("two ports of a Service that reach one port of its pods have one expose", async () => {
  const same = (targetPort) => (docs) => { named(objectIn(docs, "Service", "web").spec.ports, "admin", "ports").targetPort = targetPort; };
  for (const targetPort of [8080, "http"]) {
    await assert.rejects(
      publishedBy([WEB], same(targetPort)),
      /Service "web" sends port "admin" and port "http" to one port of its pods \(8080\), and cluster\.toml gives the second alone expose = "edge"\. .*Give the two one expose, or a port each/,
    );
  }
  const open = { ...WEB, ports: WEB.ports.map((p) => ({ ...p, expose: "edge" })) };
  assert.deepEqual(await publishedBy([open], (docs) => { same(8080)(docs); having()(docs); }), []);
});

test("a manifest lowered for a bundle with such a port says who reaches it, and what is its operator's to add", async () => {
  const last = async (bundles) => headerOf((await declared(bundles, bundles === SHOP ? INTO_ADMIN : [])).manifests.web);
  const says = [
    "`cloister cluster k8s` admits only its declared callers: orders, queue.",
    "",
    'cluster.toml lets callers of any kind reach port "http" (expose = "edge"), so NetworkPolicy',
    '"web-edge" here admits every source there. Narrow it to the callers you have.',
    "",
    "What brings a caller there from outside the cluster is yours to add: an Ingress or an",
    'HTTPRoute. The Service stays ClusterIP: it has port "admin" too, which cluster.toml',
    "does not let callers of any kind reach.",
  ];
  const header = await last(SHOP);
  assert.deepEqual(header.slice(-says.length).map((line) => line.trim()), says);
  assert.match(header[1], /^"web" as a Deployment, a Service and a NetworkPolicy\./);
  assert.deepEqual((await last(ONE_PORT)).slice(-2), ["What brings a caller there from outside the cluster is yours to add: an Ingress or an", "HTTPRoute, or the type NodePort or LoadBalancer on the Service."]);
});
