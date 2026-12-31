// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Who a kubernetes bundle's own manifest lets call its pods, and what a bundle's
// lets them call (ADR-0070 §3 and §4, amendments of 2026-12-30). A rule of a
// NetworkPolicy there is taken exactly when cluster.toml declares each call it
// admits. A port with `expose = "edge"` is reached by the callers the manifest
// names, and every edge into it is "none"
// (cli/lib/cluster/manifest-policies.mjs, and `strengthsIn` in
// cli/lib/cluster/connections.mjs).
//
//   node --test cli/test/cluster/manifest-policies.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import { clusterGraph } from "../../lib/cluster/graph.mjs";
import { addressNotes } from "../../lib/cluster/emit-k8s.mjs";
import { mayCall } from "../../lib/cluster/k8s-policies.mjs";
import { edgeNotes, holdCalls, holdCallers } from "../../lib/cluster/manifest-policies.mjs";
import { servicesOf } from "../../lib/cluster/manifest-services.mjs";
import { ANY_HOST } from "../../lib/cluster/outside.mjs";
import { CLUSTER, ENV, HTTP, KNATIVE_POD, OUTSIDE, applied, bundle, declared, entryOpens, goesThrough, guest, lowered, peerNames, selects, to, toService } from "../fixtures/kubernetes-cluster.mjs";
import { editYaml, headerOf, named, objectIn, objectsIn } from "../fixtures/parsed.mjs";

const NAMESPACE_NAME = "kubernetes.io/metadata.name";
const inNamespace = (name) => ({ namespaceSelector: { matchLabels: { [NAMESPACE_NAME]: name } } });
const oneOf = (key, ...values) => ({ key, operator: "In", values });

/** A NetworkPolicy of an operator's, in the namespace its manifest is applied in, on callers. */
const policy = (name, ...ingress) => ({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name }, spec: { podSelector: {}, policyTypes: ["Ingress"], ingress } });

// ── each rule, held to what is declared ───────────────────────────────────

/**
 * web's pods, by the numbers of the ports they name: two that a Service may send
 * to, one of which gives another port the number that `http` is in the other, and
 * a workload beside them that gives two of the names to other ports.
 */
const PODS = { web: { http: 8080, admin: 9090, side: 7070 }, spare: { http: 8081, admin: 8080, side: 7070 }, worker: { http: 7071, admin: 9090, side: 7072 } };
const deployment = (name) => ({
  apiVersion: "apps/v1", kind: "Deployment", metadata: { name },
  spec: { template: { metadata: { labels: { app: name } }, spec: { containers: [{ name, ports: Object.entries(PODS[name]).map(([port, containerPort]) => ({ name: port, containerPort })) }] } } },
});
/** A Service "web", or `name`, that presents each of `ports` of bundle web to the pods of `selector`, at the port of theirs that `at` gives. */
const serviceOf = (ports, selector, at, name = "web") => ({
  apiVersion: "v1", kind: "Service", metadata: { name },
  spec: { selector, ports: ports.map((p) => ({ name: p.name, port: p.port, appProtocol: p.appProtocol, targetPort: at(p.name) })) },
});
/** Which numbers each of `ports` is in a pod of a manifest that holds `objects` (`servicesOf`). */
const numbersIn = (ports, objects) => servicesOf({ name: "web", ports }, [{ path: "web.yaml", label: "web.yaml", objects }], { dialled: new Set() }).numbersIn;
const declaredPort = (name, port, expose) => ({ name, port, appProtocol: "art.http", expose });

/** Who is declared to reach web, and where: every pod of orders and of billing, and those of the Knative Service queue. */
const DIALS = [["orders", {}, "admin"], ["billing", {}, "admin"], ["billing", {}, "side"], ["platform", { [KNATIVE_POD]: "queue" }, "admin"]];
const WEB_PORTS = [declaredPort("http", 80, "edge"), declaredPort("admin", 90, "cluster"), declaredPort("side", 70, "cluster")];
/**
 * web's manifest with a Service for the pods of each workload of `behind`. One goes
 * to the numbers of its ports. Two go to their names, since one rule of a policy
 * opens a number in every pod it selects.
 */
const behindServices = (...behind) => {
  const objects = [
    ...Object.keys(PODS).map(deployment),
    ...behind.map((app) => serviceOf(WEB_PORTS, { app }, (name) => (behind.length === 1 ? PODS[app][name] : name), app)),
  ];
  return { behind, objects, numbersIn: numbersIn(WEB_PORTS, objects) };
};
const held = (web, podSelector, rule) => holdCallers(
  [{ label: "web.yaml", objects: [...web.objects, { ...policy("theirs"), spec: { podSelector, policyTypes: ["Ingress"], ingress: [rule] } }] }],
  {
    bundle: "web", env: ENV, numbersIn: web.numbersIn, open: [{ name: "http", at: ["http"] }],
    callers: DIALS.map(([namespace, labels, port]) => ({ source: { namespace, labels }, port })),
  },
);
/**
 * The same, said of one call to a pod of `app`: web's own pods call one another,
 * anyone reaches http, and each of those the port it dials. A pod that a Service
 * sends to has each at its own number, and the others wherever those have it.
 */
const isDeclared = ({ behind }, caller, app, port, protocol) => {
  const at = (name) => (behind.includes(app) ? [app] : behind).some((one) => PODS[one][name] === port);
  return caller?.namespace === "web" ||
    (protocol === "TCP" && (at("http") ||
      DIALS.some(([namespace, labels, dialled]) => at(dialled) && caller?.namespace === namespace && selects({ matchLabels: labels }, caller.labels))));
};

/** What a rule may name namespaces by, and pods, and the peers that these make. */
const NAMESPACES = [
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
const PODS_NAMED = [
  {}, { matchLabels: { app: "a" } }, { matchLabels: { [KNATIVE_POD]: "queue" } }, { matchLabels: { [KNATIVE_POD]: "other" } }, { matchLabels: { [KNATIVE_POD]: "queue", app: "a" } },
  { matchExpressions: [oneOf(KNATIVE_POD, "queue")] }, { matchExpressions: [oneOf(KNATIVE_POD, "queue", "other")] }, { matchExpressions: [{ key: KNATIVE_POD, operator: "Exists" }] },
];
const PEERS = [
  undefined, { ipBlock: { cidr: "203.0.113.0/24" } }, ...PODS_NAMED.map((podSelector) => ({ podSelector })),
  ...NAMESPACES.flatMap((namespaceSelector) => [{ namespaceSelector }, ...PODS_NAMED.map((podSelector) => ({ namespaceSelector, podSelector }))]),
];

/** What a rule may name ports by. */
const ENTRIES = [
  undefined, ...[8080, 8081, 9090, 7070, "http", "admin", "side"].map((port) => ({ port })), ...[8080, 8081, 9090].map((endPort) => ({ port: 8080, endPort })), { port: 9090, endPort: 9090 },
  { protocol: "TCP" }, { protocol: "TCP", port: 8080 }, { protocol: "UDP" }, { protocol: "UDP", port: 9090 }, { protocol: "SCTP", port: 8080 },
];
const SELECTORS = [
  {}, ...Object.keys(PODS).map((app) => ({ matchLabels: { app } })),
  ...[["web", "worker"], ["web", "spare"], ["web"]].map((apps) => ({ matchExpressions: [oneOf("app", ...apps)] })),
];
/** Every pod those peers may tell apart, and an address that is no pod's. */
const CALLERS = [OUTSIDE, ...["web", "orders", "billing", "platform", "elsewhere"].flatMap((namespace) => [{}, { team: "shop" }].flatMap((namespaceLabels) =>
  [{}, { app: "a" }, { [KNATIVE_POD]: "queue" }, { [KNATIVE_POD]: "other" }, { [KNATIVE_POD]: "queue", app: "a" }].map((labels) => ({ namespace, namespaceLabels, labels }))))];

test("a rule is taken exactly when cluster.toml declares each call it admits, whichever way it names the callers and the ports", () => {
  // Every port those entries may tell apart, one inside the widest of them that is nobody's among these.
  const calls = Object.entries(PODS).flatMap(([app, ports]) => [8080, 8081, 8500, 9090, 7070, 7071, 7072, 5000].flatMap((port) => ["TCP", "UDP", "SCTP"].map((protocol) => ({ pod: { labels: { app }, ports }, port, protocol }))));
  const from = new Map(PEERS.map((peer) => [peer, CALLERS.filter((caller) => peer === undefined || peerNames(peer, "web", caller))]));

  const seen = { taken: 0, refused: 0 };
  const wrong = [];
  for (const podSelector of SELECTORS) for (const entry of ENTRIES) {
    const opened = calls.filter(({ pod, port, protocol }) => selects(podSelector, pod.labels) && (entry === undefined || entryOpens(entry, pod, port, protocol)));
    for (const peer of PEERS) for (const web of [behindServices("web"), behindServices("web", "spare")]) {
      const undeclared = from.get(peer).some((caller) => opened.some(({ pod, port, protocol }) => !isDeclared(web, caller, pod.labels.app, port, protocol)));
      let taken = true;
      try {
        held(web, podSelector, { ...(peer && { from: [peer] }), ...(entry && { ports: [entry] }) });
      } catch (error) {
        assert.match(error.message, /and cluster\.toml says who calls "web"/);
        taken = false;
      }
      seen[taken ? "taken" : "refused"] += 1;
      if (taken === undeclared) wrong.push({ taken, podSelector, peer, entry, behind: web.behind });
    }
  }
  assert.deepEqual(wrong.slice(0, 5), []);
  // It is a rule of both kinds many times over.
  assert.ok(seen.taken > 3_000 && seen.refused > 3_000, JSON.stringify(seen));
});

test("each peer and each port of a rule is read, each rule of a policy, and each policy", () => {
  const [orders, elsewhere] = [inNamespace("orders"), inNamespace("elsewhere")];
  const good = { from: [orders], ports: [{ port: 9090 }] };
  const run = (...policies) => holdCallers([{ label: "web.yaml", objects: [deployment("web")] }, ...policies.map((p) => ({ label: `${p.metadata.name}.yaml`, objects: [p] }))], {
    bundle: "web", env: ENV, numbersIn: behindServices("web").numbersIn, callers: [{ source: { namespace: "orders", labels: {} }, port: "admin" }], open: [],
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

test("a port's name is the number a pod's own containers give it, in each pod a policy may select or the Service does", () => {
  const pods = (labels, ports, init = []) => ({
    apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "d" },
    spec: { template: { metadata: { labels }, spec: { initContainers: [{ name: "i", ports: init }], containers: [{ name: "c", ports }] } } },
  });
  const PORT = [declaredPort("http", 80, "edge")];
  const front = { app: "web", tier: "front" };
  /** How many callers a policy on `podSelector` admits at `entry`, where a Service sends http to port `at` of the pods in front. */
  const run = (at, entry, workloads, podSelector = {}) => {
    const objects = [...workloads, serviceOf(PORT, front, () => at)];
    return holdCallers([{ label: "web.yaml", objects: [...objects, { ...policy("p"), spec: { podSelector, ingress: [{ ports: [entry] }] } }] }],
      { bundle: "web", env: ENV, callers: [], open: [{ name: "http", at: [at] }], numbersIn: numbersIn(PORT, objects) }).length;
  };
  const http = { name: "http", containerPort: 8080 };
  // An init container may serve one too.
  assert.equal(run(8080, { port: "http" }, [pods(front, [], [http])]), 1);
  // A port of another protocol is none that a rule for TCP names.
  assert.equal(run(8080, { port: "http" }, [pods(front, [http]), pods({ app: "dns" }, [{ ...http, containerPort: 53, protocol: "UDP" }])]), 1);
  assert.throws(() => run(8080, { port: "http" }, [pods(front, [http]), pods({ app: "cache" }, [{ ...http, containerPort: 6379 }])]), /at TCP port "http",/);
  // The Service selects by each of its labels.
  assert.throws(() => run("http", { port: 6379 }, [pods(front, [http]), pods({ app: "web", tier: "back" }, [{ ...http, containerPort: 6379 }])]), /at TCP port 6379,/);
  // What the port is in one pod may be another port in the next, though one Service sends to both.
  const two = [pods({ ...front, turn: "a" }, [http]), pods({ ...front, turn: "b" }, [{ ...http, containerPort: 8081 }])];
  assert.equal(run("http", { port: "http" }, two), 1);
  assert.equal(run("http", { port: 8081 }, two, { matchLabels: { turn: "b" } }), 1);
  assert.throws(() => run("http", { port: 8080 }, two, { matchLabels: { turn: "b" } }), /at TCP port 8080,/);
  assert.throws(() => run("http", { port: 8080 }, two), /at TCP port 8080,/);
  // Of pods that the manifest does not show, what the Service writes is all that is known.
  for (const [at, taken, refused] of [["http", "http", 8080], [8080, 8080, "http"]]) {
    assert.equal(run(at, { port: taken }, []), 1);
    assert.throws(() => run(at, { port: refused }, []), new RegExp(`at TCP port ${JSON.stringify(refused)},`));
  }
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
  const run = async (port, edit = () => {}) => {
    const { cluster, manifests } = await declared(bundles, [...INTO_ADMIN, to("vm", "web", "dial", port)]);
    const web = editYaml(manifests.web, (docs) => {
      const { spec } = objectIn(docs, "Service", "web");
      const dialled = { ...named(spec.ports, port, "ports"), nodePort: 30080 };
      docs.push({ apiVersion: "v1", kind: "Service", metadata: { name: "web-outside" }, spec: { type: "NodePort", selector: { ...spec.selector }, ports: [dialled] } });
      edit(docs);
    });
    return { lowered: manifests.web, ...lowered({ cluster, manifests: { ...manifests, web } }) };
  };
  const dialled = await run("http");
  assert.deepEqual([objectsIn(dialled.lowered).map((o) => o.kind), dialled.edgePorts], [["Deployment", "Service"], []]);
  // Any source may be named at that port, and at no other of the bundle's.
  await run("admin", having(policy("theirs", { ports: [{ port: 9090 }] })));
  await assert.rejects(run("http", having(policy("theirs", { ports: [{ port: 9090 }] }))), /NetworkPolicy "theirs" admits every source at TCP port 9090, .*callers of any kind may reach "http" \(TCP port 8080 of its pods\) of "web"/);
  // With an edge port beside the one it dials, that one's policy is lowered. No other port keeps the Service inside.
  const both = await run("admin");
  assert.deepEqual(objectsIn(both.lowered).map((o) => o.metadata.name), ["web", "web", "web-edge"]);
  assert.deepEqual(both.edgePorts.map(({ port, admitted }) => [port, admitted.map((a) => a.source)]), [["http", ["every source"]]]);
  assert.match(headerOf(both.lowered).join("\n"), /an Ingress or an\nHTTPRoute, or the type NodePort or LoadBalancer on the Service\.$/);
});

// ── what a bundle's pods may call ─────────────────────────────────────────

/** A NetworkPolicy of an operator's on what the pods `podSelector` selects may call. */
const calling = (name, podSelector, ...egress) => ({ ...policy(name), spec: { podSelector, policyTypes: ["Egress"], egress } });

test("a rule on what a bundle's pods may call is taken exactly when the policy written for the bundle admits each call it does", () => {
  const ports = { http: 8080, admin: 9090, side: 7070 };
  const others = CALLERS.map((pod) => (pod === OUTSIDE ? pod : { ...pod, ports }));
  const calls = others.flatMap((other) => [53, 54, 8080, 8081, 9090, 7070, 5000].flatMap((port) => ["TCP", "UDP", "SCTP"].map((protocol) => ({ other, port, protocol }))));
  const entries = [...ENTRIES, { port: 53 }, { protocol: "UDP", port: 53 }, { protocol: "SCTP", port: 53 }, { port: 53, endPort: 53 }, { port: 53, endPort: 54 }];
  // A port's name is one that a pod gives it. What a rule admits by one at an address is not known, so there it counts as every port.
  const opens = (entry, { other, port, protocol }) =>
    entry === undefined || (other === OUTSIDE && typeof entry.port === "string") || entryOpens(entry, other, port, protocol);
  const rules = PEERS.flatMap((peer) => entries.map((entry) => ({
    rule: { ...(peer && { to: [peer] }), ...(entry && { ports: [entry] }) },
    admits: calls.filter((call) => (peer === undefined || peerNames(peer, "web", call.other)) && opens(entry, call)),
  })));
  const service = { [KNATIVE_POD]: "web" };
  const some = [{}, { app: "a" }, { app: "b" }, { tier: "x" }, service, { [KNATIVE_POD]: "other" }];
  // A kubernetes bundle's pods are any in its namespace. A knative one's have what its template gives them, and what a controller adds.
  const kinds = [[{}, {}, some], [service, { ...service, app: "a" }, [{ ...service, app: "a" }, { ...service, app: "a", tier: "x" }]]];
  const seen = { taken: 0, refused: 0 };
  const wrong = [];
  for (const [pods, labels, own] of kinds) for (const reached of [[], ["orders"], ["billing", "orders"]]) for (const throughKnative of [false, true]) {
    const at = { namespace: "web", pods, reached, throughKnative };
    const written = mayCall({ cluster: CLUSTER, env: ENV, bundle: "web" }, at);
    const declares = new Set(calls.filter(({ other, port, protocol }) => goesThrough([written], { namespace: "web", labels: own[0] }, other, port, protocol)));
    for (const podSelector of [...some.map((matchLabels) => ({ matchLabels })), { matchExpressions: [oneOf("app", "a", "b")] }]) {
      const selected = own.some((of) => selects(podSelector, of));
      for (const { rule, admits } of rules) {
        let taken = true;
        try {
          holdCalls([{ label: "web.yaml", objects: [calling("theirs", podSelector, rule)] }], "web", labels, at);
        } catch (error) {
          assert.match(error.message, /and cluster\.toml says what "web" calls/);
          taken = false;
        }
        seen[taken ? "taken" : "refused"] += 1;
        if (taken === (selected && admits.some((call) => !declares.has(call)))) wrong.push({ taken, at, podSelector, rule });
      }
    }
  }
  assert.deepEqual(wrong.slice(0, 5), []);
  assert.ok(seen.taken > 10_000 && seen.refused > 10_000, JSON.stringify(seen));
});

const READER = bundle("reader", "kubernetes", { outside: ANY_HOST });
const HOST = { ...bundle("web", "kubernetes", { args: ["serve", "/etc/workerd/config.capnp"] }), tier: "hypervisor", hypervisorRationale: "a fixture", workerdServiceName: "web" };
const INNER = { name: "inner", kind: "workerd", tier: "cluster", workerdServiceName: "inner-worker", workerd: { host: "web" } };
const STORE = [HOST, bundle("orders"), bundle("queue", "knative"), bundle("cart", "knative"), READER];
const CONNECTED = [to("web", "orders"), toService("web", "ledger", "ops"), to("orders", "queue"), to("queue", "orders")];
const adding = (...policies) => (docs) => { docs.push(...policies); };
const store = (edit, connections = CONNECTED) => applied(STORE, connections, edit);

test("a refusal names the policy, whom it lets the pods call and where, and what to declare", async () => {
  const says = (who, call) => `bundle "${who}" manifest ${who}.yaml: NetworkPolicy "theirs" lets "${who}" call ${call}, and cluster.toml says what "${who}" calls. ` +
    "The policies that select a pod add up, so the one this command writes would not refuse that call (ADR-0070 §4). ";
  for (const who of ["web", "queue"]) {
    const refuses = (rule, call, declare) => assert.rejects(store({ [who]: adding(calling("theirs", {}, rule)) }), new Error(`${says(who, call)}${declare}. Or take the rule out`));
    await refuses({ to: [inNamespace("istio-system")], ports: [{ port: 15012 }] }, '{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"istio-system"}}} at TCP port 15012',
      `Declare a connection from "${who}" to what it calls there, a bundle or a Service (kubernetesService), and this command writes the rule`);
    await refuses({ to: [{ namespaceSelector: { matchLabels: { team: "shop" } } }] }, '{"namespaceSelector":{"matchLabels":{"team":"shop"}}} at every port',
      `Name the namespace by its label kubernetes.io/metadata.name, and declare a connection from "${who}" to what it calls there`);
    const outside = `A rule that names no pods admits hosts outside the cluster: name the pods it calls, or declare outside = "any" under the [bundles.external] of "${who}"`;
    await refuses({ ports: [{ port: 443 }] }, "every address at TCP port 443", outside);
    await refuses({ to: [{ ipBlock: { cidr: "169.254.169.254/32" } }] }, '{"ipBlock":{"cidr":"169.254.169.254/32"}} at every port', outside);
  }
});

test("each peer and each port of a rule on calls is read, each rule of a policy, and each policy that may select a pod", async () => {
  const good = { to: [inNamespace("orders")], ports: [{ port: 8080 }] };
  const elsewhere = inNamespace("elsewhere");
  for (const [what, ...policies] of [
    ["the second peer", calling("p", {}, { ...good, to: [...good.to, elsewhere] })],
    ["the second port", calling("p", {}, { ports: [{ port: 53 }, { port: 443 }] })],
    ["the second rule", calling("p", {}, good, { ...good, to: [elsewhere] })],
    ["the second policy", calling("good", {}, good), calling("p", {}, { to: [elsewhere] })],
    // A controller may make a pod with any label, and every pod of the namespace is the bundle's.
    ["a policy that selects no pod the manifest states", calling("p", { matchLabels: { app: "elsewhere" } }, { to: [elsewhere] })],
  ]) await assert.rejects(store({ web: adding(...policies) }), /NetworkPolicy "p" lets "web" call /, what);
  await store({ web: adding(calling("p", {}, good, { ports: [{ port: 53 }, { protocol: "UDP", port: 53 }] })) });
});

test("a policy of a manifest may let the pods call what the bundle's connections reach, and no more", async () => {
  /** Whether a policy that lets bundle `who` call what `rule` names is taken. */
  const takes = async (who, rule, connections) => {
    try {
      await store({ [who]: adding(calling("theirs", {}, rule)) }, connections);
      return true;
    } catch (error) {
      assert.match(error.message, new RegExp(`NetworkPolicy "theirs" lets "${who}" call `));
      return false;
    }
  };
  const [orders, ops, own] = ["orders", "ops", "web"].map((name) => ({ to: [inNamespace(name)] }));
  const anyPod = { to: [{ namespaceSelector: {} }] };
  const without = (name) => CONNECTED.filter((c) => c.name !== name);
  assert.deepEqual(await Promise.all([
    // Another bundle, and a Service cloister does not place, each by its namespace.
    takes("web", orders), takes("web", orders, without("orders")), takes("web", ops), takes("web", ops, without("ledger")),
    // A kubernetes bundle's own pods, which are each other's peers, and a knative one's, which are not.
    takes("web", own), takes("web", { to: [{ podSelector: {} }] }), takes("queue", { to: [{ podSelector: {} }] }),
    // Any pod, where a connection reaches a Knative Service.
    takes("orders", anyPod), takes("orders", anyPod, without("queue")), takes("web", anyPod),
  ]), [true, false, true, false, true, true, false, true, false, false]);
});

test("a bundle that declares outside = \"any\" calls what its manifest's policies say, and everything where they say nothing", async () => {
  const reaches = async (edit) => {
    const { policies, theirs, pods } = await store(edit, [...CONNECTED, to("reader", "orders")]);
    const all = [...policies, ...theirs.map((p) => ({ ...p, metadata: { namespace: "reader", ...p.metadata } }))];
    return [OUTSIDE, pods.orders].map((other) => goesThrough(all, pods.reader, other, 8080));
  };
  assert.deepEqual(await reaches({}), [true, true]);
  // A policy of the operator's then says all that the pods call, the bundle's connections too.
  const cidr = { to: [{ ipBlock: { cidr: "203.0.113.0/24" } }] };
  assert.deepEqual(await reaches({ reader: adding(calling("theirs", {}, cidr)) }), [true, false]);
  assert.deepEqual(await reaches({ reader: adding(calling("theirs", {}, cidr, { to: [inNamespace("orders")] })) }), [true, true]);
});

test("a policy in the manifest of another knative bundle in the namespace is held to what each bundle it may select declares", async () => {
  /** queue and cart in one namespace, and a policy in cart's manifest that selects `podSelector`. */
  const beside = (podSelector, { of = "shop", labels = {} } = {}) => store({
    queue: (docs) => {
      const service = objectIn(docs, "Service", "queue");
      service.metadata.namespace = "shop";
      service.spec.template.metadata = { labels };
    },
    cart: (docs) => {
      objectIn(docs, "Service", "cart").metadata.namespace = of;
      docs.push(calling("theirs", podSelector, { to: [inNamespace("orders")] }));
    },
  }, [...CONNECTED.filter((c) => c.from !== "queue"), to("cart", "orders")]);
  const says = /^Error: bundle "cart" manifest cart\.yaml: NetworkPolicy "theirs" lets "queue" call /;
  // cart declares that call, and queue does not.
  await assert.rejects(beside({}), says);
  await assert.rejects(beside({ matchLabels: { [KNATIVE_POD]: "queue" } }), says);
  await beside({ matchLabels: { [KNATIVE_POD]: "cart" } });
  // A label that queue's template gives another value selects none of its pods. One it does not give, a controller may.
  await beside({ matchLabels: { app: "cart" } }, { labels: { app: "queue" } });
  await assert.rejects(beside({ matchLabels: { app: "cart" } }), says);
  await beside({}, { of: "elsewhere" });
});

test("a policy that names the namespace a connection reaches says that the bundle uses it, as a value does", async () => {
  /** What is said of each connection, with `policies` in bundle `who`'s manifest and no value that names one. */
  const saidWith = async (who, connections, ...policies) => {
    const { cluster, manifests } = await declared([...STORE, INNER], connections);
    manifests[who] = editYaml(manifests[who], (docs) => { docs.push(...policies); });
    return addressNotes(lowered({ cluster, manifests })).map(({ kind, text }) => [kind, text]);
  };
  const notesOf = (connections, ...policies) => saidWith("web", connections, ...policies);
  const mesh = toService("web", "istiod", "istio-system");
  const unknown = (edge) => ["unknown", `connection ${edge}: no env, args or command value names it`];
  const [ISTIOD, ORDERS] = ['"istiod" from "web" to Service "istiod" in namespace "istio-system", port 8080', '"orders" from "web" to "orders"'].map(unknown);
  assert.deepEqual(await notesOf([mesh, to("web", "orders")]), [ORDERS, ISTIOD]);
  // Once for a policy, however many of its rules name the namespace. A rule that names none says nothing of a connection.
  const sidecar = calling("sidecar", {}, { to: [inNamespace("istio-system")], ports: [{ port: 15012 }] }, { to: [inNamespace("istio-system"), { podSelector: {} }] }, { ports: [{ port: 53 }] });
  assert.deepEqual(await notesOf([mesh, to("web", "orders")], sidecar), [["evidenced", '"web" NetworkPolicy "sidecar" names namespace "istio-system": connection "istiod"'], ORDERS]);
  // Each connection that reaches the namespace, and each namespace that a policy names.
  const both = calling("both", {}, { to: [inNamespace("orders"), inNamespace("istio-system")] });
  assert.deepEqual(await notesOf([mesh, toService("web", "traces", "istio-system"), to("web", "orders")], both), [
    ["evidenced", '"web" NetworkPolicy "both" names namespace "orders": connection "orders"'],
    ["evidenced", '"web" NetworkPolicy "both" names namespace "istio-system": connection "istiod", connection "traces"'],
  ]);
  // A Worker's connection is its host's pods' to call. Another bundle's is not, though both have one name.
  assert.deepEqual(await notesOf([to("inner", "orders"), to("cart", "orders"), mesh, toService("cart", "istiod", "istio-system")], both), [
    ["evidenced", '"web" NetworkPolicy "both" names namespace "orders": connection "orders", which the Worker "inner" inside "web" declares'],
    ["evidenced", '"web" NetworkPolicy "both" names namespace "istio-system": connection "istiod"'],
    unknown('"orders" from "cart" to "orders"'), unknown('"istiod" from "cart" to Service "istiod" in namespace "istio-system", port 8080'),
  ]);
  // A knative bundle's says so too.
  assert.deepEqual(await saidWith("queue", [to("queue", "orders")], calling("one", {}, { to: [inNamespace("orders")] })), [
    ["evidenced", '"queue" NetworkPolicy "one" names namespace "orders": connection "orders"'],
  ]);
  // Knative's ingress answers for a Knative Service, from a namespace of its own.
  assert.deepEqual(await notesOf([to("web", "queue")], calling("one", {}, { to: [inNamespace("queue")] })), [unknown('"queue" from "web" to "queue"')]);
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
    await assert.rejects(publishedBy([WEB], serving(spec)), /so it publishes its ports outside the cluster's network, "admin" among them\..*say so in cluster\.toml: by expose = "edge"/s);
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
      /: Service "web" port "admin" goes to the port of its pods that port "http" goes to \(8080\), and cluster\.toml gives the second alone expose = "edge"\. Whoever reaches the second reaches the first, so an edge into "admin" would not be held at "policy" \(ADR-0070 §3\)\. Give each a port of its own, or give "admin" expose = "edge" too$/,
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
    'HTTPRoute, or a second Service of type NodePort or LoadBalancer, for port "http" alone.',
    'The one here stays ClusterIP: it has port "admin" too, which cluster.toml does not let',
    "callers of any kind reach.",
  ];
  const header = await last(SHOP);
  assert.deepEqual(header.slice(-says.length).map((line) => line.trim()), says);
  assert.match(header[1], /^"web" as a Deployment, a Service and a NetworkPolicy\./);
  assert.deepEqual((await last(ONE_PORT)).slice(-2), ["What brings a caller there from outside the cluster is yours to add: an Ingress or an", "HTTPRoute, or the type NodePort or LoadBalancer on the Service."]);
});
