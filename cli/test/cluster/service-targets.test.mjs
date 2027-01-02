// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A connection whose target is a Service cloister does not place
// (`kubernetesService`, ADR-0069 §1, amendment of 2026-12-08): what the parser
// accepts and refuses, what is written back, what lowering gives the caller,
// and what `cluster graph` says of the edge. What `cluster k8s` holds the
// caller's addresses to is in placements-k8s.test.mjs, and the kind smoke's
// use of one in lower.test.mjs.
//
//   node --test cli/test/cluster/service-targets.test.mjs
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { parseAllDocuments } from "yaml";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { clusterGraph, renderGraph } from "../../lib/cluster/graph.mjs";
import { knativeWorkload, kubernetesWorkload } from "../../lib/cluster/emit-workload.mjs";
import { NO_CLOUD_SQL, NO_SERVICE, serviceOf, toLabel } from "../../lib/cluster/connections.mjs";
import { declaredOutput } from "../../lib/output-format.mjs";

const bundle = (name, { kind = "kubernetes", env = "", ports = "", at = "local" } = {}) => `
[[bundles]]
name = "${name}"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/${name}:1"
${kind === "microvm" ? 'executionMode = "microvm"\n' : ""}${env}${ports}
[[bundles.placements]]
env = "${at}"
kind = "${kind}"
${kind === "kubernetes" || kind === "knative" ? `manifest = "${name}.yaml"\n` : ""}`;

const LEDGER_ROW = '\n[[bundles.external.env]]\nname = "LEDGER_URL"\nconnection = "ledger"\npath = "/v1"\n';
const HTTP_PORT = '\n[[bundles.ports]]\nname = "http"\nport = 8080\nappProtocol = "art.http"\nexpose = "cluster"\n';

const service = ({ name = "ledger", namespace = "ops", port = 8080, extra = "", minStrength = "", at = "local" } = {}) => `
[[connections]]
from = "app"
name = "ledger"
appProtocol = "art.http"
${minStrength ? `minStrength = "${minStrength}"\n` : ""}
[[connections.targets]]
env = "${at}"
${extra}
[connections.targets.kubernetesService]
name = "${name}"
namespace = "${namespace}"
port = ${port}
`;

const HEAD = '[metadata]\nname = "service-targets"\nversion = "0.0.1"\n\n';
const toml = ({ app = {}, connection = {}, more = "" } = {}) =>
  HEAD + bundle("app", { env: LEDGER_ROW, ...app }) + more + service(connection);

const ledger = { name: "ledger", namespace: "ops", port: 8080 };

/** The env rows a lowered workload gives its container: a Deployment and a Knative Service keep them at one path. */
function envOf(text) {
  const [workload] = parseAllDocuments(text).map((d) => d.toJS()).filter(Boolean);
  return workload.spec.template.spec.containers[0].env;
}

test("a target that names a Service is parsed as one, with no bundle and no port name", async () => {
  const cluster = await parseTomlToCluster(toml());
  assert.deepEqual(cluster.connections, [
    { from: "app", name: "ledger", appProtocol: "art.http", minStrength: "", targets: [{ env: "local", bundle: "", port: "", kubernetesService: ledger, cloudSql: NO_CLOUD_SQL, cloudRun: { name: "", region: "", project: "" } }] },
  ]);
  assert.deepEqual(serviceOf(cluster.connections[0].targets[0]), ledger);
});

test("it is written back as a table of its own, and a bundle target writes none", async () => {
  const cluster = await parseTomlToCluster(toml());
  const written = clusterToToml(cluster);
  assert.equal(written.split("[connections.targets.kubernetesService]").length - 1, 1, written);
  assert.deepEqual(await parseTomlToCluster(written), cluster);
  // A bundle target leaves the Service's fields empty, and nothing of them is written.
  const toBundle = HEAD + bundle("app") + bundle("db", { ports: HTTP_PORT }) +
    '\n[[connections]]\nfrom = "app"\nname = "db"\nappProtocol = "art.http"\n\n[[connections.targets]]\nenv = "local"\nbundle = "db"\nport = "http"\n';
  const plain = await parseTomlToCluster(toBundle);
  assert.deepEqual(plain.connections[0].targets[0].kubernetesService, NO_SERVICE);
  assert.ok(!clusterToToml(plain).includes("kubernetesService"), clusterToToml(plain));
});

test("lowering gives the caller the Service's cluster DNS name, at the port the connection declares", async () => {
  const cluster = await parseTomlToCluster(toml());
  const opts = { bundles: cluster.bundles, connections: cluster.connections, env: "local", declared: cluster };
  const app = cluster.bundles.find((b) => b.name === "app");
  assert.deepEqual(envOf(kubernetesWorkload(app, opts)), [{ name: "LEDGER_URL", value: "http://ledger.ops.svc.cluster.local:8080/v1" }]);
  // A port the scheme implies is left out of the address.
  const at80 = await parseTomlToCluster(toml({ connection: { port: 80 } }));
  assert.deepEqual(envOf(kubernetesWorkload(app, { ...opts, connections: at80.connections })), [{ name: "LEDGER_URL", value: "http://ledger.ops.svc.cluster.local/v1" }]);
  // A Knative caller is given the same address.
  const kn = await parseTomlToCluster(toml({ app: { kind: "knative", ports: HTTP_PORT } }));
  const knApp = kn.bundles.find((b) => b.name === "app");
  assert.deepEqual(envOf(knativeWorkload(knApp, { bundles: kn.bundles, connections: kn.connections, env: "local", declared: kn })), [{ name: "LEDGER_URL", value: "http://ledger.ops.svc.cluster.local:8080/v1" }]);
});

test("cluster graph shows the edge as none, to a Service with no tier, and says why", async () => {
  const graph = clusterGraph(await parseTomlToCluster(toml()), "local");
  assert.deepEqual(graph.edges.map((e) => [e.from, e.to, e.role, e.strength, e.service]), [["app", "", "unplaced", "none", ledger]]);
  assert.equal(renderGraph(graph), [
    '1 edge for env "local": 0 capability, 0 policy, 1 none',
    "",
    'app → Service "ledger" in namespace "ops", port 8080   [none]   connection "ledger"',
    "  role:    unplaced, to what cloister does not place, which has no tier",
    '  carried: kubernetes → Service "ledger" in namespace "ops", port 8080, at its cluster DNS name ledger.ops.svc.cluster.local',
    '  held by: Service "ledger" in namespace "ops" is no bundle, so no NetworkPolicy cloister writes says who may reach it, which is up to policies cluster.toml does not state',
    "",
    'Hosts outside the cluster, for env "local": 0 bundles declare that they call them, 1 declares none and is kept from them, 0 declare none and are not kept from them',
    "",
    "app   declares none   [policy]",
    "  held by: a NetworkPolicy `cluster k8s` writes refuses its pods every address that is no pod's, but at port 53, where names are looked up. " +
      "The cluster's network must enforce it",
  ].join("\n"));
  // The JSON every consumer reads: `to` is empty, and `service` names it.
  const json = await declaredOutput("Graph", graph);
  assert.deepEqual([json.edges[0].to, json.edges[0].service], ["", ledger]);
  assert.equal(toLabel(json.edges[0]), 'Service "ledger" in namespace "ops", port 8080');
});

test("a bundle edge carries an empty service in the graph's JSON", async () => {
  const toBundle = HEAD + bundle("app") + bundle("db", { ports: HTTP_PORT }) +
    '\n[[connections]]\nfrom = "app"\nname = "db"\nappProtocol = "art.http"\n\n[[connections.targets]]\nenv = "local"\nbundle = "db"\nport = "http"\n';
  const json = await declaredOutput("Graph", clusterGraph(await parseTomlToCluster(toBundle), "local"));
  assert.deepEqual([json.edges[0].to, json.edges[0].service], ["db", { name: "", namespace: "", port: 0 }]);
  assert.equal(toLabel(json.edges[0]), "db");
});

// Compose lowers connections only for its own env, so the edge is declared there.
const COMPOSE_PLACEMENT = { app: { kind: "compose", at: "compose" }, connection: { at: "compose" } };
for (const [what, args, message] of [
  ["a bundle and a Service in one target", { connection: { extra: 'bundle = "app"\nport = "http"\n' } },
    /connection "ledger" \(from "app"\) env "local": the target names bundle "app" and port "http" as well as a kubernetesService\. A target is a bundle's port, a Service cloister does not place \(kubernetesService\), a database Cloud SQL runs \(cloudSql\) or a Cloud Run service cloister does not place \(cloudRun\), and exactly one of them/],
  ["a Service name that is not a DNS label", { connection: { name: "Ledger" } },
    /kubernetesService name "Ledger" contains "L" \(allowed: a-z, 0-9, hyphen\)\. A Service's name is a DNS label/],
  ["a Service name of 64 characters", { connection: { name: "l".repeat(64) } }, /kubernetesService name "l{64}" is 64 characters \(at most 63\)/],
  ["a namespace that is not a DNS label", { connection: { namespace: "ops_1" } }, /kubernetesService namespace "ops_1" contains "_"/],
  ["a Service with no namespace", { connection: { namespace: "" } }, /kubernetesService namespace "" is empty\. A Service's namespace is a DNS label/],
  ["port 0", { connection: { port: 0 } }, /kubernetesService port must be 1-65535, the port a caller dials \(got 0\)/],
  ["a port past 65535", { connection: { port: 65536 } }, /kubernetesService port must be 1-65535, the port a caller dials \(got 65536\)/],
  ["a caller placed compose", COMPOSE_PLACEMENT,
    /Service "ledger" in namespace "ops" is dialled at its cluster DNS name, which is answered inside the cluster, and "app" is placed "compose" for env "compose"\. Only a bundle placed kubernetes or knative may dial a Service cloister does not place/],
  ["a caller placed microvm", { app: { kind: "microvm" } }, /"app" is placed "microvm" for env "local"\. Only a bundle placed kubernetes or knative may dial/],
  ["a kubernetes bundle's own namespace", { connection: { namespace: "db" }, more: bundle("db", { ports: HTTP_PORT }) },
    /namespace "db" is bundle "db"'s own: `cluster k8s` places a kubernetes bundle in a namespace named after it, and each Service there is that bundle's\. Target bundle "db" and its port/],
  ["a minStrength above none", { connection: { minStrength: "policy" } },
    /minStrength "policy" is not met — the edge's strength is "none": Service "ledger" in namespace "ops" is no bundle, so no NetworkPolicy cloister writes says who may reach it/],
]) {
  test(`cluster.toml refuses by name: ${what}`, async () => {
    await assert.rejects(parseTomlToCluster(toml(args)), message);
  });
}

test("cluster.toml refuses a target that names neither a bundle nor a Service", async () => {
  const none = HEAD + bundle("app") + '\n[[connections]]\nfrom = "app"\nname = "ledger"\nappProtocol = "art.http"\n\n[[connections.targets]]\nenv = "local"\n';
  await assert.rejects(parseTomlToCluster(none), /env "local": the target names no bundle\. Name a bundle and its port, a Service cloister does not place \(kubernetesService\), a database Cloud SQL runs \(cloudSql\) or a Cloud Run service cloister does not place \(cloudRun\)/);
});

test("cluster.toml refuses two connections to one Service port as a duplicate edge", async () => {
  const twice = toml() + service().replace('name = "ledger"\nappProtocol', 'name = "ledger-again"\nappProtocol');
  await assert.rejects(parseTomlToCluster(twice), /connections "ledger" and "ledger-again" \(from "app"\) both reach Service "ledger" in namespace "ops", port 8080, in env "local" — a duplicate edge; declare it once/);
  // Another port of the same Service is another edge.
  await parseTomlToCluster(toml() + service({ port: 9090 }).replace('name = "ledger"\nappProtocol', 'name = "metrics"\nappProtocol'));
});

test("a knative bundle's namespace is not refused by the parser: its Service is read from its manifest", async () => {
  // The parser cannot see a Knative Service's namespace; `cluster k8s` reads it
  // and refuses an edge to it there (placements-k8s.test.mjs).
  await parseTomlToCluster(toml({ connection: { namespace: "web" }, more: bundle("web", { kind: "knative", ports: HTTP_PORT }) }));
});
