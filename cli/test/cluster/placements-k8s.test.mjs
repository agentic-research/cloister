// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Placements, the channel-strength rail, and the forwarded kubernetes
// lowering (ADR-0070 §2–4), cloister-991e65.
//
// Run with:
//   node --test cli/test/cluster/placements-k8s.test.mjs
//
// The fixture is the kind demo at tools/dolt-grpc-demo/k8s/: two bundles
// forwarded to kubernetes for env "local", joined by `orders-db`.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { parseAllDocuments } from "yaml";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { ADDRESS_FAIL_ON, ADDRESS_FAIL_ON_RETIRED, addressNotes, bridgedEdges, knativeWires, lowerK8s, nodePortReader } from "../../lib/cluster/emit-k8s.mjs";
import { addressesIn, clusterService, startedPods, textsOf, tokenForm } from "../../lib/cluster/manifest-addresses.mjs";
import { manifestObjects } from "../../lib/cluster/manifest-objects.mjs";
import { hostPorts, WORKLOADS } from "../../lib/cluster/manifest-pods.mjs";
import { publishedHostPort } from "../../lib/cluster/manifest-services.mjs";
import { BLESSED_LABELS } from "../../lib/app-protocol.mjs";
import { assertPortsAndConnections, meetStrength, strengthOf } from "../../lib/cluster/connections.mjs";
import { clusterGraph } from "../../lib/cluster/graph.mjs";
import { emitK8sDir, main as clusterMain } from "../../commands/cluster.mjs";
import { FAIL_ON_KINDS } from "../../commands/inspect.mjs";
import { EXIT_FINDINGS } from "../../lib/fail-on.mjs";
import { held } from "../fixtures/kubernetes-cluster.mjs";
import { planFromToml } from "../fixtures/launch-plan.mjs";
import { parseImageRef } from "../../lib/oci-artifact.mjs";
import { tableAdmits } from "../fixtures/platform-admits-table.mjs";
import { bundleIn, callerRulesIn, editToml, editYaml, named, objectIn } from "../fixtures/parsed.mjs";

const ADMITS = tableAdmits({
  "linux/arm64": { admitted: ["linux/arm64", "linux/arm64/v8"], overlapping: ["linux/arm64", "linux/arm64/v8"] },
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const DEMO = resolve(ROOT, "tools/dolt-grpc-demo/k8s");
const DEMO_TOML = readFileSync(join(DEMO, "cluster.toml"), "utf8");
const MANIFESTS = {
  "dolt.yaml": readFileSync(join(DEMO, "dolt.yaml"), "utf8"),
  "orders.yaml": readFileSync(join(DEMO, "orders.yaml"), "utf8"),
};

/** The labels of each policy written for `bundle` of the demo: by whom, and for what. */
const writtenFor = (bundle) => ({
  "app.kubernetes.io/managed-by": "cloister",
  "cloister.art/cluster": "dolt-grpc-demo",
  "cloister.art/env": "local",
  "cloister.art/bundle": bundle,
});

async function emit(toml = DEMO_TOML, manifests = MANIFESTS, env = "local") {
  const cluster = await parseTomlToCluster(toml);
  return lowerK8s({
    cluster,
    env,
    readManifest: (p) => {
      if (!(p in manifests)) throw new Error(`fixture has no ${p}`);
      return manifests[p];
    },
  }).files;
}

function docs(text) {
  return parseAllDocuments(text).map((d) => d.toJS()).filter(Boolean);
}

/** The demo TOML with `bundle` placed by `rows`, in place of the rows it declares. */
function placeAs(toml, bundle, ...rows) {
  return editToml(toml, (doc) => { bundleIn(doc, bundle).placements = rows; });
}

const KUBERNETES = (manifest, env = "local") => ({ env, kind: "kubernetes", manifest });
const MICROVM = { env: "local", kind: "microvm" };

/** Make a bundle a microVM bundle (executionMode + entryPoint) in the demo TOML. */
function asMicrovm(toml, bundle) {
  return editToml(toml, (doc) => { Object.assign(bundleIn(doc, bundle).external, { entryPoint: `/bin/${bundle}`, executionMode: "microvm" }); });
}

/** The demo TOML with its connection, orders-db, asking for `minStrength`. */
function askingFor(toml, minStrength) {
  return editToml(toml, (doc) => { named(doc.connections, "orders-db", "connections").minStrength = minStrength; });
}

const DOLT_IMAGE = "dolthub/dolt-sql-server:1.86.1@sha256:d492a79d22bc4bca51aa054293af95734a93ae005c22c80751148814379c8242";

// ── Strength rail (ADR-0070 §3) ──────────────────────────────────────────

test("strengthOf: microvm = capability, kubernetes = policy, everything else = none", () => {
  assert.equal(strengthOf("microvm"), "capability");
  assert.equal(strengthOf("kubernetes"), "policy");
  for (const k of ["compose", "knative", "cloudRun", "", "anything"]) assert.equal(strengthOf(k), "none");
});

test("meetStrength is the weaker of the two ends", () => {
  assert.equal(meetStrength("capability", "capability"), "capability");
  assert.equal(meetStrength("capability", "policy"), "policy");
  assert.equal(meetStrength("policy", "none"), "none");
});

test("the demo (kubernetes ↔ kubernetes, minStrength policy) builds", async () => {
  const c = await parseTomlToCluster(DEMO_TOML);
  assert.equal(c.connections[0].minStrength, "policy");
  assert.deepEqual(c.bundles[0].placements, [{ env: "local", kind: "kubernetes", manifest: "dolt.yaml", ports: [], name: "", sharesNetworkOf: "", container: "", secrets: [], extraManifests: [] }]);
});

test("kubernetes ↔ kubernetes does not meet minStrength capability, naming both placements", async () => {
  await assert.rejects(
    parseTomlToCluster(askingFor(DEMO_TOML, "capability")),
    /connection "orders-db" \(from "orders"\) env "local": minStrength "capability" is not met — "orders" is placed "kubernetes" and "dolt" is placed "kubernetes", so the edge's strength is "policy"/,
  );
});

function microvmBoth(minStrength) {
  let t = asMicrovm(DEMO_TOML, "dolt");
  t = asMicrovm(t, "orders");
  t = placeAs(t, "dolt", MICROVM);
  t = placeAs(t, "orders", MICROVM);
  return askingFor(t, minStrength);
}

test("microvm ↔ microvm meets minStrength capability", async () => {
  const c = await parseTomlToCluster(microvmBoth("capability"));
  assert.equal(c.connections[0].minStrength, "capability");
});

test("microvm → kubernetes is bridged: the edge is none, and minStrength policy is refused, saying why", async () => {
  let t = asMicrovm(DEMO_TOML, "orders");
  t = placeAs(t, "orders", MICROVM);
  // The demo asks orders-db for "policy". The meet of the two kinds would be
  // policy, but the dial arrives through dolt's node port (ADR-0070 §3,
  // amendment of 2026-12-08).
  await assert.rejects(
    parseTomlToCluster(t),
    /connection "orders-db" \(from "orders"\) env "local": minStrength "policy" is not met — the edge's strength is "none": port "mysql" of "dolt" is dialled from the host through its node port, for "orders"'s connection "orders-db"\. A caller through a node port has no pod to select, so the NetworkPolicy that lets it in admits every source on that port \(ADR-0070 §3\)/,
  );
  // With no minimum, the same edge is legal in the graph.
  await parseTomlToCluster(askingFor(t, ""));
});

test("an unknown minStrength is refused", async () => {
  await assert.rejects(
    parseTomlToCluster(askingFor(DEMO_TOML, "strong")),
    /minStrength "strong" is not one of none, policy, capability/,
  );
});

// ── Placement checks ─────────────────────────────────────────────────────

const placementRefusals = [
  ["duplicate env",
    (t) => placeAs(t, "dolt", KUBERNETES("dolt.yaml"), KUBERNETES("dolt.yaml")),
    /bundle "dolt" declares a placement for env "local" more than once/],
  ["unknown kind",
    (t) => placeAs(t, "dolt", { env: "local", kind: "nomad" }),
    /kind "nomad" is not one of microvm, compose, kubernetes, knative, cloudRun/],
  ["microvm without executionMode microvm",
    (t) => placeAs(t, "dolt", MICROVM),
    /kind "microvm" requires executionMode = "microvm" \(the bundle declares ""\) — the two must agree/],
  ["compose for an environment no compose file is written for",
    (t) => placeAs(t, "dolt", { env: "local", kind: "compose" }),
    /^Error: bundle "dolt" placement env "local": kind "compose" runs a bundle from the compose file, which is written for env "compose" alone, so nothing would run it in env "local"\. Write env = "compose" in the row, or, where the bundle has a row for env "compose", take this one out \(ADR-0070 §2\)$/],
  ["compose for a second environment",
    (t) => placeAs(t, "dolt", { env: "compose", kind: "compose" }, { env: "local", kind: "compose" }),
    /bundle "dolt" placement env "local": kind "compose" runs a bundle from the compose file/],
  ["a manifest on a constructed kind",
    (t) => placeAs(asMicrovm(t, "dolt"), "dolt", { ...MICROVM, manifest: "dolt.yaml" }),
    /kind "microvm" is constructed by cloister and takes no manifest/],
  ["an absolute manifest path",
    (t) => placeAs(t, "dolt", KUBERNETES("/etc/dolt.yaml")),
    /manifest "\/etc\/dolt.yaml" is absolute/],
  ["a manifest path escaping the cluster dir",
    (t) => placeAs(t, "dolt", KUBERNETES("../dolt.yaml")),
    /manifest "..\/dolt.yaml" has a ".." segment/],
  ["a connection end with no placement for the env",
    (t) => placeAs(t, "dolt", KUBERNETES("dolt.yaml", "staging")),
    /bundle "dolt" is the target of connection "orders-db" but has no placement for env "local"/],
];

for (const [label, edit, pattern] of placementRefusals) {
  test(`toml-to-cluster refuses by name: placement ${label}`, async () => {
    await assert.rejects(parseTomlToCluster(edit(DEMO_TOML)), pattern);
  });
}

test("placements and minStrength round-trip through cluster-to-toml", async () => {
  const c = await parseTomlToCluster(DEMO_TOML);
  assert.deepEqual(await parseTomlToCluster(clusterToToml(c)), c);
});

// ── kubernetes emitter: positive ─────────────────────────────────────────

test("cluster k8s: files, unchanged manifests, and the exact NetworkPolicy objects", async () => {
  const files = await emit();
  assert.deepEqual(files.map((f) => f.path), [
    "dolt/00-namespace.yaml",
    "dolt/10-dolt.yaml",
    "dolt/20-networkpolicy.yaml",
    "dolt/20-resourcequota.yaml",
    "orders/00-namespace.yaml",
    "orders/10-orders.yaml",
    "orders/20-networkpolicy.yaml",
    "orders/20-resourcequota.yaml",
  ]);
  const byPath = Object.fromEntries(files.map((f) => [f.path, f.content]));
  // Forwarded means forwarded: byte-for-byte copies.
  assert.equal(byPath["dolt/10-dolt.yaml"], MANIFESTS["dolt.yaml"]);
  assert.equal(byPath["orders/10-orders.yaml"], MANIFESTS["orders.yaml"]);

  assert.deepEqual(docs(byPath["dolt/00-namespace.yaml"]), [
    { apiVersion: "v1", kind: "Namespace", metadata: { name: "dolt", labels: { "app.kubernetes.io/managed-by": "cloister", "pod-security.kubernetes.io/enforce": "baseline", "pod-security.kubernetes.io/enforce-version": "v1.37" } } },
  ]);
  const deny = (ns) => ({
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: "cloister-default-deny-ingress", namespace: ns, labels: writtenFor(ns) },
    spec: { podSelector: {}, policyTypes: ["Ingress"], ingress: [{ from: [{ podSelector: {} }] }] },
  });
  const calls = (ns, ...reached) => ({
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: `cloister-calls-${ns}`, namespace: ns, labels: writtenFor(ns) },
    spec: {
      podSelector: {},
      policyTypes: ["Egress"],
      egress: [
        { to: [{ podSelector: {} }, ...reached.map((name) => ({ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": name } } }))] },
        { ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }] },
      ],
    },
  });
  assert.deepEqual(docs(byPath["dolt/20-networkpolicy.yaml"]), [
    deny("dolt"),
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: {
        name: "cloister-admits-dolt", namespace: "dolt", labels: writtenFor("dolt"),
        annotations: { "cloister.art/admits": 'connection "orders-db" from "orders"' },
      },
      spec: {
        podSelector: { matchLabels: { app: "dolt" } },
        policyTypes: ["Ingress"],
        ingress: [
          {
            from: [
              {
                namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "orders" } },
                podSelector: {},
              },
            ],
            ports: [{ protocol: "TCP", port: 3306 }],
          },
        ],
      },
    },
    calls("dolt"),
  ]);
  // Nothing connects TO orders, so its namespace admits its own pods alone. The
  // policy on its callers is written all the same, in place of an earlier run's.
  assert.deepEqual(docs(byPath["orders/20-networkpolicy.yaml"]), [
    deny("orders"),
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name: "cloister-admits-orders", namespace: "orders", labels: writtenFor("orders") },
      spec: { podSelector: { matchLabels: { app: "orders" } }, policyTypes: ["Ingress"] },
    },
    calls("orders", "dolt"),
  ]);
});

test("cluster k8s output is deterministic", async () => {
  assert.deepEqual(await emit(), await emit());
});

test("cluster k8s: a manifest that declares its own Namespace gets none added", async () => {
  const withNs = { ...MANIFESTS, "dolt.yaml": `apiVersion: v1\nkind: Namespace\nmetadata:\n  name: dolt\n---\n${MANIFESTS["dolt.yaml"]}` };
  const files = await emit(DEMO_TOML, withNs);
  assert.equal(files.some((f) => f.path === "dolt/00-namespace.yaml"), false);
});

test("cluster k8s: the policy port is the Service's targetPort (the pod's port)", async () => {
  const byName = { ...MANIFESTS, "dolt.yaml": doltServicePort({ targetPort: "mysql" }) };
  const policy = docs((await emit(DEMO_TOML, byName)).find((f) => f.path === "dolt/20-networkpolicy.yaml").content)[1];
  assert.deepEqual(policy.spec.ingress[0].ports, [{ protocol: "TCP", port: "mysql" }]);
});

test("cluster k8s: a Service port that states protocol TCP is the port it declares, as one that states none is", async () => {
  const stated = { ...MANIFESTS, "dolt.yaml": doltServicePort({ protocol: "TCP" }) };
  const policies = (files) => files.filter((f) => f.path.endsWith("-networkpolicy.yaml"));
  const written = policies(await emit(DEMO_TOML, stated));
  assert.ok(written.length > 0);
  assert.deepEqual(written, policies(await emit()));
});

// ── kubernetes emitter: refusals ─────────────────────────────────────────

/** Manifest `text` with `change` made to its Service "dolt". */
const doltServiceIn = (text, change) => editYaml(text, (docs) => change(objectIn(docs, "Service", "dolt")));
/** Manifest `text` with `fields` set on its Service's port "mysql". */
const servicePortIn = (text, fields) => doltServiceIn(text, (service) => Object.assign(named(service.spec.ports, "mysql", "ports"), fields));
/** dolt.yaml with `fields` set on its Service's port "mysql". */
const doltServicePort = (fields) => servicePortIn(MANIFESTS["dolt.yaml"], fields);

/** What `cluster k8s` says of dolt.yaml where no Service presents its declared port, and `lack` is why. */
const presentsNone = (lack) => new Error(
  `bundle "dolt" manifest dolt.yaml: no Service presents port "mysql" of bundle "dolt", which cluster.toml declares with expose "cluster". ` +
    `${lack}. A Service presents it with a TCP port that has name "mysql", port 3306 and appProtocol "art.mysql"`,
);

const manifestRefusals = [
  ["missing Service port",
    (m) => servicePortIn(m, { name: "sql" }),
    presentsNone('Service "dolt" has no port "mysql"')],
  ["Service port number mismatch",
    (m) => servicePortIn(m, { port: 3307 }),
    presentsNone('Service "dolt" port "mysql" has port 3307')],
  ["appProtocol mismatch",
    (m) => servicePortIn(m, { appProtocol: "mysql" }),
    presentsNone('Service "dolt" port "mysql" has appProtocol "mysql"')],
  // A declared port is a TCP number, and the policy admits TCP to it: a
  // Service port of another protocol was accepted, and its traffic dropped.
  ["a Service port that is UDP",
    (m) => servicePortIn(m, { protocol: "UDP" }),
    presentsNone('Service "dolt" port "mysql" has protocol "UDP"')],
  ["a Service port that is SCTP",
    (m) => servicePortIn(m, { protocol: "SCTP" }),
    presentsNone('Service "dolt" port "mysql" has protocol "SCTP"')],
  ["an object in another namespace",
    (m) => doltServiceIn(m, (service) => { service.metadata.namespace = "db"; }),
    /Service "dolt" is in namespace "db", but bundle "dolt"'s objects must be in namespace "dolt"/],
  ["a conflicting Namespace object",
    (m) => `apiVersion: v1\nkind: Namespace\nmetadata:\n  name: databases\n---\n${m}`,
    /declares Namespace "databases", but bundle "dolt" lives in namespace "dolt"/],
  // An object is identified by API group and kind. A Knative Service shares
  // only the word "Service" with a core one: read as a core Service it was
  // refused for having no selector, which a Knative Service never has.
  ["a Knative Service beside the core Service",
    (m) => `${m}---\napiVersion: serving.knative.dev/v1\nkind: Service\nmetadata:\n  name: dolt-kn\nspec:\n  template:\n    spec:\n      containers:\n        - image: example.com/dolt\n`,
    /Knative Service "dolt-kn" \(serving\.knative\.dev\/v1\) cannot be a "kubernetes" placement\..*Place bundle "dolt" kind = "knative".*Or give it a Deployment and a core v1 Service/],
  ["a Knative Service in place of the core Service",
    (m) => doltServiceIn(m, (service) => { service.apiVersion = "serving.knative.dev/v1beta1"; }),
    /Knative Service "dolt" \(serving\.knative\.dev\/v1beta1\) cannot be a "kubernetes" placement/],
  // Knative's activator calls the pods of either as it does a Service's.
  ...["Configuration", "Revision"].map((kind) => [`a Knative ${kind} written by itself`,
    (m) => `${m}---\napiVersion: serving.knative.dev/v1\nkind: ${kind}\nmetadata:\n  name: worker\n`,
    new RegExp(`Knative ${kind} "worker" \\(serving\\.knative\\.dev/v1\\) cannot be a "kubernetes" placement\\. Knative's own ingress and activator call its pods`)]),
  ["a Service of an unknown API group in place of the core Service",
    (m) => doltServiceIn(m, (service) => { service.apiVersion = "example.com/v1"; }),
    presentsNone("The manifest holds no core v1 Service")],
  ["an object with no apiVersion",
    (m) => `${m}---\nkind: ConfigMap\nmetadata:\n  name: settings\n`,
    /every document, and every item of a list, must be a Kubernetes object with an apiVersion and a kind/],
  ["a Service with no selector",
    (m) => doltServiceIn(m, (service) => { delete service.spec.selector; }),
    new Error(
      'bundle "dolt" manifest dolt.yaml: Service "dolt" has no spec.selector, so "the service is assumed to have an external process managing its endpoints" ' +
        '(ServiceSpec.selector, core/v1), and nothing says that bundle "dolt"\'s pods answer there. Give it the labels of the pods that do',
    )],
  ["unparseable YAML",
    (m) => `${m}\n  : : [\n`,
    /bundle "dolt" manifest dolt.yaml: line [0-9]+, column [0-9]+: YAML parse error/],
];

for (const [label, edit, pattern] of manifestRefusals) {
  test(`cluster k8s refuses by name: ${label}`, async () => {
    await assert.rejects(emit(DEMO_TOML, { ...MANIFESTS, "dolt.yaml": edit(MANIFESTS["dolt.yaml"]) }), pattern);
  });
}

// ADR-0074 §6: any forwarded placement may be a connection end. It is checked,
// not lowered, and its strength is "none" unless an emitter enforces it.
test("a connection end placed cloudRun is accepted, with strength none", async () => {
  const cloudRunLocal = [{ env: "local", kind: "cloudRun" }, KUBERNETES("dolt.yaml", "staging")];
  const unfloored = askingFor(placeAs(DEMO_TOML, "dolt", ...cloudRunLocal), "");
  await parseTomlToCluster(unfloored);
  // The floor still holds: nothing enforces a cloudRun end, so "policy" is not met.
  await assert.rejects(
    parseTomlToCluster(placeAs(DEMO_TOML, "dolt", ...cloudRunLocal)),
    /minStrength "policy" is not met — "orders" is placed "kubernetes" and "dolt" is placed "cloudRun", so the edge's strength is "none"/,
  );
});

test("an exposed port on a bundle placed only cloudRun is accepted", async () => {
  const t = askingFor(placeAs(DEMO_TOML, "dolt", { env: "local", kind: "cloudRun" }), "");
  await parseTomlToCluster(t);
});

// Every placement kind lowers or checks an exposed port, so the one row that
// used to hold none is refused as a row: workerd is not a placement.
test("a placement row of kind workerd fails the build (ADR-0089 §1)", () => {
  const bundles = [{ name: "dolt", kind: "external", executionMode: "", ports: [{ name: "mysql", port: 3306, appProtocol: "art.mysql", expose: "cluster" }], placements: [{ env: "local", kind: "workerd", manifest: "" }] }];
  assert.throws(
    () => assertPortsAndConnections(bundles, []),
    /bundle "dolt" placement env "local": "workerd" is not a placement\. workerd is a program that a placed process runs, so place the bundle whose image runs it \(microvm, compose, kubernetes, knative or cloudRun\), and name its Worker in workerdServiceName\. A Worker inside another bundle's workerd is a bundle of kind "workerd" that names its host, and has no placement row \(ADR-0089 §1\)/,
  );
});

test("cluster k8s refuses an edge into a bundle placed on Cloud Run: no lowering joins the two", () => {
  const placed = (name, kind) => ({ name, kind: { external: {} }, ports: [], placements: [{ env: "local", kind, manifest: `${name}.yaml` }] });
  const bundles = [placed("orders", "kubernetes"), placed("dolt", "cloudRun")];
  const connections = [{ from: "orders", name: "orders-db", appProtocol: "art.mysql", minStrength: "", targets: [{ env: "local", bundle: "dolt", port: "mysql" }] }];
  assert.throws(
    () => lowerK8s({ cluster: { metadata: { name: "demo" }, bundles, connections }, env: "local", readManifest: () => "" }),
    /joins "orders" \(kubernetes\) to "dolt" \(cloudRun\), and no lowering joins those two placements/,
  );
});

test("cluster k8s refuses a cross-tier edge (kubernetes → microvm): no lowering joins it", async () => {
  let t = asMicrovm(DEMO_TOML, "dolt");
  t = placeAs(t, "dolt", MICROVM);
  await assert.rejects(
    emit(t),
    /joins "orders" \(kubernetes\) to "dolt" \(microvm\), and no lowering joins those two placements\. Across placements, a microvm bundle may dial a kubernetes one, through LLO's broker \(cloister-55424e\)/,
  );
});

// ── bridged edge: microvm → kubernetes (cloister-55424e) ─────────────────

// dolt.yaml with its Service of type NodePort, publishing mysql on node port 30306.
const NODEPORT_DOLT = doltServiceIn(MANIFESTS["dolt.yaml"], (service) => {
  service.spec.type = "NodePort";
  named(service.spec.ports, "mysql", "ports").nodePort = 30306;
});

/**
 * orders is a microvm bundle dialing dolt, which stays kubernetes. The edge is
 * "none" (ADR-0070 §3), so the connection asks for no minimum.
 */
function bridgedToml() {
  let t = asMicrovm(DEMO_TOML, "orders");
  t = placeAs(t, "orders", MICROVM);
  return askingFor(t, "");
}
const bridgedManifests = { ...MANIFESTS, "dolt.yaml": NODEPORT_DOLT };

function svcObjects(servicePatch) {
  return manifestObjects(
    `apiVersion: v1\nkind: Service\nmetadata:\n  name: dolt\nspec:\n${servicePatch}`,
    "fixture",
  );
}
const DOLT_BUNDLE = { name: "dolt", ports: [{ name: "mysql", port: 3306, appProtocol: "art.mysql", expose: "cluster" }] };
const publish = (objects, port = "mysql") => publishedHostPort(DOLT_BUNDLE, [{ path: "dolt.yaml", label: "dolt.yaml", objects }], port, new Set([port]));

test("publishedHostPort reads the nodePort of the named Service port", () => {
  assert.equal(publish(manifestObjects(NODEPORT_DOLT, "x")), 30306);
  const lb = svcObjects("  type: LoadBalancer\n  selector:\n    app: dolt\n  ports:\n    - name: mysql\n      port: 3306\n      appProtocol: art.mysql\n      nodePort: 31000\n");
  assert.equal(publish(lb), 31000);
});

/** A Service's spec, of type `type` or none stated, whose port has `fields` beside the declared ones. */
const portOf = (fields, type = "NodePort") =>
  `${type ? `  type: ${type}\n` : ""}  selector:\n    app: dolt\n  ports:\n    - name: mysql\n      port: 3306\n      appProtocol: art.mysql\n${fields}`;
const DIALLED = 'dolt.yaml: a microvm bundle dials port "mysql" of bundle "dolt" at a node port on this host';
const YOURS = ". Cloister reads the port from the operator's manifest and does not choose it: ";
const STATE_ON = (service) => `${YOURS}state a \`nodePort\` on that port of Service "${service}"`;
const hostPortRefusals = [
  ["a missing Service port", "  type: NodePort\n  selector:\n    app: dolt\n  ports:\n    - name: other\n      port: 1\n      nodePort: 30001\n", presentsNone('Service "dolt" has no port "mysql"')],
  ["a ClusterIP Service", portOf("      nodePort: 30306\n", ""), new Error(`bundle "dolt" manifest ${DIALLED}, and no Service states one for it: Service "dolt" has type "ClusterIP"${STATE_ON("dolt")}, with \`type: NodePort\``)],
  ["an absent nodePort", portOf(""), new Error(`bundle "dolt" manifest ${DIALLED}, and no Service states one for it: Service "dolt" states no nodePort for port "mysql"${STATE_ON("dolt")}`)],
  ["a non-integer nodePort", portOf("      nodePort: abc\n"), new Error('dolt.yaml: Service "dolt" port "mysql" has nodePort "abc", which is not an integer 1-65535')],
  ["an out-of-range nodePort", portOf("      nodePort: 70000\n"), new Error('dolt.yaml: Service "dolt" port "mysql" has nodePort 70000, which is not an integer 1-65535')],
];
for (const [label, patch, re] of hostPortRefusals) {
  test(`publishedHostPort refuses ${label}, by name`, () => {
    assert.throws(() => publish(svcObjects(patch)), re);
  });
}

test("publishedHostPort takes the one node port that a Service states for the port, and refuses a manifest with none or two", () => {
  assert.throws(() => publish([]), presentsNone("The manifest holds no core v1 Service"));
  const another = (type, nodePort) => {
    const [service] = svcObjects(portOf(`      nodePort: ${nodePort}\n`, type));
    return { ...service, metadata: { name: "dolt-outside" } };
  };
  const inside = svcObjects(portOf("", ""));
  assert.equal(publish([...inside, another("NodePort", 30307)]), 30307);
  assert.throws(
    () => publish([...svcObjects(portOf("      nodePort: 30306\n")), another("LoadBalancer", 30307)]),
    new Error(`bundle "dolt" manifest ${DIALLED}, and more than one Service states one for it: "dolt" (30306) and "dolt-outside" (30307). Cloister does not choose between them. Leave one`),
  );
  const { ports: [port] } = another("NodePort", 30307).spec;
  delete port.nodePort;
  assert.throws(
    () => publish([...inside, { ...another("NodePort", 30307), spec: { type: "NodePort", selector: { app: "dolt" }, ports: [port] } }]),
    new Error(`bundle "dolt" manifest ${DIALLED}, and no Service states one for it: Service "dolt" has type "ClusterIP" and Service "dolt-outside" states no nodePort for port "mysql"${STATE_ON("dolt-outside")}`),
  );
  // One that has other ports would publish them too, and one with no address of its own can state none.
  const [dolt] = inside;
  for (const spec of [{ ...dolt.spec, ports: [...dolt.spec.ports, { name: "metrics", port: 9100 }] }, { ...dolt.spec, clusterIP: "None" }]) {
    assert.throws(
      () => publish([{ ...dolt, spec }]),
      new Error(`bundle "dolt" manifest ${DIALLED}, and no Service states one for it: Service "dolt" has type "ClusterIP"${YOURS}add a Service of \`type: NodePort\` for port "mysql" alone, with a \`nodePort\``),
    );
  }
});

test("cluster k8s admits a bridged edge by its port alone, in a rule that names no source, and says whose it is", async () => {
  const files = await emit(bridgedToml(), bridgedManifests);
  assert.deepEqual(objectIn(docs(files.find((f) => f.path === "dolt/20-networkpolicy.yaml").content), "NetworkPolicy", "cloister-admits-dolt"), {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: {
      name: "cloister-admits-dolt",
      namespace: "dolt",
      labels: writtenFor("dolt"),
      annotations: { "cloister.art/admits": 'connection "orders-db" from "orders", through a node port' },
    },
    spec: {
      podSelector: { matchLabels: { app: "dolt" } },
      policyTypes: ["Ingress"],
      ingress: [{ ports: [{ protocol: "TCP", port: 3306 }] }],
    },
  });
  assert.equal(files.some((f) => f.path.startsWith("orders/")), false, "the microvm bundle is not emitted");
});

test("bridgedEdges reports the connection, ends and host port", async () => {
  const cluster = await parseTomlToCluster(bridgedToml());
  const edges = bridgedEdges({ cluster, env: "local", readManifest: (p) => bridgedManifests[p] });
  assert.deepEqual(edges, [{ connection: "orders-db", from: "orders", dialer: "orders", to: "dolt", port: "mysql", hostPort: 30306 }]);
});

test("an all-kubernetes fixture has no bridged edge, and every rule on a caller names it", async () => {
  const rules = (await emit()).filter((f) => f.path.endsWith("/20-networkpolicy.yaml")).flatMap((f) => callerRulesIn(f.content));
  assert.deepEqual(rules.map(({ from }) => from?.length), [1]);
  const cluster = await parseTomlToCluster(DEMO_TOML);
  assert.deepEqual(
    bridgedEdges({ cluster, env: "local", readManifest: (p) => MANIFESTS[p] }),
    [],
  );
});

// ── what a bridged edge does to every other edge into its target ─────────
//
// The port it reaches is reached from outside the cluster's network, so every
// edge into that port is "none" (ADR-0070 §3, amendment of 2026-12-08). The
// target's others are held as they were. The parser and the graph read that
// from one function, `strengthsIn`, and the emitter holds the manifest to it.

/** A kubernetes bundle "reports" dialling dolt's port `port`, asking for `minStrength`. */
const reports = (port, minStrength, appProtocol = "art.mysql") => `
[[bundles]]
name = "reports"
kind = "external"
tier = "cluster"

[bundles.external]
image = "reports:dev"

[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "reports.yaml"

[[connections]]
from = "reports"
name = "reports-db"
appProtocol = "${appProtocol}"
minStrength = "${minStrength}"

[[connections.targets]]
env = "local"
bundle = "dolt"
port = "${port}"
`;

/** dolt with a second port, "admin". */
function withAdmin(toml) {
  return editToml(toml, (doc) => { bundleIn(doc, "dolt").ports.push({ name: "admin", port: 8080, appProtocol: "art.http", expose: "cluster" }); });
}

test("an in-cluster edge into the port a microvm bundle dials is none, and minStrength policy is refused, saying why", async () => {
  await assert.rejects(
    parseTomlToCluster(bridgedToml() + reports("mysql", "policy")),
    /connection "reports-db" \(from "reports"\) env "local": minStrength "policy" is not met — the edge's strength is "none": port "mysql" of "dolt" is dialled from the host through its node port, for "orders"'s connection "orders-db"\. A caller through a node port has no pod to select, so the NetworkPolicy that lets it in admits every source on that port \(ADR-0070 §3\)/,
  );
  // With no microvm caller, the NetworkPolicies hold the same edge.
  await parseTomlToCluster(DEMO_TOML + reports("mysql", "policy"));
});

test("an in-cluster edge into another port of that bundle is held as if no microvm bundle dialled it", async () => {
  const held = async (toml) => clusterGraph(await parseTomlToCluster(withAdmin(toml) + reports("admin", "policy", "art.http")), "local")
    .edges.map((e) => [e.from, e.carrier.match(/port "[a-z]+"/)[0], e.strength]);
  assert.deepEqual(await held(DEMO_TOML), [["orders", 'port "mysql"', "policy"], ["reports", 'port "admin"', "policy"]]);
  assert.deepEqual(await held(bridgedToml()), [["orders", 'port "mysql"', "none"], ["reports", 'port "admin"', "policy"]]);
});

test("cluster graph reports the same strength as the build: every edge into the port a microvm bundle dials is none", async () => {
  const graph = clusterGraph(await parseTomlToCluster(bridgedToml() + reports("mysql", "")), "local");
  assert.deepEqual(graph.edges.map((e) => [e.from, e.to, e.strength, e.carrier]), [
    ["orders", "dolt", "none", 'microvm → kubernetes, port "mysql", from the host to the target Service\'s node port, through LLO\'s broker'],
    ["reports", "dolt", "none", 'kubernetes → kubernetes, port "mysql"'],
  ]);
  for (const e of graph.edges) {
    assert.match(e.why, /^port "mysql" of "dolt" is dialled from the host through its node port, for "orders"'s connection "orders-db"\./);
  }
  const held = clusterGraph(await parseTomlToCluster(DEMO_TOML + reports("mysql", "")), "local");
  assert.deepEqual(held.edges.map((e) => [e.from, e.to, e.strength]), [["orders", "dolt", "policy"], ["reports", "dolt", "policy"]]);
});

/** The demo's manifests, with `fields` set in dolt.yaml's Service's spec. */
function doltService(fields) {
  return { ...MANIFESTS, "dolt.yaml": doltServiceIn(MANIFESTS["dolt.yaml"], (service) => { Object.assign(service.spec, fields); }) };
}

const publishing = [
  ["a NodePort Service", { type: "NodePort" }, /bundle "dolt" manifest dolt\.yaml: Service "dolt" has type "NodePort", "exposed on one port of every node" \(ServiceType, core\/v1\), so it publishes its ports outside the cluster's network, "mysql" among them\. A caller from outside may reach the pod as its node, which NetworkPolicy always admits \("the pod's local node": NetworkPolicySpec\.ingress, networking\/v1\)\. An edge into such a port of "dolt" would then not be held at "policy" \(ADR-0070 §3\)\. Remove `type` and any `nodePort`, so the Service is ClusterIP\. Or, if "mysql" is to be reached from outside the cluster, say so in cluster\.toml: by expose = "edge", or by the connection of the microvm bundle that dials it through a node port\. An edge into it is then "none"$/],
  ["a LoadBalancer Service", { type: "LoadBalancer" }, /Service "dolt" has type "LoadBalancer", which "builds on NodePort" \(ServiceSpec\.type, core\/v1\), so it publishes its ports outside the cluster's network, "mysql" among them\..*Remove `type` and any `nodePort`, so the Service is ClusterIP/s],
];
for (const [label, fields, re] of publishing) {
  test(`cluster k8s refuses ${label} when no microvm bundle dials the bundle, saying why`, async () => {
    await assert.rejects(emit(DEMO_TOML, doltService(fields)), re);
  });
}

test("cluster k8s refuses an ExternalName Service, and a Service type the API does not define", async () => {
  await assert.rejects(
    emit(DEMO_TOML, doltService({ type: "ExternalName", externalName: "db.example.com" })),
    /Service "dolt" has type "ExternalName", which "consists of only a reference to an external name" with "no exposing or proxying of any pods involved" \(ServiceType, core\/v1\), so a caller that dials it does not reach bundle "dolt"'s pods\. Give it a selector in place of the type, or take it out and give the containers that dial it the name it stands for$/,
  );
  // Refused before the selector is read: an ExternalName Service has none to read.
  await assert.rejects(
    emit(bridgedToml(), { ...bridgedManifests, "dolt.yaml": doltServiceIn(NODEPORT_DOLT, (service) => { service.spec.type = "ExternalName"; }) }),
    /Service "dolt" has type "ExternalName"/,
  );
  await assert.rejects(
    emit(DEMO_TOML, doltService({ type: "Nodeport" })),
    /Service "dolt" has type "Nodeport", which is not a type the API defines \(ClusterIP, NodePort, LoadBalancer, ExternalName: ServiceType, core\/v1\)/,
  );
});

test("a ClusterIP Service is accepted, its type stated or not, and so is an empty externalIPs list", async () => {
  for (const fields of [{}, { type: "ClusterIP" }, { type: "ClusterIP", clusterIP: "None" }, { externalIPs: [] }]) {
    const files = await emit(DEMO_TOML, doltService(fields));
    assert.ok(files.some((f) => f.path === "dolt/20-networkpolicy.yaml"), JSON.stringify(fields));
  }
});

test("the port a microvm bundle dials may be published in another way too: every edge into it is none already", async () => {
  const more = doltServiceIn(NODEPORT_DOLT, (service) => { service.spec.type = "LoadBalancer"; });
  const files = await emit(bridgedToml(), { ...bridgedManifests, "dolt.yaml": more });
  assert.ok(files.some((f) => f.path === "dolt/20-networkpolicy.yaml"));
});

// ── a port on the node (ADR-0070 §3, amendment of 2026-12-08) ────────────

/** dolt.yaml with `port` set on its container's port "mysql". */
function doltPort(port, base = MANIFESTS["dolt.yaml"]) {
  return editYaml(base, (docs) => {
    const { containers } = objectIn(docs, "Deployment", "dolt").spec.template.spec;
    Object.assign(named(named(containers, "dolt", "containers").ports, "mysql", "ports"), port);
  });
}

test("hostPorts reads every container's hostPort, in each workload kind it knows", () => {
  const objects = manifestObjects(
    [
      "apiVersion: batch/v1\nkind: CronJob\nmetadata:\n  name: c\nspec:\n  jobTemplate:\n    spec:\n      template:\n        spec:\n" +
        "          initContainers:\n            - name: init\n              ports:\n                - containerPort: 53\n                  hostPort: 53\n                  protocol: UDP\n" +
        "                - containerPort: 80\n                  hostPort: 8080\n" +
        "          containers:\n            - name: app\n              ports:\n                - containerPort: 80\n",
      // Not set, in each way the API reads as not set.
      "apiVersion: apps/v1\nkind: StatefulSet\nmetadata:\n  name: s\nspec:\n  template:\n    spec:\n" +
        "      containers:\n        - name: a\n          ports:\n            - containerPort: 1\n              hostPort: 0\n            - containerPort: 2\n              hostPort: null\n",
      // A kind it does not know is not read.
      "apiVersion: example.com/v1\nkind: Rollout\nmetadata:\n  name: r\nspec:\n  template:\n    spec:\n      containers:\n        - name: a\n          ports:\n            - containerPort: 1\n              hostPort: 1\n",
    ].join("---\n"),
    "fixture",
  );
  const pod = { labels: {}, ports: [] };
  assert.deepEqual(hostPorts(objects), [
    { workload: 'CronJob "c"', pod, container: "init", port: 53, protocol: "UDP", value: 53 },
    { workload: 'CronJob "c"', pod, container: "init", port: 80, protocol: "TCP", value: 8080 },
  ]);
});

test("cluster k8s refuses a container hostPort where it refuses a node port, and not of a port that a microvm bundle dials", async () => {
  await assert.rejects(
    emit(DEMO_TOML, { ...MANIFESTS, "dolt.yaml": doltPort({ hostPort: 3306 }) }),
    /bundle "dolt" manifest dolt\.yaml: Deployment "dolt" container "dolt" sets hostPort 3306, a port "to expose on the host" \(ContainerPort, core\/v1\), so it publishes its port 3306 outside the cluster's network\. A caller from outside may reach the pod as its node, which NetworkPolicy always admits \("the pod's local node": NetworkPolicySpec\.ingress, networking\/v1\)\. An edge into such a port of "dolt" would then not be held at "policy" \(ADR-0070 §3\)\. Remove hostPort\. Or, if port 3306 is to be reached from outside the cluster, say so in cluster\.toml: by expose = "edge", or by the connection of the microvm bundle that dials it through a node port\. An edge into it is then "none"$/,
  );
  const files = await emit(bridgedToml(), { ...bridgedManifests, "dolt.yaml": doltPort({ hostPort: 3306 }, NODEPORT_DOLT) });
  assert.ok(files.some((f) => f.path === "dolt/20-networkpolicy.yaml"));
});

test("a hostPort of 0 or null is not set", async () => {
  for (const hostPort of [0, null]) {
    const files = await emit(DEMO_TOML, { ...MANIFESTS, "dolt.yaml": doltPort({ hostPort }) });
    assert.ok(files.some((f) => f.path === "dolt/20-networkpolicy.yaml"), String(hostPort));
  }
});

// ── runtime plan sees placements too ─────────────────────────────────────

// Each image is pinned by the reference declared (ADR-0083 §2). DOLT_IMAGE
// writes its digest, so an [[images]] row records it at that digest;
// dolt-grpc-demo:dev names neither a registry nor a digest, so it is a local
// build, pinned in [[localBuilds]].
const pinRow = (ref, digest) => ({ ref, digest, rootfs: [{ platform: "linux/arm64", digest: `blake3-256:${"b".repeat(64)}`, image: digest }] });
const lock = {
  images: [pinRow(DOLT_IMAGE, parseImageRef(DOLT_IMAGE).digest)],
  localBuilds: [pinRow("dolt-grpc-demo:dev", `sha256:${"a".repeat(64)}`)],
};
/** cluster.toml text → plan, through parseTomlToCluster (the only path). */
function plan(toml, bundle) {
  return planFromToml(toml, lock, {
    bundle, workspace: "/workspace", controlSocket: `/tmp/${bundle}.sock`, env: "local", channelDir: "/tmp/ch",
    rootfsInCas: () => ({ present: true, casRoot: "/cas" }), guestPlatform: () => "linux/arm64", platformAdmits: ADMITS,
  });
}

test("runtime plan lowers a microvm → kubernetes edge: a connections entry and the same-path §6 grant", async () => {
  const p = await planFromToml(bridgedToml(), lock, {
    bundle: "orders", workspace: "/workspace", controlSocket: "/tmp/orders.sock", env: "local", channelDir: "/tmp/ch",
    rootfsInCas: () => ({ present: true, casRoot: "/cas" }), guestPlatform: () => "linux/arm64", platformAdmits: ADMITS,
    readManifest: (path) => bridgedManifests[path], nodePortReader,
  });
  assert.deepEqual(p.connections, [
    { name: "orders-db", appProtocol: "art.tcp", endpoint: { unix: "/tmp/ch/dolt.mysql.sock" }, target: { tcp: { host: "127.0.0.1", port: 30306 } } },
  ]);
  assert.equal(p.connections[0].endpoint.unix, p.confinement.unixSocket.allow.find((g) => g.guestPort === 3306).path);
});

test("runtime plan refuses a bundle placed kubernetes, pointing at cluster k8s", async () => {
  let t = asMicrovm(DEMO_TOML, "dolt");
  t = asMicrovm(t, "orders");
  await assert.rejects(plan(t, "orders"), /bundle "orders" is placed "kubernetes" for env "local"; lower it with `cloister cluster k8s`/);
});

test("runtime plan lowers explicit microvm placements as before", async () => {
  const p = await plan(microvmBoth("capability"), "orders");
  assert.deepEqual(p.confinement.unixSocket.allow, [
    { path: "/tmp/ch/orders.grpc.sock", mode: "bind", guestPort: 50051 },
    { path: "/tmp/ch/dolt.mysql.sock", guestPort: 3306 },
  ]);
});

// ── CLI writer ───────────────────────────────────────────────────────────

test("cluster k8s writes the files, re-runs into the same --out, and refuses stale files", async () => {
  const out = mkdtempSync(join(tmpdir(), "cloister-k8s-"));
  try {
    const first = await emitK8sDir({ root: DEMO, env: "local", out });
    assert.deepEqual(first.applies, [{ bundle: "dolt", namespace: "dolt" }, { bundle: "orders", namespace: "orders" }]);
    assert.equal(readFileSync(join(out, "dolt/10-dolt.yaml"), "utf8"), MANIFESTS["dolt.yaml"]);
    await emitK8sDir({ root: DEMO, env: "local", out });
    mkdirSync(join(out, "old"), { recursive: true });
    writeFileSync(join(out, "old/stale.yaml"), "kind: ConfigMap\n");
    await assert.rejects(emitK8sDir({ root: DEMO, env: "local", out }), /holds files this run would not write \(old\/stale.yaml\)/);
    assert.ok(existsSync(join(out, "old/stale.yaml")), "a stale file is refused, never deleted");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("cluster k8s with no kubernetes placement for the env says so", async () => {
  const out = mkdtempSync(join(tmpdir(), "cloister-k8s-"));
  try {
    await assert.rejects(emitK8sDir({ root: DEMO, env: "gcp", out }), /no bundle is placed "kubernetes" or "knative" for env "gcp"/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

// ── knative placement: checked, never lowered (issue #311) ───────────────
//
// A workqueue and the reconciler it calls, both Knative Services sharing one
// namespace. Strength belongs to the placement: knative is "none", so nothing
// is written for it, and an edge that demands more fails the build.

const KN_HEAD = stringifyToml({ metadata: parseToml(DEMO_TOML).metadata });
const knBundle = (name, { port = 80, appProtocol = "art.http", expose = "cluster", kind = "knative", extraPorts = "" } = {}) => `
[[bundles]]
name = "${name}"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/${name}:1"

[[bundles.ports]]
name = "http"
port = ${port}
appProtocol = "${appProtocol}"
expose = "${expose}"
${extraPorts}
[[bundles.placements]]
env = "local"
kind = "${kind}"
manifest = "${name}.yaml"
`;
const knConnection = (minStrength, appProtocol = "art.http") => `
[[connections]]
from = "workqueue"
name = "reconcile"
appProtocol = "${appProtocol}"
${minStrength === null ? "" : `minStrength = "${minStrength}"\n`}
[[connections.targets]]
env = "local"
bundle = "reconciler"
port = "http"
`;
// A connection to a Service cloister does not place (ADR-0069 §1, amendment of
// 2026-12-08), from workqueue unless another bundle is named.
const serviceConnection = (name, { service = "prometheus", namespace = "monitoring", port = 9090, from = "workqueue" } = {}) => `
[[connections]]
from = "${from}"
name = "${name}"
appProtocol = "art.http"

[[connections.targets]]
env = "local"

[connections.targets.kubernetesService]
name = "${service}"
namespace = "${namespace}"
port = ${port}
`;
const knToml = ({ minStrength = "none", reconciler = {}, workqueue = {}, appProtocol = "art.http" } = {}) =>
  KN_HEAD + knBundle("workqueue", workqueue) + knBundle("reconciler", { appProtocol, ...reconciler }) + knConnection(minStrength, appProtocol);
const ksvc = (name, { portName, containerPort = 8080, namespace = "platform", ports, env = [], visibility = "cluster-local" } = {}) => {
  const envRows = env.length ? `\n          env:\n${env.map(([k, v]) => `            - name: ${k}\n              ${v}`).join("\n")}` : "";
  const rows = ports ?? [`- containerPort: ${containerPort}${portName ? `\n              name: ${portName}` : ""}`];
  return `apiVersion: serving.knative.dev/v1
kind: Service
metadata:
  name: ${name}
${namespace ? `  namespace: ${namespace}\n` : ""}${visibility ? `  labels:\n    networking.knative.dev/visibility: ${visibility}\n` : ""}spec:
  template:
    spec:
      automountServiceAccountToken: false
      containers:
        - image: example.com/${name}:1
          name: app${envRows}
          securityContext: ${JSON.stringify(held())}
          ports:
            ${rows.join("\n            ")}
`;
};
const KN_MANIFESTS = { "workqueue.yaml": ksvc("workqueue"), "reconciler.yaml": ksvc("reconciler") };
async function lowerKn(toml = knToml(), manifests = KN_MANIFESTS) {
  const cluster = await parseTomlToCluster(toml);
  return lowerK8s({ cluster, env: "local", readManifest: (p) => manifests[p] });
}

test("strengthOf: knative is none, so its edges never report a strength nothing enforces", () => {
  assert.equal(strengthOf("knative"), "none");
  assert.equal(meetStrength(strengthOf("knative"), strengthOf("kubernetes")), "none");
});

test("knative ↔ knative at minStrength none (or unset): checked, its manifest and namespace written, and no policy on its callers", async () => {
  for (const minStrength of ["none", null]) {
    const { files, checked, applies } = await lowerKn(knToml({ minStrength }));
    // The same directory a kubernetes bundle gets, but for its quota. Nothing enforces
    // who may call a Knative Service, so its one policy is on what its pods call.
    assert.deepEqual(files.map((f) => f.path), [
      "workqueue/00-namespace.yaml", "workqueue/10-workqueue.yaml", "workqueue/20-networkpolicy.yaml",
      "reconciler/00-namespace.yaml", "reconciler/10-reconciler.yaml", "reconciler/20-networkpolicy.yaml",
    ]);
    for (const name of ["workqueue", "reconciler"]) {
      const policies = docs(files.find((f) => f.path === `${name}/20-networkpolicy.yaml`).content);
      assert.deepEqual(policies.map((p) => [p.metadata.name, p.spec.policyTypes]), [[`cloister-calls-${name}`, ["Egress"]]]);
    }
    assert.equal(files[1].content, KN_MANIFESTS["workqueue.yaml"], "the manifest is copied unchanged");
    // The namespace is the one the Service states, not the bundle's name.
    assert.match(files[0].content, /kind: Namespace\nmetadata:\n {2}name: platform\n/);
    assert.deepEqual(applies, [{ bundle: "workqueue", namespace: "platform" }, { bundle: "reconciler", namespace: "platform" }]);
    assert.deepEqual(checked, [
      { bundle: "workqueue", service: "workqueue", namespace: "platform", wire: "http1", port: 80,
        connectionsIn: [], connectionsOut: [{ name: "reconcile", to: "reconciler" }] },
      { bundle: "reconciler", service: "reconciler", namespace: "platform", wire: "http1", port: 80,
        connectionsIn: [{ name: "reconcile", from: "workqueue" }], connectionsOut: [] },
    ]);
  }
});

test("a knative edge that demands policy fails the BUILD by name", async () => {
  await assert.rejects(
    parseTomlToCluster(knToml({ minStrength: "policy" })),
    /connection "reconcile" \(from "workqueue"\) env "local": minStrength "policy" is not met — "workqueue" is placed "knative" and "reconciler" is placed "knative", so the edge's strength is "none"/,
  );
});

test("a Knative Service's hostPort is left to Knative, which refuses one itself", async () => {
  const { checked } = await lowerKn(knToml(), { ...KN_MANIFESTS, "reconciler.yaml": ksvc("reconciler", { ports: ["- containerPort: 8080\n              hostPort: 8080"] }) });
  assert.deepEqual(checked.map((c) => c.bundle), ["workqueue", "reconciler"]);
});

test("several knative bundles may share a namespace: the one-per-bundle rule is about where policy is written", async () => {
  const { checked } = await lowerKn();
  assert.deepEqual(checked.map((c) => c.namespace), ["platform", "platform"]);
  const bare = await lowerKn(knToml(), { ...KN_MANIFESTS, "reconciler.yaml": ksvc("reconciler", { namespace: "" }) });
  assert.equal(bare.checked[1].namespace, "");
});

const knativeRefusals = [
  ["a declared port that is not the port a peer dials",
    knToml({ reconciler: { port: 8080 } }), KN_MANIFESTS,
    /Knative Service "reconciler": port "http" is dialled on 8080 in cluster.toml, but a Knative Service is reached on port 80 inside the cluster \(its container port 8080 is not what a peer dials\)/],
  ["gRPC declared on a Service that serves http1",
    knToml({ appProtocol: "art.grpc" }), KN_MANIFESTS,
    /port "http" has appProtocol "art.grpc", which needs the container port named "h2c", but the Service serves http1 \(an unnamed container port is http1\)/],
  ["plain HTTP declared on a Service that serves h2c",
    knToml(), { ...KN_MANIFESTS, "reconciler.yaml": ksvc("reconciler", { portName: "h2c" }) },
    /port "http" has appProtocol "art.http", which needs the container port named "http1", but the Service serves h2c/],
  ["a protocol that is not HTTP",
    knToml({ appProtocol: "art.mysql" }), KN_MANIFESTS,
    /port "http" has appProtocol "art.mysql", which is not HTTP; a Knative Service serves HTTP only/],
  ["expose = edge on a Service labelled cluster-local",
    knToml({ workqueue: { expose: "edge" } }), KN_MANIFESTS,
    /Knative Service "workqueue": port "http" has expose = "edge", but the Service is labelled networking\.knative\.dev\/visibility: cluster-local, so it has no route from outside the cluster/],
  ["expose = cluster on a Service with a route from outside",
    knToml(), { ...KN_MANIFESTS, "reconciler.yaml": ksvc("reconciler", { visibility: "" }) },
    /Knative Service "reconciler": port "http" has expose = "cluster", but the Service is not labelled networking\.knative\.dev\/visibility: cluster-local\. Without it Knative gives the Service a route from outside the cluster/],
  ["two exposed ports",
    knToml({ workqueue: { extraPorts: `\n[[bundles.ports]]\nname = "admin"\nport = 9090\nappProtocol = "art.http"\nexpose = "cluster"\n` } }), KN_MANIFESTS,
    /bundle "workqueue" declares 2 exposed ports \(http, admin\); a Knative Service serves exactly one/],
  ["a Knative Service with two container ports",
    knToml(), { ...KN_MANIFESTS, "reconciler.yaml": ksvc("reconciler", { ports: ["- containerPort: 8080", "- containerPort: 9090"] }) },
    /Knative Service "reconciler" declares 2 container ports; a Knative Service serves exactly one/],
  ["a container port name Knative does not read",
    knToml(), { ...KN_MANIFESTS, "reconciler.yaml": ksvc("reconciler", { portName: "grpc" }) },
    /names its container port "grpc"; Knative reads only "http1" or "h2c" there/],
  ["a core Service under a knative placement",
    knToml(), { ...KN_MANIFESTS, "reconciler.yaml": `apiVersion: v1\nkind: Service\nmetadata:\n  name: reconciler\nspec:\n  selector:\n    app: reconciler\n` },
    /bundle "reconciler" is placed "knative" and must declare exactly one Knative Service \(serving\.knative\.dev; found 0\)\. It declares a core v1 Service: place it kind = "kubernetes"/],
  // Two Services where one carries the bundle's name is a shared file, and is
  // read (see the shared-manifest tests below). Two with the SAME name is not.
  ["two Knative Services with the bundle's name in one manifest",
    knToml(), { ...KN_MANIFESTS, "reconciler.yaml": `${ksvc("reconciler")}---\n${ksvc("reconciler", { namespace: "other" })}` },
    /must declare exactly one Knative Service \(serving\.knative\.dev; found 2\)\. With several in one manifest, the one named "reconciler" is used, and more than one is/],
];
for (const [label, toml, manifests, pattern] of knativeRefusals) {
  test(`cluster k8s refuses a knative bundle by name: ${label}`, async () => {
    await assert.rejects(lowerKn(toml, manifests), pattern);
  });
}

test("the right wire passes: gRPC on h2c, and a vendor label is not checked", async () => {
  await lowerKn(knToml({ appProtocol: "art.grpc" }), { ...KN_MANIFESTS, "reconciler.yaml": ksvc("reconciler", { portName: "h2c" }) });
  await lowerKn(knToml({ appProtocol: "x-example-rpc" }), { ...KN_MANIFESTS, "reconciler.yaml": ksvc("reconciler", { portName: "h2c" }) });
});

test("a Knative port is named by the version of HTTP that carries what it speaks", () => {
  const served = BLESSED_LABELS.map((label) => [label, knativeWires(label)]);
  assert.deepEqual(served.filter(([, wires]) => wires.length > 0), [
    ["art.mcp-jsonrpc", ["http1", "h2c"]],
    ["art.http", ["http1"]],
    ["art.http2", ["h2c"]],
    ["art.grpc", ["h2c"]],
  ]);
  assert.equal(knativeWires("x-example-rpc"), null);
});

// A placement may be described by something other than YAML (a plan), so a
// row without a manifest parses. The command that reads one says so by name.
test("a knative placement without a manifest parses, and `cluster k8s` names what it needs", async () => {
  const text = editToml(knToml(), (doc) => { delete bundleIn(doc, "reconciler").placements[0].manifest; });
  const cluster = await parseTomlToCluster(text);
  assert.equal(cluster.bundles.find((b) => b.name === "reconciler").placements[0].manifest ?? "", "");
  assert.throws(
    () => lowerK8s({ cluster, env: "local", readManifest: () => "" }),
    /bundle "reconciler" is placed "knative" for env "local" and names no manifest\. `cloister cluster k8s` works from a manifest: add `manifest = "reconciler\.yaml"`/,
  );
});

// kubernetes and knative share a cluster network, so an edge between them is
// lowered. What it is worth depends on its direction (ADR-0070 §2 amendment).
const CORE_RECONCILER = `apiVersion: v1\nkind: Service\nmetadata:\n  name: reconciler\nspec:\n  selector:\n    app: reconciler\n  ports:\n    - name: http\n      port: 80\n      appProtocol: art.http\n`;

/** What the graph says of the one edge that `toml` declares. */
const strengthOfOne = async (toml) => {
  const { edges } = clusterGraph(await parseTomlToCluster(toml), "local");
  assert.equal(edges.length, 1);
  return edges[0].strength;
};

test("knative → kubernetes: the target's policy admits the caller's Knative pods, and the edge is policy", async () => {
  const mixed = KN_HEAD + knBundle("workqueue") + knBundle("reconciler", { kind: "kubernetes" }) + knConnection("policy");
  const out = await lowerKn(mixed, { ...KN_MANIFESTS, "reconciler.yaml": CORE_RECONCILER });
  const policy = out.files.find((f) => f.path === "reconciler/20-networkpolicy.yaml").content;
  assert.match(policy, /namespaceSelector:\n\s+matchLabels:\n\s+kubernetes\.io\/metadata\.name: platform\n\s+podSelector:\n\s+matchLabels:\n\s+serving\.knative\.dev\/service: workqueue/);
  // What the two kinds give, with no bridged edge into the target.
  assert.equal(await strengthOfOne(mixed), "policy");
  // A Knative caller with no namespace cannot be named in a policy.
  await assert.rejects(
    lowerKn(mixed, { ...KN_MANIFESTS, "workqueue.yaml": ksvc("workqueue", { namespace: "" }), "reconciler.yaml": CORE_RECONCILER }),
    /Knative Service "workqueue" states no metadata\.namespace, so no NetworkPolicy can name where its pods run/,
  );
});

test("kubernetes → knative: lowered, and worth nothing, because nothing fences a Knative Service from in-cluster callers", async () => {
  const core = (name) => `apiVersion: v1\nkind: Service\nmetadata:\n  name: ${name}\nspec:\n  selector:\n    app: ${name}\n  ports:\n    - name: http\n      port: 80\n      appProtocol: art.http\n`;
  const mixed = KN_HEAD + knBundle("workqueue", { kind: "kubernetes" }) + knBundle("reconciler") + knConnection("none");
  assert.equal(await strengthOfOne(mixed), "none");
  const out = await lowerKn(mixed, { ...KN_MANIFESTS, "workqueue.yaml": core("workqueue") });
  assert.deepEqual(out.checked.map((k) => [k.bundle, k.connectionsIn.map((c) => c.from)]), [["reconciler", ["workqueue"]]]);
  // And a floor above none fails the build, as for any edge into a knative bundle.
  await assert.rejects(
    parseTomlToCluster(KN_HEAD + knBundle("workqueue", { kind: "kubernetes" }) + knBundle("reconciler") + knConnection("policy")),
    /minStrength "policy" is not met — "workqueue" is placed "kubernetes" and "reconciler" is placed "knative", so the edge's strength is "none"/,
  );
});

test("cluster k8s on a knative-only cluster writes each bundle's directory and says where to apply it", async () => {
  const root = mkdtempSync(join(tmpdir(), "cloister-kn-"));
  try {
    writeFileSync(join(root, "cluster.toml"), knToml());
    for (const [name, text] of Object.entries(KN_MANIFESTS)) writeFileSync(join(root, name), text);
    const out = join(root, "out");
    const lines = [];
    const code = await clusterMain(["k8s", "--dir", root, "--env", "local", "--out", out], { log: (l) => lines.push(l), errLog: (l) => lines.push(l) });
    assert.equal(code, 0, lines.join("\n"));
    assert.deepEqual(readdirSync(out, { recursive: true }).map(String).filter((p) => p.endsWith(".yaml")).sort(), [
      "reconciler/00-namespace.yaml", "reconciler/10-reconciler.yaml", "reconciler/20-networkpolicy.yaml",
      "workqueue/00-namespace.yaml", "workqueue/10-workqueue.yaml", "workqueue/20-networkpolicy.yaml",
    ]);
    assert.deepEqual(lines.map((l) => l.replace(out, "<out>")), [
      "cloister cluster k8s: wrote <out>/workqueue/00-namespace.yaml",
      "cloister cluster k8s: wrote <out>/workqueue/10-workqueue.yaml",
      "cloister cluster k8s: wrote <out>/workqueue/20-networkpolicy.yaml",
      "cloister cluster k8s: wrote <out>/reconciler/00-namespace.yaml",
      "cloister cluster k8s: wrote <out>/reconciler/10-reconciler.yaml",
      "cloister cluster k8s: wrote <out>/reconciler/20-networkpolicy.yaml",
      "cloister cluster k8s: wrote <out>/apply.sh",
      "cloister cluster k8s: wrote <out>/leftovers.sh",
      "cloister cluster k8s: wrote <out>/kind.conf",
      "  kubectl apply -n platform -f <out>/workqueue",
      "  kubectl apply -n platform -f <out>/reconciler",
      "  all of them, in that order: sh <out>/apply.sh [arguments for each kubectl apply]",
      "  the bundles left on the cluster that have no directory here: sh <out>/leftovers.sh [arguments for kubectl get]",
      "  on a new kind cluster (kind 0.32 or newer, with its own node image, enforces the NetworkPolicies):",
      "    kind create cluster --name cloister --config <out>/kind.conf",
      '    (install Knative Serving now: "workqueue", "reconciler" are Knative Services)',
      "    sh <out>/apply.sh --context kind-cloister",
      'cloister cluster k8s: checked "workqueue" (knative, strength "none"): reached at workqueue.platform.svc:80 (http1); its manifest is copied, and no policy says who may call it',
      'cloister cluster k8s: checked "reconciler" (knative, strength "none"): reached at reconciler.platform.svc:80 (http1); its manifest is copied, and no policy says who may call it',
      '  connection "reconcile" from "workqueue": checked, not enforced',
      'cloister cluster k8s: unknown: connection "reconcile" from "workqueue" to "reconciler": no env, args or command value names it',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── addresses a manifest's containers are told to dial (issue #311) ──────
//
// The strings an operator wrote into env, args and command are the manifest's
// own claim about the graph. They are held to the declared connections. The
// check reads addresses, not URLs: a DSN and a bare host:port count the same.

const withEnv = (...env) => ({ ...KN_MANIFESTS, "workqueue.yaml": ksvc("workqueue", { env }) });
const lit = (v) => `value: ${JSON.stringify(v)}`;
const NAMED = ["RECONCILER_URL", lit("http://reconciler.platform.svc")];
const METRICS = ["METRICS", lit("http://prometheus.monitoring.svc:9090")];
const UNREAD = ["TOKEN", "valueFrom:\n                secretKeyRef:\n                  name: vault\n                  key: token"];

test("addressesIn finds a host in a URL, a bare host:port and a DSN, and never a password", () => {
  const hosts = (v) => addressesIn(v).filter((a) => a.hostPosition).map((a) => `${a.host}${a.port === null ? "" : `:${a.port}`}`);
  assert.deepEqual(hosts("http://reconciler.platform.svc"), ["reconciler.platform.svc:80"]);
  assert.deepEqual(hosts("https://reconciler.platform.svc.cluster.local/v1/run"), ["reconciler.platform.svc.cluster.local:443"]);
  assert.deepEqual(hosts("grpc://orders.shop.svc:50051"), ["orders.shop.svc:50051"]);
  assert.deepEqual(hosts("dns:///orders.shop.svc:50051"), ["orders.shop.svc:50051"]);
  assert.deepEqual(hosts("dolt.dolt.svc.cluster.local:3306"), ["dolt.dolt.svc.cluster.local:3306"]);
  assert.deepEqual(hosts("root:hunter2@tcp(dolt.dolt.svc:3306)/shop?parseTime=true"), ["dolt.dolt.svc:3306"]);
  assert.deepEqual(hosts("postgres://app:1234@db.data.svc:5432/app"), ["db.data.svc:5432"], "a number before @ is a password, not a port");
  assert.deepEqual(hosts("redis://cache"), ["cache"]);
  assert.deepEqual(hosts("amqp://a:1@one.mq.svc:5672,amqp://b:2@two.mq.svc:5672"), ["one.mq.svc:5672", "two.mq.svc:5672"]);
  assert.deepEqual(addressesIn("orders.shop.svc,me@db.data.svc").map((a) => a.host), ["orders.shop.svc", "db.data.svc"], "a user is what stands right before its @");
  assert.deepEqual(hosts("orders:8080 me@db/shop"), ["orders:8080", "db"], "a user has no white space, and what follows an @ is a host");
  assert.deepEqual(hosts("run:1234567890"), [], "no port has more than five digits");
  assert.deepEqual(hosts("HTTP://Reconciler.Platform.SVC"), ["reconciler.platform.svc:80"], "DNS names compare without case");
  // A port given through an expansion the text does not show is not the
  // scheme's: which one it is is not known.
  for (const port of ["$(PORT)", "$PORT", "${PORT}"]) {
    assert.deepEqual(hosts(`http://reconciler.platform.svc:${port}/run`), ["reconciler.platform.svc"], port);
  }
  // With no scheme, a cluster name is read by its form, and its port is not known either.
  const named = addressesIn("reconciler.platform.svc:$(PORT)").filter((a) => clusterService(a.host));
  assert.deepEqual(named.map((a) => [a.host, a.port]), [["reconciler.platform.svc", null]]);
  // Not in host position: a plain word is not an address, and neither is a
  // segment of a path list, which has the shape of a host and an expanded port.
  assert.deepEqual(hosts("orders"), []);
  assert.deepEqual(hosts("--log-level=debug"), []);
  assert.deepEqual(hosts("/usr/local/bin:$PATH"), []);
  assert.deepEqual(hosts("/opt/lib:$(LD_LIBRARY_PATH)"), []);
  assert.deepEqual(clusterService("dolt.dolt.svc.cluster.local"), { service: "dolt", namespace: "dolt" });
  assert.deepEqual(clusterService("dolt.dolt.svc"), { service: "dolt", namespace: "dolt" });
  for (const host of ["dolt.dolt", "dolt.svc", "svc", "example.com", ".dolt.svc", "dolt..svc", "a..dolt.svc"]) assert.equal(clusterService(host), null, host);
});

// A name that ends with a dot is whole: a lookup adds nothing to it. Its port
// stands after the dot, and the one that the scheme implies was read there.
test("a name that ends with the root's dot is read without it, with the port that follows, and only the full one is a Service's", () => {
  const NAME = "orders.shop.svc.cluster.local";
  const read = (v) => addressesIn(v).filter((a) => a.hostPosition).map(({ host, port, portStated }) => [host, port, portStated]);
  for (const [text, port, stated] of [
    [`http://${NAME}.:8080/v1`, 8080, true],
    [`${NAME}.:8080`, 8080, true],
    [`app@tcp(${NAME}.:3306)/shop`, 3306, true],
    [`http://${NAME}./v1`, 80, false],
    [`see https://${NAME}.`, 443, false],
    [`http://${NAME}.:$(PORT)/v1`, null, false],
    [`http://me.@${NAME}/v1`, 80, false],
  ]) assert.deepEqual(read(text), [[NAME, port, stated]], text);
  assert.deepEqual(clusterService(`${NAME}.`), { service: "orders", namespace: "shop" });
  for (const host of ["orders.shop.svc.", "orders.shop.", `${NAME}..`]) assert.equal(clusterService(host), null, host);
});

test("each address says where in the text it stands, as the text has it, with the port that the text states", () => {
  for (const [text, ...pieces] of [
    ["--to=http://Orders.Shop.svc.cluster.local.:8080/v1", ["Orders.Shop.svc.cluster.local.", ":8080"]],
    ["app@tcp(orders.shop.svc:3306)/shop", ["orders.shop.svc", ":3306"]],
    ["http://orders.shop.svc/v1,http://orders.shop.svc:$(PORT)", ["orders.shop.svc", ""], ["orders.shop.svc", ""]],
    ["orders.shop.svc:8080db.data.svc:3306", ["orders.shop.svc", ":8080"], ["db.data.svc", ":3306"]],
  ]) assert.deepEqual(addressesIn(text).filter(({ host }) => clusterService(host)).map(({ written, at, end }) => [written, text.slice(at, end)]), pieces.map(([name, port]) => [name, `${name}${port}`]), text);
});

test("a port is no part of the name that follows it", () => {
  assert.deepEqual(addressesIn("orders.shop.svc:8080db.data.svc:3306").map(({ host, port }) => [host, port]), [["orders.shop.svc", 8080], ["db.data.svc", 3306]]);
});

// Each name once had the whole text before it searched for its scheme, and the
// whole text after it for its user: a value of 100 KB took twenty seconds.
test("a long text is read once, whatever it is made of", () => {
  for (const piece of ["a", "a.", "a-", "a:", "a@", "a+", "a/", "a://", "a:80,", "a:80:", "u:p@a.b.svc ", "http://a.b.svc:80/c ", "a b "]) {
    const begun = performance.now();
    addressesIn(piece.repeat(Math.ceil(1_000_000 / piece.length)));
    assert.ok(performance.now() - begun < 5_000, piece);
  }
});

test("an address stands for a connection's URL, its host and port, or its host, by what the text has of it", () => {
  for (const [text, appProtocol, form] of [
    ["http://orders.shop.svc:8080/v1", "art.http", "URL"],
    ["HTTPS://orders.shop.svc/v1", "art.grpc", "URL"],
    // By another scheme, with a user, or for a protocol that has no URL, it is no URL of the connection's.
    ["ws://orders.shop.svc:8080/live", "art.http", "ADDR"],
    ["ws://orders.shop.svc/live", "art.http", "HOST"],
    ["http://me@orders.shop.svc:8080", "art.http", "ADDR"],
    ["http://orders.shop.svc:3306", "art.mysql", "ADDR"],
    ["orders.shop.svc:8080", "art.http", "ADDR"],
    ["orders.shop.svc.cluster.local.:8080", "art.http", "ADDR"],
    ["orders.shop.svc", "art.http", "HOST"],
    // The expansion is not a port that the text states.
    ["orders.shop.svc:$(PORT)", "art.http", "HOST"],
  ]) assert.equal(tokenForm(addressesIn(text).find(({ host }) => host.startsWith("orders.")), appProtocol), form, text);
});

// Every name the specification of the cluster's DNS defines under `svc` has
// the Service and its namespace as the two labels before it (Kubernetes
// DNS-Based Service Discovery 1.1.0, §2.3 to §2.5). A name with more labels
// was once read as no Service at all, so a manifest that dialled one pod of a
// StatefulSet named nothing, and was neither checked nor noted.
test("a name under a Service is that Service: a pod of it, and a port's SRV record", () => {
  for (const [host, expected] of [
    ["dolt-0.dolt.data.svc.cluster.local", { service: "dolt", namespace: "data" }],
    ["dolt-0.dolt.data.svc", { service: "dolt", namespace: "data" }],
    ["a.b.c.svc", { service: "b", namespace: "c" }],
  ]) assert.deepEqual(clusterService(host), expected, host);
  // The host pattern does not take an underscore, so an SRV name is read from
  // its first plain label on. The two labels before `svc` are the same.
  const srv = addressesIn("dns:///_grpc._tcp.orders.shop.svc.cluster.local").map((a) => clusterService(a.host)).filter(Boolean);
  assert.deepEqual(srv, [{ service: "orders", namespace: "shop" }]);
});

test("a pod's own name is held to the declared connections like the Service's", async () => {
  const good = await lowerKn(knToml(), withEnv(["PEER", lit("http://reconciler-0.reconciler.platform.svc.cluster.local")]));
  assert.deepEqual(good.references.map((r) => [r.address, r.to, r.connections]), [["reconciler-0.reconciler.platform.svc.cluster.local:80", "reconciler", ["reconcile"]]]);
  assert.deepEqual(good.unreferenced, []);
  await assert.rejects(
    lowerKn(knToml(), withEnv(["PEER", lit("reconciler-0.reconciler.platform.svc:9000")])),
    /env PEER names reconciler-0\.reconciler\.platform\.svc:9000 \(bundle "reconciler"\), but the declared connection "reconcile" reaches port 80/,
  );
  await assert.rejects(
    lowerKn(threeToml(), three(["PEER", lit("http://datastore-0.datastore.platform.svc")])),
    /names datastore-0\.datastore\.platform\.svc:80 \(bundle "datastore"\), but cluster.toml declares no connection from "workqueue" to "datastore"/,
  );
});

/** Each container of what `objects` run, with what kubelet starts it with. */
const started = (objects) => startedPods(objects).flatMap(({ containers }) => containers);

test("startedPods reads literal env, args and command from every workload kind, and nothing from valueFrom", () => {
  const pod = { initContainers: [{ name: "init", command: ["sh", "-c", "wait init.x.svc:1"] }], containers: [{ name: "app", args: ["--to", "a.x.svc:2"], env: [{ name: "LIT", value: "b.x.svc:3" }, { name: "SECRET", valueFrom: { secretKeyRef: { name: "s", key: "k" } } }, { name: "NUM", value: 5 }] }] };
  const nest = (path) => path.reduceRight((inner, key) => ({ [key]: inner }), pod);
  for (const w of WORKLOADS) {
    const obj = { apiVersion: w.group ? `${w.group}/v1` : "v1", kind: w.kind, ...nest(w.path) };
    const containers = started([obj]);
    assert.deepEqual(
      containers.flatMap((c) => textsOf(c).map((x) => `${c.name} ${x.where} ${x.value}`)),
      ["init command sh", "init command -c", "init command wait init.x.svc:1", "app env LIT b.x.svc:3", "app args --to", "app args a.x.svc:2"],
      `${w.group}/${w.kind}`,
    );
    assert.deepEqual(containers.flatMap((c) => c.unread), [{ container: "app", where: "env SECRET", kind: "Secret", name: "s", variable: "SECRET", key: "k" }], `${w.group}/${w.kind}`);
  }
  // An object of the same kind in another API group is not a workload.
  assert.deepEqual(started([{ apiVersion: "example.com/v1", kind: "Deployment", spec: { template: { spec: pod } } }]), []);
});

// The environment is resolved in layers, and only the value that wins is one
// the container can dial.
const REF = (name) => "$" + `(${name})`;
const deployment = (container, extra = []) => [
  { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "app" }, spec: { template: { spec: { containers: [{ name: "app", ...container }] } } } },
  ...extra,
];
const configMap = (name, data) => ({ apiVersion: "v1", kind: "ConfigMap", metadata: { name }, data });
const secret = (name, fields) => ({ apiVersion: "v1", kind: "Secret", metadata: { name }, ...fields });
const b64 = (text) => Buffer.from(text).toString("base64");
const resolved = (objects) => ({
  strings: started(objects).flatMap((c) => textsOf(c).map((x) => `${x.where} = ${x.value}`)),
  unread: started(objects).flatMap((c) => c.unread.map((u) => `${u.where} <- ${u.kind} ${u.name}`)),
});

test("env resolution: envFrom, then env, a later entry overriding an earlier one", () => {
  const out = resolved(deployment(
    {
      envFrom: [{ configMapRef: { name: "base" } }, { prefix: "DB_", secretRef: { name: "creds" } }, { configMapRef: { name: "override" } }],
      env: [{ name: "B", value: "from-env" }, { name: "D", value: "first" }, { name: "D", value: "second" }],
    },
    [configMap("base", { A: "base-a", B: "base-b", C: "base-c" }), configMap("override", { C: "override-c" }), secret("creds", { stringData: { HOST: "db.data.svc:5432" } })],
  ));
  assert.deepEqual(out.strings.sort(), [
    'env A (ConfigMap "base") = base-a',
    "env B = from-env",
    'env C (ConfigMap "override") = override-c',
    "env D = second",
    'env DB_HOST (Secret "creds") = db.data.svc:5432',
  ]);
  assert.deepEqual(out.unread, []);
});

test("env resolution: valueFrom reads one key of a ConfigMap or Secret in the manifest", () => {
  const out = resolved(deployment(
    {
      env: [
        { name: "FROM_CM", valueFrom: { configMapKeyRef: { name: "urls", key: "reconciler" } } },
        { name: "FROM_SECRET", valueFrom: { secretKeyRef: { name: "creds", key: "dsn" } } },
        { name: "PLAIN_WINS", valueFrom: { secretKeyRef: { name: "both", key: "k" } } },
        { name: "MISSING_KEY", valueFrom: { configMapKeyRef: { name: "urls", key: "absent" } } },
        { name: "POD_IP", valueFrom: { fieldRef: { fieldPath: "status.podIP" } } },
      ],
    },
    [
      configMap("urls", { reconciler: "http://reconciler.platform.svc" }),
      secret("creds", { data: { dsn: b64("app:pw@tcp(dolt.dolt.svc:3306)/shop") } }),
      secret("both", { data: { k: b64("encoded") }, stringData: { k: "plain" } }),
    ],
  ));
  assert.deepEqual(out.strings, [
    'env FROM_CM (ConfigMap "urls" key "reconciler") = http://reconciler.platform.svc',
    'env FROM_SECRET (Secret "creds" key "dsn") = app:pw@tcp(dolt.dolt.svc:3306)/shop',
    'env PLAIN_WINS (Secret "both" key "k") = plain',
  ]);
  assert.deepEqual(out.unread, [], "a key that is absent, and a field reference, hold no address and are not unread sources");
});

test("env resolution: a reference outside the manifest is unread, and still overrides", () => {
  const out = resolved(deployment(
    {
      envFrom: [{ configMapRef: { name: "base" } }, { secretRef: { name: "elsewhere" } }],
      env: [{ name: "URL", valueFrom: { secretKeyRef: { name: "vault", key: "url" } } }],
    },
    [configMap("base", { URL: "http://stale.platform.svc", KEEP: "kept" })],
  ));
  // URL's real value is in a Secret this cannot see. The ConfigMap's URL is
  // NOT what the container gets, so it must not be reported as in effect.
  assert.deepEqual(out.strings, ['env KEEP (ConfigMap "base") = kept']);
  assert.deepEqual(out.unread, ["envFrom <- Secret elsewhere", "env URL <- Secret vault"]);
});

test("env resolution: a variable reference expands from what is defined before it, and into args and command", () => {
  const out = resolved(deployment(
    {
      envFrom: [{ configMapRef: { name: "base" } }],
      env: [
        { name: "EARLY", value: `http://${REF("HOST")}:${REF("LATER")}` },
        { name: "LATER", value: "8080" },
        { name: "URL", value: `http://${REF("HOST")}:${REF("LATER")}/run` },
        { name: "ESCAPED", value: `$${REF("HOST")}` },
        { name: "UNKNOWN", value: `http://${REF("NOPE")}` },
      ],
      command: ["serve", `--peer=${REF("URL")}`],
      args: [`--db=${REF("HOST")}:3306`],
    },
    [configMap("base", { HOST: "reconciler.platform.svc" })],
  ));
  assert.deepEqual(out.strings, [
    'env HOST (ConfigMap "base") = reconciler.platform.svc',
    `env EARLY = http://reconciler.platform.svc:${REF("LATER")}`,
    "env LATER = 8080",
    "env URL = http://reconciler.platform.svc:8080/run",
    `env ESCAPED = ${REF("HOST")}`,
    `env UNKNOWN = http://${REF("NOPE")}`,
    "command = serve",
    "command = --peer=http://reconciler.platform.svc:8080/run",
    "args = --db=reconciler.platform.svc:3306",
  ]);
});

test("an address that arrives through a ConfigMap, a Secret or an expansion is held to the declarations like a literal", async () => {
  const viaConfigMap = `${ksvc("workqueue", { env: [["RECONCILER_URL", "valueFrom:\n                configMapKeyRef:\n                  name: urls\n                  key: reconciler"]] })}---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: urls\n  namespace: platform\ndata:\n  reconciler: http://reconciler.platform.svc\n`;
  const good = await lowerKn(knToml(), { ...KN_MANIFESTS, "workqueue.yaml": viaConfigMap });
  assert.deepEqual(good.references, [
    { bundle: "workqueue", container: "app", where: 'env RECONCILER_URL (ConfigMap "urls" key "reconciler")', address: "reconciler.platform.svc:80", to: "reconciler", connections: ["reconcile"] },
  ]);
  assert.deepEqual(good.unreferenced, []);

  // The same reference, with the Secret holding the wrong port: refused, and the value is not printed.
  const viaSecret = `${ksvc("workqueue", { env: [["DSN", "valueFrom:\n                secretKeyRef:\n                  name: creds\n                  key: dsn"]] })}---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: creds\n  namespace: platform\ndata:\n  dsn: ${b64("app:s3cret-value@tcp(reconciler.platform.svc:3306)/db")}\n`;
  await assert.rejects(lowerKn(knToml(), { ...KN_MANIFESTS, "workqueue.yaml": viaSecret }), (err) => {
    assert.match(err.message, /container "app" env DSN \(Secret "creds" key "dsn"\) names reconciler\.platform\.svc:3306 \(bundle "reconciler"\), but the declared connection "reconcile" reaches port 80/);
    assert.ok(!err.message.includes("s3cret-value"));
    return true;
  });

  // A literal that an env entry overrides is not what the container dials.
  const overridden = ksvc("workqueue", { env: [["URL", lit("http://datastore.platform.svc")], ["URL", lit("http://reconciler.platform.svc")]] });
  const three = await lowerKn(threeToml(), { ...KN_MANIFESTS, "workqueue.yaml": overridden, "datastore.yaml": ksvc("datastore") });
  assert.deepEqual(three.references.map((r) => r.to), ["reconciler"]);
});

test("a reference to a Secret outside the manifest is reported as unread, not as a missing address", async () => {
  const { unread, unreferenced } = await lowerKn(knToml(), withEnv(["RECONCILER_URL", "valueFrom:\n                secretKeyRef:\n                  name: urls\n                  key: reconciler"]));
  assert.deepEqual(unread, [{ bundle: "workqueue", container: "app", where: "env RECONCILER_URL", kind: "Secret", name: "urls", variable: "RECONCILER_URL", key: "reconciler", namespace: "platform" }]);
  assert.deepEqual(unreferenced, [{ name: "reconcile", from: "workqueue", to: "reconciler" }]);
});

// ── a reference resolves where the cluster looks for it ───────────────────
//
// A pod's ConfigMap or Secret reference is resolved by the cluster to the
// object of that name in the pod's own namespace, whichever file applied it.
// The check once looked only in the pod's own manifest, so a ConfigMap that
// another bundle's manifest applies into the same namespace went unread, and
// the address in it was never held to anything.

const FROM_URLS = ["RECONCILER_URL", "valueFrom:\n                configMapKeyRef:\n                  name: urls\n                  key: reconciler"];
const urlsMap = (value, namespace = "platform") => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: urls\n${namespace ? `  namespace: ${namespace}\n` : ""}data:\n  reconciler: ${value}\n`;
const withDoc = (text, doc) => `${text}---\n${doc}`;

test("a ConfigMap another manifest applies into the pod's namespace is read", async () => {
  const manifests = { "workqueue.yaml": ksvc("workqueue", { env: [FROM_URLS] }), "reconciler.yaml": withDoc(ksvc("reconciler"), urlsMap("http://reconciler.platform.svc")) };
  const good = await lowerKn(knToml(), manifests);
  assert.deepEqual(good.unread, []);
  assert.deepEqual(good.references.map((r) => [r.bundle, r.where, r.to, r.connections]), [
    ["workqueue", 'env RECONCILER_URL (ConfigMap "urls" key "reconciler")', "reconciler", ["reconcile"]],
  ]);
  assert.deepEqual(good.unreferenced, []);
  // And what it holds is held to the declarations, as if it were written in the pod.
  await assert.rejects(
    lowerKn(knToml(), { ...manifests, "reconciler.yaml": withDoc(ksvc("reconciler"), urlsMap("http://reconciler.platform.svc:8080")) }),
    /bundle "workqueue" manifest workqueue\.yaml: container "app" env RECONCILER_URL \(ConfigMap "urls" key "reconciler"\) names reconciler\.platform\.svc:8080 \(bundle "reconciler"\), but the declared connection "reconcile" reaches port 80/,
  );
});

test("a ConfigMap of that name in another namespace is not the pod's, and is not read", async () => {
  // reconciler's Service states no namespace, so its directory is applied in
  // none, and the ConfigMap is created in the one it states.
  const { unread, references } = await lowerKn(knToml(), {
    "workqueue.yaml": ksvc("workqueue", { env: [FROM_URLS] }),
    "reconciler.yaml": withDoc(ksvc("reconciler", { namespace: "" }), urlsMap("http://reconciler.platform.svc", "elsewhere")),
  });
  assert.deepEqual(unread, [{ bundle: "workqueue", container: "app", where: "env RECONCILER_URL", kind: "ConfigMap", name: "urls", variable: "RECONCILER_URL", key: "reconciler", namespace: "platform" }]);
  assert.deepEqual(references, []);
});

test("with no namespace stated, a reference resolves in its own manifest and in no other", async () => {
  // kubectl applies such a manifest in its current namespace, which nothing
  // here knows. Two objects applied together are in the same one. Whether two
  // files are applied in the same one is not known, so nothing is assumed.
  const bare = (name, options) => ksvc(name, { namespace: "", ...options });
  const own = await lowerKn(knToml(), {
    "workqueue.yaml": withDoc(bare("workqueue", { env: [FROM_URLS] }), urlsMap("http://example.com", "")),
    "reconciler.yaml": bare("reconciler"),
  });
  assert.deepEqual(own.unread, []);
  const other = await lowerKn(knToml(), {
    "workqueue.yaml": bare("workqueue", { env: [FROM_URLS] }),
    "reconciler.yaml": withDoc(bare("reconciler"), urlsMap("http://example.com", "")),
  });
  assert.deepEqual(other.unread, [{ bundle: "workqueue", container: "app", where: "env RECONCILER_URL", kind: "ConfigMap", name: "urls", variable: "RECONCILER_URL", key: "reconciler" }]);
  // A stated namespace is not the unknown one either.
  const stated = await lowerKn(knToml(), {
    "workqueue.yaml": withDoc(bare("workqueue", { env: [FROM_URLS] }), urlsMap("http://example.com", "platform")),
    "reconciler.yaml": bare("reconciler"),
  });
  assert.deepEqual(stated.unread.map((u) => [u.kind, u.name, u.namespace]), [["ConfigMap", "urls", undefined]]);
});

test("a knative bundle runs its Knative Service alone: any other workload in its manifest is refused, and an object that runs no pod is not", async () => {
  const beside = (doc) => lowerKn(knToml(), { ...KN_MANIFESTS, "workqueue.yaml": withDoc(ksvc("workqueue"), doc) });
  const others = WORKLOADS.filter((w) => !(w.group === "serving.knative.dev" && w.kind === "Service"));
  // Knative's own kinds that run pods, as `kubectl explain` gives where each holds its containers (v1.24.0).
  assert.deepEqual(others.filter((w) => w.group === "serving.knative.dev").map((w) => [w.kind, w.path.join(".")]), [["Configuration", "spec.template.spec"], ["Revision", "spec"]]);
  for (const { group, kind, path } of others) {
    const pod = path.reduceRight((inner, key) => ({ [key]: inner }), { containers: [{ name: "app", image: "example.com/app:1" }] });
    await assert.rejects(beside(JSON.stringify({ apiVersion: group ? `${group}/v1` : "v1", kind, metadata: { name: "beside" }, ...pod })), new Error(
      `bundle "workqueue" manifest workqueue.yaml: ${kind} "beside" runs pods, and those of a bundle placed "knative" are its Knative Service's alone: no policy would hold what others call, and ` +
        'no bundle would admit them (ADR-0070 §4). Make it a bundle of its own, placed "kubernetes", in a manifest that the placement of "workqueue" does not name, and declare what it calls',
    ), kind);
  }
  await beside(urlsMap("http://reconciler.platform.svc"));
});

test("a ConfigMap two manifests define differently is not read, and both are named", async () => {
  const two = (first, second) => ({
    "workqueue.yaml": withDoc(ksvc("workqueue", { env: [FROM_URLS] }), urlsMap(first)),
    "reconciler.yaml": withDoc(ksvc("reconciler"), urlsMap(second)),
  });
  // Which one the pod starts with depends on the order they are applied in.
  const differ = await lowerKn(knToml(), two("http://reconciler.platform.svc", "http://reconciler.platform.svc:8080"));
  assert.deepEqual(differ.unread, [{
    bundle: "workqueue", container: "app", where: "env RECONCILER_URL", kind: "ConfigMap", name: "urls",
    variable: "RECONCILER_URL", key: "reconciler", namespace: "platform", definedIn: ["workqueue.yaml", "reconciler.yaml"],
  }]);
  assert.deepEqual(differ.references, []);
  assert.deepEqual(addressNotes(differ).map((n) => [n.kind, n.text]).filter(([, text]) => text.includes("urls")), [
    ["unknown", '"workqueue" container "app" env RECONCILER_URL comes from key "reconciler" of ConfigMap "urls", which is defined more than once with different values (workqueue.yaml, reconciler.yaml); not read'],
  ]);
  // The same entries twice is one answer: one export, shared by two bundles.
  const same = await lowerKn(knToml(), two("http://reconciler.platform.svc", "http://reconciler.platform.svc"));
  assert.deepEqual(same.unread, []);
  assert.deepEqual(same.references.map((r) => r.to), ["reconciler"]);
});

test("an address that names a declared connection's target is evidence, in any spelling", async () => {
  for (const value of [
    "http://reconciler.platform.svc",
    "http://reconciler.platform.svc.cluster.local:80/run",
    "http://reconciler.platform.svc.cluster.local.:80/run",
    "reconciler.platform.svc:80",
    "http://reconciler.platform",
    "http://reconciler",
    "reconciler:80",
    "user:pw@tcp(reconciler.platform.svc:80)/x",
  ]) {
    const { references, unreferenced } = await lowerKn(knToml(), withEnv(["RECONCILER_URL", lit(value)]));
    assert.equal(references.length, 1, value);
    assert.deepEqual({ ...references[0], address: undefined }, { bundle: "workqueue", container: "app", where: "env RECONCILER_URL", address: undefined, to: "reconciler", connections: ["reconcile"] }, value);
    assert.deepEqual(unreferenced, [], value);
  }
});

const DATASTORE = knBundle("datastore");
const threeToml = () => KN_HEAD + knBundle("workqueue") + knBundle("reconciler") + DATASTORE + knConnection("none");
const three = (...env) => ({ ...withEnv(...env), "datastore.yaml": ksvc("datastore") });

const addressRefusals = [
  ["an address naming a bundle with no declared connection (the wrong service)",
    threeToml(), three(["RECONCILER_URL", lit("http://datastore.platform.svc")]),
    /bundle "workqueue" manifest workqueue.yaml: container "app" env RECONCILER_URL names datastore\.platform\.svc:80 \(bundle "datastore"\), but cluster.toml declares no connection from "workqueue" to "datastore" for env "local"/],
  ["the wrong service by its short name",
    threeToml(), three(["RECONCILER_URL", lit("http://datastore")]),
    /env RECONCILER_URL names datastore:80 \(bundle "datastore"\), but cluster.toml declares no connection/],
  ["the right service on the wrong port",
    knToml(), withEnv(["RECONCILER_URL", lit("http://reconciler.platform.svc:8080")]),
    /env RECONCILER_URL names reconciler\.platform\.svc:8080 \(bundle "reconciler"\), but the declared connection "reconcile" reaches port 80/],
  ["the right service by its whole name, with the root's dot, on the wrong port",
    knToml(), withEnv(["RECONCILER_URL", lit("http://reconciler.platform.svc.cluster.local.:8080")]),
    /env RECONCILER_URL names reconciler\.platform\.svc\.cluster\.local:8080 \(bundle "reconciler"\), but the declared connection "reconcile" reaches port 80/],
  ["a non-HTTP address on the wrong port",
    knToml(), withEnv(["DSN", lit("app:s3cret-value@tcp(reconciler.platform.svc:3306)/db")]),
    /env DSN names reconciler\.platform\.svc:3306 \(bundle "reconciler"\), but the declared connection "reconcile" reaches port 80/],
  ["port 443 with no scheme: nothing says the caller speaks TLS",
    knToml(), withEnv(["RECONCILER_ADDR", lit("reconciler.platform.svc:443")]),
    /names reconciler\.platform\.svc:443 \(bundle "reconciler"\), but the declared connection "reconcile" reaches port 80/],
  ["https on a port that is not 443",
    knToml(), withEnv(["RECONCILER_URL", lit("https://reconciler.platform.svc:8443")]),
    /names reconciler\.platform\.svc:8443 \(bundle "reconciler"\), but the declared connection "reconcile" reaches port 80/],
  ["a connection declared only in the other direction",
    knToml(), { ...KN_MANIFESTS, "reconciler.yaml": ksvc("reconciler", { env: [["CALLBACK", lit("http://workqueue.platform.svc")]] }) },
    /bundle "reconciler" manifest reconciler.yaml: container "app" env CALLBACK names workqueue\.platform\.svc:80 \(bundle "workqueue"\), but cluster.toml declares no connection from "reconciler" to "workqueue"/],
];
for (const [label, toml, manifests, pattern] of addressRefusals) {
  test(`cluster k8s refuses by name: ${label}`, async () => {
    await assert.rejects(lowerKn(toml, manifests), (err) => {
      assert.match(err.message, pattern);
      assert.ok(!err.message.includes("s3cret-value"), "the value is never printed, only the host and port");
      return true;
    });
  });
}

// A Knative Service is dialled on 80, and answers on 443 over TLS where the
// cluster's Knative has internal encryption turned on. So an https address
// names the same Service and the same connection. Whether 443 answers is a
// setting no manifest shows: the reference is accepted and marked, so the
// command can say so. This used to be refused as "the wrong port", which
// turned away a manifest that was right about what it dials.
test("an https address to a Knative bundle is the same connection, marked as depending on the cluster's TLS", async () => {
  for (const url of ["https://reconciler.platform.svc", "https://reconciler.platform.svc.cluster.local/v1", "wss://reconciler.platform.svc"]) {
    const out = await lowerKn(knToml(), withEnv(["RECONCILER_URL", lit(url)]));
    const [reference] = out.references.filter((r) => r.to === "reconciler");
    assert.deepEqual([reference.connections, reference.overTls, reference.address], [["reconcile"], true, `${new URL(url).hostname}:443`], url);
    assert.deepEqual(out.unreferenced, []);
  }
  // Plain http is the ordinary case and carries no such mark.
  const plain = await lowerKn(knToml(), withEnv(["RECONCILER_URL", lit("http://reconciler.platform.svc")]));
  assert.equal(plain.references.find((r) => r.to === "reconciler").overTls, undefined);
});

/** orders.yaml with the database address its container is given, the argument after -db, set to `address`. */
function ordersDialling(address) {
  return editYaml(MANIFESTS["orders.yaml"], (docs) => {
    const { args } = named(objectIn(docs, "Deployment", "orders").spec.template.spec.containers, "orders", "containers");
    const at = args.indexOf("-db");
    if (at < 0 || at + 1 >= args.length) throw new Error("fixture: orders is given no -db argument");
    args[at + 1] = address;
  });
}
/** dolt.yaml with its container's DOLT_ROOT_HOST set to `value`. */
function doltRootHost(value) {
  return editYaml(MANIFESTS["dolt.yaml"], (docs) => {
    const { env } = named(objectIn(docs, "Deployment", "dolt").spec.template.spec.containers, "dolt", "containers");
    named(env, "DOLT_ROOT_HOST", "env rows").value = value;
  });
}

test("an https address to a kubernetes bundle is still held to its declared port", async () => {
  // Nothing puts a TLS port in front of a plain Kubernetes Service, so the
  // scheme earns no exception there.
  const after = ordersDialling("https://dolt.dolt.svc");
  await assert.rejects(emit(DEMO_TOML, { ...MANIFESTS, "orders.yaml": after }), /names dolt\.dolt\.svc:443 \(bundle "dolt"\), but the declared connection/);
});

// A cluster DNS name is in the cluster by its form. One that is no bundle
// placed here is a Service cloister does not place, or a typo, and only a
// declaration tells the two apart (ADR-0070, amendment of 2026-12-08).
test("a cluster name that is no placed bundle fails the build, and the refusal says what to declare", async () => {
  await assert.rejects(
    lowerKn(knToml(), withEnv(["METRICS", lit("http://prometheus.monitoring.svc:9090")])),
    /bundle "workqueue" manifest workqueue\.yaml: container "app" env METRICS names prometheus\.monitoring\.svc:9090, which is no bundle placed here, and cluster\.toml declares no connection from "workqueue" to it for env "local"\. If it is a Service cloister does not place, declare one, with a target for env "local" of kubernetesService = \{ name = "prometheus", namespace = "monitoring", port = 9090 \} \(ADR-0069 §1, amendment of 2026-12-08\)$/,
  );
  // A misspelt bundle is one too, at the port its scheme implies.
  await assert.rejects(
    lowerKn(knToml(), withEnv(["RECONCILER_URL", lit("http://reconcilr.platform.svc")])),
    /env RECONCILER_URL names reconcilr\.platform\.svc:80, which is no bundle placed here[^]*kubernetesService = \{ name = "reconcilr", namespace = "platform", port = 80 \}/,
  );
  // A name with no port says the port is the operator's to write.
  await assert.rejects(
    lowerKn(knToml(), withEnv(["CACHE", lit("cache.platform.svc.cluster.local")])),
    /kubernetesService = \{ name = "cache", namespace = "platform", port = <the port it dials> \}/,
  );
});

test("a cluster name a connection declares as a Service cloister does not place is that connection; a secret reference is not read", async () => {
  const { references, unreferenced } = await lowerKn(knToml() + serviceConnection("metrics"), withEnv(
    ["RECONCILER_URL", lit("http://reconciler.platform.svc")],
    ["METRICS", lit("http://prometheus.monitoring.svc:9090")],
    ["FROM_SECRET", "valueFrom:\n                secretKeyRef:\n                  name: urls\n                  key: datastore"],
    ["PUBLIC", lit("https://example.com/api")],
    ["SELF", lit("http://workqueue.platform.svc")],
    ["NAME", lit("reconciler")],
  ));
  assert.deepEqual(references.map((r) => [r.where, r.address, r.to, r.service ?? null, r.connections]), [
    ["env RECONCILER_URL", "reconciler.platform.svc:80", "reconciler", null, ["reconcile"]],
    ["env METRICS", "prometheus.monitoring.svc:9090", null, { name: "prometheus", namespace: "monitoring" }, ["metrics"]],
  ]);
  assert.deepEqual(unreferenced, []);
  // A name with no port reaches the Service at the port the connection declares.
  const bare = await lowerKn(knToml() + serviceConnection("metrics"), withEnv(NAMED, ["METRICS", lit("prometheus.monitoring.svc.cluster.local")]));
  assert.deepEqual(bare.references.map((r) => r.connections), [["reconcile"], ["metrics"]]);
  // So does a short name in host position, in the source's own namespace.
  const short = await lowerKn(knToml() + serviceConnection("cache", { service: "cache", namespace: "platform", port: 6379 }), withEnv(NAMED, ["CACHE", lit("redis://cache:6379")]));
  assert.deepEqual(short.references.map((r) => [r.address, r.connections]), [["reconciler.platform.svc:80", ["reconcile"]], ["cache:6379", ["cache"]]]);
});

test("an address to a declared Service at a port the connection does not reach fails the build", async () => {
  await assert.rejects(
    lowerKn(knToml() + serviceConnection("metrics"), withEnv(NAMED, ["METRICS", lit("http://prometheus.monitoring.svc:9091")])),
    /container "app" env METRICS names prometheus\.monitoring\.svc:9091 \(Service "prometheus" in namespace "monitoring"\), but the declared connection "metrics" reaches port 9090$/,
  );
  // Another source declares nothing to it, so the same name from there is undeclared.
  await assert.rejects(
    lowerKn(knToml() + serviceConnection("metrics", { from: "reconciler" }), withEnv(NAMED, ["METRICS", lit("http://prometheus.monitoring.svc:9090")])),
    /env METRICS names prometheus\.monitoring\.svc:9090, which is no bundle placed here, and cluster\.toml declares no connection from "workqueue" to it/,
  );
});

// kubelet leaves a reference to a variable it does not set as written, and
// the manifest does not show one a Secret it does not hold sets. So the port
// such an address names is no known port, and never the one its scheme
// implies: it reaches the declared connection, whatever port that is.
test("a port named through a reference the manifests do not resolve is no known port; one an earlier row sets is that port", async () => {
  const { references } = await lowerKn(knToml() + serviceConnection("metrics"), withEnv(
    NAMED,
    ["PROM_PORT", "valueFrom:\n                secretKeyRef:\n                  name: ports\n                  key: prometheus"],
    ["METRICS", lit("http://prometheus.monitoring.svc:$(PROM_PORT)")],
  ));
  assert.deepEqual(references.map((r) => [r.where, r.address, r.connections]), [
    ["env RECONCILER_URL", "reconciler.platform.svc:80", ["reconcile"]],
    ["env METRICS", "prometheus.monitoring.svc", ["metrics"]],
  ]);
  await assert.rejects(
    lowerKn(knToml() + serviceConnection("metrics"), withEnv(NAMED, ["PROM_PORT", lit("9091")], ["METRICS", lit("http://prometheus.monitoring.svc:$(PROM_PORT)")])),
    /container "app" env METRICS names prometheus\.monitoring\.svc:9091 \(Service "prometheus" in namespace "monitoring"\), but the declared connection "metrics" reaches port 9090$/,
  );
});

// A Knative bundle's Service is that bundle's: what holds its port and
// protocol is the bundle, so an edge to it names the bundle.
test("a connection to the Service a Knative bundle places is refused: target the bundle", async () => {
  await assert.rejects(
    lowerKn(knToml() + serviceConnection("direct", { service: "reconciler", namespace: "platform", port: 80 }), withEnv(NAMED)),
    /connection "direct" \(from "workqueue"\) env "local" reaches Service "reconciler" in namespace "platform", which is the Knative Service of bundle "reconciler"\. Target bundle "reconciler" and its port/,
  );
});

// ── a kubernetes bundle's namespace is its own ────────────────────────────
//
// One namespace per kubernetes bundle, named after it, and no Service in it but
// those of its manifest. So a cluster DNS name in that namespace that is none of
// them names nothing this run applies. It was once a note, and a misspelt
// Service name in another bundle's namespace passed.

test("a cluster name in a kubernetes bundle's namespace that is no Service of its is refused, from another bundle and from itself", async () => {
  const misspelt = ordersDialling("dlt.dolt.svc.cluster.local:3306");
  await assert.rejects(
    emit(DEMO_TOML, { ...MANIFESTS, "orders.yaml": misspelt }),
    /bundle "orders" manifest orders\.yaml: container "orders" args names dlt\.dolt\.svc\.cluster\.local:3306\. Namespace "dolt" is bundle "dolt"'s own, and the one Service in it is "dolt"\. A kubernetes bundle is reached only through a Service of its manifest \(one namespace per bundle\)\. Correct the name, or make what it names a bundle of its own/,
  );
  // A bundle's own namespace holds its manifest's Services as well, whoever dials.
  const own = doltRootHost("replica.dolt.svc:3306");
  await assert.rejects(emit(DEMO_TOML, { ...MANIFESTS, "dolt.yaml": own }), /bundle "dolt" manifest dolt\.yaml: container "dolt" env DOLT_ROOT_HOST names replica\.dolt\.svc:3306\. Namespace "dolt" is bundle "dolt"'s own, and the one Service in it is "dolt"/);
  // A pod of its own Service is itself, and is not an edge.
  const pod = doltRootHost("dolt-0.dolt.dolt.svc:3306");
  await emit(DEMO_TOML, { ...MANIFESTS, "dolt.yaml": pod });
});

test("a short name in that namespace that matches nothing is still not read: it may be a public host", async () => {
  const short = editYaml(MANIFESTS["orders.yaml"], (docs) => {
    objectIn(docs, "Deployment", "orders").spec.template.spec.containers[0].env = [{ name: "STATUS_URL", value: "https://status.dolt" }];
  });
  const cluster = await parseTomlToCluster(DEMO_TOML);
  const { references } = lowerK8s({ cluster, env: "local", readManifest: (p) => ({ ...MANIFESTS, "orders.yaml": short })[p] });
  assert.deepEqual(references.map(({ where, address }) => [where, address]), [["args", "dolt.dolt.svc.cluster.local:3306"]]);
});

test("a Knative Service in a kubernetes bundle's namespace is refused: that namespace's default-deny refuses Knative's ingress and activator", async () => {
  const mixed = KN_HEAD + knBundle("workqueue") + knBundle("reconciler", { kind: "kubernetes" }) + knConnection("policy");
  await assert.rejects(
    lowerKn(mixed, { "workqueue.yaml": ksvc("workqueue", { namespace: "reconciler" }), "reconciler.yaml": CORE_RECONCILER }),
    /bundle "workqueue" manifest workqueue\.yaml: Knative Service "workqueue" is in namespace "reconciler", which is kubernetes bundle "reconciler"'s own \(one namespace per bundle, named after it\)\. The default-deny NetworkPolicy written there selects every pod in the namespace, and refuses Knative's ingress and activator, which call this Service's pods\. Give the Service another namespace/,
  );
  // In its own namespace the same pair lowers (the test above this section).
  await lowerKn(mixed, { ...KN_MANIFESTS, "reconciler.yaml": CORE_RECONCILER });
});

// The address check reads a kubernetes bundle's namespace as holding that
// bundle's manifest and nothing else. That is only true if no other manifest
// may put an object there, so none may: not a ConfigMap its pods would then
// read, not a workload its policies were not written for, and not the
// Namespace itself.
test("no other bundle's manifest puts an object in a kubernetes bundle's namespace, or declares it", async () => {
  const mixed = KN_HEAD + knBundle("workqueue") + knBundle("reconciler", { kind: "kubernetes" }) + knConnection("policy");
  const own = `kubernetes bundle "reconciler"'s own \\(one namespace per bundle, named after it\\)`;
  for (const [what, doc, message] of [
    ["a ConfigMap", urlsMap("http://example.com", "reconciler"), `ConfigMap "urls" is in namespace "reconciler", which is ${own}\\. Only that bundle's manifest puts objects there: the policies written there are for its pods, and its pods read their ConfigMaps and Secrets there\\. Give the object another namespace, or move it to that bundle's manifest`],
    ["a core Service", "apiVersion: v1\nkind: Service\nmetadata:\n  name: cache\n  namespace: reconciler\nspec:\n  selector:\n    app: cache\n  ports:\n    - port: 6379\n", `Service "cache" is in namespace "reconciler", which is ${own}`],
    ["the Namespace", "apiVersion: v1\nkind: Namespace\nmetadata:\n  name: reconciler\n", `declares Namespace "reconciler", which is ${own}\\. Only that bundle's manifest declares it`],
  ]) {
    await assert.rejects(
      lowerKn(mixed, { "workqueue.yaml": withDoc(ksvc("workqueue"), doc), "reconciler.yaml": CORE_RECONCILER }),
      new RegExp(`bundle "workqueue" manifest workqueue\\.yaml: ${message}`),
      what,
    );
  }
  // The same objects in the Service's own namespace, or stating none, are the manifest's to place.
  for (const namespace of ["platform", ""]) {
    await lowerKn(mixed, { "workqueue.yaml": withDoc(ksvc("workqueue"), urlsMap("http://example.com", namespace)), "reconciler.yaml": CORE_RECONCILER });
  }
});

// ── --fail-on: refuse what the check could not read ───────────────────────
//
// A cluster DNS name that is no bundle placed here fails the build unless a
// connection declares the Service it names (above). What could not be read is
// a note by default. A caller that will not accept those names the kind, in
// `inspect`'s words, and gets its exit code.

async function k8sRun(manifests, flags = [], toml = knToml()) {
  const root = mkdtempSync(join(tmpdir(), "cloister-kn-"));
  try {
    writeFileSync(join(root, "cluster.toml"), toml);
    for (const [name, text] of Object.entries(manifests)) writeFileSync(join(root, name), text);
    const out = [];
    const err = [];
    const code = await clusterMain(["k8s", "--dir", root, "--env", "local", "--out", join(root, "out"), ...flags], { log: (l) => out.push(l), errLog: (l) => err.push(l) });
    return { code, out, err, wrote: existsSync(join(root, "out")) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the kind --fail-on may name here is one of inspect's, and the retired one is no longer a kind", () => {
  assert.deepEqual([...ADDRESS_FAIL_ON], ["unknown"]);
  assert.ok(ADDRESS_FAIL_ON.every((kind) => FAIL_ON_KINDS.includes(kind)));
  assert.deepEqual(Object.keys(ADDRESS_FAIL_ON_RETIRED), ["undeclared"]);
  assert.ok(Object.keys(ADDRESS_FAIL_ON_RETIRED).every((kind) => !ADDRESS_FAIL_ON.includes(kind)));
  assert.equal(EXIT_FINDINGS, 3);
});

test("a cluster name nothing declares is refused without --fail-on, and nothing is written", async () => {
  const run = await k8sRun(withEnv(NAMED, METRICS));
  assert.deepEqual([run.code, run.wrote, run.out], [1, false, []]);
  assert.equal(run.err.length, 1, run.err.join("\n"));
  assert.match(run.err[0], /^cloister cluster k8s: bundle "workqueue" manifest workqueue\.yaml: container "app" env METRICS names prometheus\.monitoring\.svc:9090, which is no bundle placed here/);
  // Declared, it is evidenced, and printed as that.
  const declared = await k8sRun(withEnv(NAMED, METRICS), [], knToml() + serviceConnection("metrics"));
  assert.deepEqual([declared.code, declared.wrote, declared.err], [0, true, []]);
  assert.deepEqual(declared.out.filter((l) => l.includes("prometheus")), ['cloister cluster k8s: evidenced: "workqueue" container "app" env METRICS names prometheus.monitoring.svc:9090: connection "metrics"']);
  // What is unknown is still only a note.
  const other = await k8sRun(withEnv(NAMED, UNREAD));
  assert.deepEqual([other.code, other.wrote], [0, true]);
  assert.ok(other.out.includes('cloister cluster k8s: unknown: "workqueue" container "app" env TOKEN comes from key "token" of Secret "vault", which no manifest read here defines in namespace "platform"; not read'), other.out.join("\n"));
});

test("--fail-on unknown refuses a reference that resolved to nothing, and a declared connection no value names", async () => {
  const toml = knToml() + serviceConnection("metrics");
  const strict = await k8sRun(withEnv(UNREAD, METRICS), ["--fail-on", "unknown"], toml);
  assert.deepEqual([strict.code, strict.wrote], [EXIT_FINDINGS, false]);
  assert.deepEqual(strict.err, [
    'cloister cluster k8s: unknown: "workqueue" container "app" env TOKEN comes from key "token" of Secret "vault", which no manifest read here defines in namespace "platform"; not read',
    'cloister cluster k8s: unknown: connection "reconcile" from "workqueue" to "reconciler": no env, args or command value names it',
    "cloister cluster k8s: 2 unknown (--fail-on unknown); nothing was written",
  ]);
  // A connection to a Service cloister does not place that no value names is one as well.
  const unnamed = await k8sRun(withEnv(NAMED), ["--fail-on", "unknown"], toml);
  assert.deepEqual([unnamed.code, unnamed.wrote], [EXIT_FINDINGS, false]);
  assert.deepEqual(unnamed.err, [
    'cloister cluster k8s: unknown: connection "metrics" from "workqueue" to Service "prometheus" in namespace "monitoring", port 9090: no env, args or command value names it',
    "cloister cluster k8s: 1 unknown (--fail-on unknown); nothing was written",
  ]);
  // Nothing to refuse: every connection is named, and every name is declared.
  const clean = await k8sRun(withEnv(NAMED, METRICS), ["--fail-on", "unknown"], toml);
  assert.deepEqual([clean.code, clean.wrote, clean.err], [0, true, []]);
});

test("--fail-on is refused by name when it names no kind this command has", async () => {
  for (const [value, message] of [
    ["contradicted", 'cloister cluster k8s: --fail-on "contradicted" is not one of unknown'],
    ["unknown,evidenced", 'cloister cluster k8s: --fail-on "evidenced" is not one of unknown'],
    [",", "cloister cluster k8s: --fail-on needs one or more of unknown"],
    // Retired, it is refused with why, and not as a word the command never had.
    ["unknown,undeclared", `cloister cluster k8s: --fail-on "undeclared" is retired: ${ADDRESS_FAIL_ON_RETIRED.undeclared}`],
  ]) {
    const run = await k8sRun(withEnv(NAMED), ["--fail-on", value]);
    assert.deepEqual([run.code, run.wrote, run.err], [2, false, [message]], value);
  }
});

test("what the build already refuses is still exit 1 under --fail-on: it is not a note", async () => {
  const run = await k8sRun(withEnv(["RECONCILER_URL", lit("http://reconciler.platform.svc:8080")]), ["--fail-on", "unknown"]);
  assert.equal(run.code, 1);
  assert.match(run.err.join("\n"), /names reconciler\.platform\.svc:8080 \(bundle "reconciler"\), but the declared connection "reconcile" reaches port 80/);
});

test("a short name resolves only in the source's own namespace", async () => {
  const elsewhere = { ...withEnv(["URL", lit("http://reconciler")]), "reconciler.yaml": ksvc("reconciler", { namespace: "other" }) };
  const { references } = await lowerKn(knToml(), elsewhere);
  assert.deepEqual(references, [], "reconciler lives in another namespace, so the bare name is not it");
});

test("the kubernetes demo: its args name the database, which is the declared connection", async () => {
  const cluster = await parseTomlToCluster(DEMO_TOML);
  const opts = { cluster, env: "local" };
  const { references, unreferenced } = lowerK8s({ ...opts, readManifest: (p) => MANIFESTS[p] });
  assert.deepEqual(references, [
    { bundle: "orders", container: "orders", where: "args", address: "dolt.dolt.svc.cluster.local:3306", to: "dolt", connections: ["orders-db"] },
  ]);
  assert.deepEqual(unreferenced, []);
  // The wrong port in the same argument fails the build; so does a peer with no declared edge.
  assert.throws(
    () => lowerK8s({ ...opts, readManifest: (p) => ({ ...MANIFESTS, "orders.yaml": ordersDialling("dolt.dolt.svc.cluster.local:3307") })[p] }),
    /bundle "orders" manifest orders.yaml: container "orders" args names dolt\.dolt\.svc\.cluster\.local:3307 \(bundle "dolt"\), but the declared connection "orders-db" reaches port 3306/,
  );
  assert.throws(
    () => lowerK8s({ ...opts, readManifest: (p) => ({ ...MANIFESTS, "dolt.yaml": doltRootHost("orders.orders.svc:50051") })[p] }),
    /bundle "dolt" manifest dolt.yaml: container "dolt" env DOLT_ROOT_HOST names orders\.orders\.svc:50051 \(bundle "orders"\), but cluster.toml declares no connection from "dolt" to "orders"/,
  );
});

test("cluster k8s prints what the manifests' addresses say", async () => {
  const root = mkdtempSync(join(tmpdir(), "cloister-kn-"));
  try {
    writeFileSync(join(root, "cluster.toml"), knToml() + serviceConnection("metrics"));
    const manifests = withEnv(["RECONCILER_URL", lit("http://reconciler.platform.svc")], ["METRICS", lit("http://prometheus.monitoring.svc:9090")]);
    for (const [name, text] of Object.entries(manifests)) writeFileSync(join(root, name), text);
    const lines = [];
    const code = await clusterMain(["k8s", "--dir", root, "--env", "local", "--out", join(root, "out")], { log: (l) => lines.push(l), errLog: (l) => lines.push(l) });
    assert.equal(code, 0, lines.join("\n"));
    // After the files written, the apply lines and the two "checked" lines with their connection.
    assert.deepEqual(lines.filter((l) => / names /.test(l)), [
      'cloister cluster k8s: evidenced: "workqueue" container "app" env RECONCILER_URL names reconciler.platform.svc:80: connection "reconcile"',
      'cloister cluster k8s: evidenced: "workqueue" container "app" env METRICS names prometheus.monitoring.svc:9090: connection "metrics"',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── manifests as they really arrive (found by running real ones) ─────────
//
// `kubectl get ksvc -o yaml` wraps what it finds in a `v1` List, and one
// exported file usually holds a whole stack. Neither was read at first.

const asList = (...docs) => {
  const items = docs.flatMap((text) => parseAllDocuments(text).map((d) => d.toJS()).filter(Boolean));
  return `apiVersion: v1\nkind: List\nmetadata:\n  resourceVersion: ""\nitems: ${JSON.stringify(items)}\n`;
};
const shared = (file) => editToml(knToml(), (doc) => {
  for (const bundle of ["workqueue", "reconciler"]) bundleIn(doc, bundle).placements[0].manifest = file;
});

test("a kubectl List export is unwrapped, and bundles sharing one file each take the Service with their name", async () => {
  const stack = asList(ksvc("workqueue", { env: [["RECONCILER_URL", lit("http://reconciler.platform.svc")]] }), ksvc("reconciler"));
  const { checked, references, unreferenced } = await lowerKn(shared("stack.yaml"), { "stack.yaml": stack });
  assert.deepEqual(checked.map((c) => `${c.bundle}=${c.service}`), ["workqueue=workqueue", "reconciler=reconciler"]);
  // The address is in workqueue's container. It is not also read as reconciler's
  // own, which would be reconciler naming itself and say nothing.
  assert.deepEqual(references.map((r) => `${r.bundle} -> ${r.to}`), ["workqueue -> reconciler"]);
  assert.deepEqual(unreferenced, []);
  // The same two services as plain documents in one file.
  const plain = await lowerKn(shared("stack.yaml"), { "stack.yaml": `${ksvc("workqueue")}---\n${ksvc("reconciler")}` });
  assert.deepEqual(plain.checked.map((c) => c.service), ["workqueue", "reconciler"]);
});

test("another bundle's container in a shared file is not read as this bundle's", async () => {
  // reconciler's container names workqueue. No connection is declared that
  // way round, so it is refused as reconciler's, not blamed on workqueue.
  const stack = `${ksvc("workqueue")}---\n${ksvc("reconciler", { env: [["CALLBACK", lit("http://workqueue.platform.svc")]] })}`;
  await assert.rejects(
    lowerKn(shared("stack.yaml"), { "stack.yaml": stack }),
    /bundle "reconciler" manifest stack.yaml: container "app" env CALLBACK names workqueue\.platform\.svc:80 \(bundle "workqueue"\), but cluster.toml declares no connection from "reconciler" to "workqueue"/,
  );
});

test("several Knative Services and none named after the bundle is refused, naming what is there", async () => {
  const stack = `${ksvc("workqueue")}---\n${ksvc("recon")}`;
  await assert.rejects(
    lowerKn(shared("stack.yaml"), { "stack.yaml": stack }),
    /bundle "reconciler" is placed "knative" and must declare exactly one Knative Service \(serving\.knative\.dev; found 2\)\. With several in one manifest, the one named "reconciler" is used, and none is \(found: "workqueue", "recon"\): say which is the bundle's in its placement, name = "<its name>"$/,
  );
  await assert.rejects(lowerKn(knToml(), { ...KN_MANIFESTS, "reconciler.yaml": "apiVersion: v1\nkind: List\n" }), /a List with no items/);
});

test("a kubernetes placement reads a List export too", async () => {
  const cluster = await parseTomlToCluster(DEMO_TOML);
  const wrapped = { "dolt.yaml": asList(MANIFESTS["dolt.yaml"]), "orders.yaml": asList(MANIFESTS["orders.yaml"]) };
  const { files, references } = lowerK8s({ cluster, env: "local", readManifest: (p) => wrapped[p] });
  assert.equal(files.length, 8);
  assert.deepEqual(references.map((r) => r.connections), [["orders-db"]]);
});

// ── what a knative bundle's directory applies, and where ──────────────────
//
// The directory is applied in the namespace the bundle's Knative Service
// states (`kubectl apply -n`), and kubectl refuses a namespaced object there
// that states another. A file several bundles name is copied into each of
// their directories, and each directory is applied whole.

test("each object a knative bundle's directory applies states its Service's namespace or none", async () => {
  const reconciler = (...docs) => ({ ...KN_MANIFESTS, "reconciler.yaml": docs.reduce(withDoc, ksvc("reconciler")) });
  await assert.rejects(
    lowerKn(knToml(), reconciler(urlsMap("http://example.com", "billing"))),
    /^Error: bundle "reconciler" manifest reconciler\.yaml: ConfigMap "urls" is in namespace "billing", but bundle "reconciler"'s directory is applied in namespace "platform", the one its Knative Service states \(kubectl apply -n platform\), and kubectl refuses a namespaced object there that states another\. Put it in namespace "platform" or state none, or move it to a file this bundle's placement does not name$/,
  );
  // In the Service's namespace, or stating none, it is created there.
  for (const namespace of ["platform", ""]) await lowerKn(knToml(), reconciler(urlsMap("http://example.com", namespace)));
  // A Service that states no namespace is applied in none, so each object is
  // created in the one it states.
  const { applies } = await lowerKn(knToml(), { ...KN_MANIFESTS, "reconciler.yaml": withDoc(ksvc("reconciler", { namespace: "" }), urlsMap("http://example.com", "billing")) });
  assert.deepEqual(applies, [{ bundle: "workqueue", namespace: "platform" }, { bundle: "reconciler", namespace: "" }]);
});

test("another Knative Service in a bundle's files is another knative bundle's, exactly as that bundle's manifest defines it", async () => {
  const beside = (other) => ({ ...KN_MANIFESTS, "reconciler.yaml": withDoc(ksvc("reconciler"), other) });
  // reconciler's directory would create a Service nothing describes.
  await assert.rejects(
    lowerKn(knToml(), beside(ksvc("cache"))),
    /^Error: bundle "reconciler" manifest reconciler\.yaml: Knative Service "cache" is not bundle "reconciler"'s, and it is no other bundle's placed "knative" in env "local" as that bundle's manifest defines it\. Bundle "reconciler"'s directory copies this file, so it would create a Service that nothing cloister checks describes\. Name this file from the placement of the bundle whose Service it is, in place of any other definition of it, or remove the Service from the file$/,
  );
  // workqueue's name, but not workqueue's Service: each directory would apply its own.
  await assert.rejects(
    lowerKn(knToml(), beside(ksvc("workqueue", { containerPort: 9090 }))),
    /^Error: bundle "reconciler" manifest reconciler\.yaml: Knative Service "workqueue" is not bundle "reconciler"'s, and it is no other bundle's placed "knative"/,
  );
  // workqueue's Service exactly: both directories create the same object.
  const { checked } = await lowerKn(knToml(), beside(ksvc("workqueue")));
  assert.deepEqual(checked.map((c) => `${c.bundle}=${c.service}`), ["workqueue=workqueue", "reconciler=reconciler"]);
});

test("a Knative Service in a file two bundles name is created in one namespace from either directory", async () => {
  const stack = (workqueue, reconciler) => ({ "stack.yaml": `${ksvc("workqueue", { namespace: workqueue })}---\n${ksvc("reconciler", { namespace: reconciler })}` });
  const refusal = (where) => new RegExp(
    `^Error: bundle "workqueue" manifest stack\\.yaml: Knative Service "reconciler" is bundle "reconciler"'s, and bundle "workqueue"'s directory copies this file too\\. ${where}\\. Give the two Services one namespace, or keep each in a file only its own bundle's placement names$`,
  );
  await assert.rejects(
    lowerKn(shared("stack.yaml"), stack("billing", "platform")),
    refusal('That directory is applied in namespace "billing" \\(kubectl apply -n billing\\), and kubectl refuses an object there that states namespace "platform"'),
  );
  // reconciler's directory is applied in none, and workqueue's would create reconciler's Service in "platform" too.
  await assert.rejects(
    lowerKn(shared("stack.yaml"), stack("platform", "")),
    refusal(`That directory is applied in namespace "platform" \\(kubectl apply -n platform\\), where it would create the Service, which states no namespace, as well as in kubectl's current namespace, where bundle "reconciler"'s directory puts it`),
  );
  for (const namespace of ["platform", ""]) {
    const { applies } = await lowerKn(shared("stack.yaml"), stack(namespace, namespace));
    assert.deepEqual(applies.map((a) => a.namespace), [namespace, namespace]);
  }
});
