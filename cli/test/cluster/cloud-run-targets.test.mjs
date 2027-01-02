// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A connection whose target is a service on Cloud Run that cloister does not
// place (`cloudRun`, ADR-0069 §1, amendment of 2027-01-02), for a system that
// calls another team's: a bundle that stands in for it on a local cluster, and
// the service itself in production. What the parser accepts and refuses, what is
// written back, what the program is given on that cluster, and what `cluster
// graph` says of the edge. What `inspect` holds a plan to is in
// ../facts/looked-up-services.test.mjs.
//
//   node --test cli/test/cluster/cloud-run-targets.test.mjs
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stringify } from "smol-toml";

import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { NO_CLOUD_RUN, NO_CLOUD_SQL, NO_SERVICE, cloudRunNamed, toLabel } from "../../lib/cluster/connections.mjs";
import { cloudRunWorkload } from "../../lib/cluster/emit-cloud-run.mjs";
import { lowerK8s } from "../../lib/cluster/emit-k8s.mjs";
import { kubernetesWorkload } from "../../lib/cluster/emit-workload.mjs";
import { clusterGraph, renderGraph } from "../../lib/cluster/graph.mjs";
import { networkPlan } from "../../lib/cluster/http-networks.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { declaredOutput } from "../../lib/output-format.mjs";
import { named, objectIn, objectsIn } from "../fixtures/parsed.mjs";

const RATES = { name: "rates", region: "us-central1", project: "other-project" };
const LABEL = 'Cloud Run service "rates" in us-central1 of project "other-project"';
const UNNAMED = { name: "", region: "", project: "" };

/** A bundle that Kubernetes runs on the local cluster, and `kind` in the environment "prod". */
const bundle = (name, { external = {}, kind, ports = [] }) => ({
  name, kind: "external", tier: "cluster",
  external: { image: `example.com/${name}:1`, ...external },
  ports,
  placements: [{ env: "local", kind: "kubernetes", manifest: `${name}.yaml` }, ...(kind ? [{ env: "prod", kind, ...(["kubernetes", "knative"].includes(kind) ? { manifest: `${name}-prod.yaml` } : {}) }] : [])],
});

/** The system: a program placed `kind` in "prod", and the service it calls, which a bundle stands in for on the local cluster. */
const system = (kind = "cloudRun") => ({
  metadata: { name: "shop", version: "0.0.1" },
  bundles: [
    bundle("web", {
      kind,
      external: {
        ...(kind === "microvm" ? { executionMode: "microvm" } : {}),
        args: ["--rates=${CLOISTER_CONNECTION_ADDR_rates}"],
        env: [{ name: "RATES_URL", connection: "rates", path: "/v1" }, { name: "RATES_HOST", value: "${CLOISTER_CONNECTION_HOST_rates}" }],
      },
    }),
    bundle("stand-in", { ports: [{ name: "http", port: 8080, appProtocol: "art.http", expose: "cluster" }] }),
  ],
  connections: [{
    from: "web", name: "rates", appProtocol: "art.http",
    targets: [{ env: "local", bundle: "stand-in", port: "http" }, { env: "prod", cloudRun: { ...RATES } }],
  }],
});

/** The cluster the parser makes of the system, `change`d first. */
const parsed = async (change = () => {}, kind) => {
  const doc = system(kind);
  change(doc);
  return parseTomlToCluster(stringify(doc));
};
/** The system's connection in `doc`, and its target in "prod". */
const connectionOf = (doc) => doc.connections[0];
const prodOf = (doc) => connectionOf(doc).targets[1];

test("a target that names a service on Cloud Run is parsed as one, with no bundle and no port name", async () => {
  const { connections } = await parsed();
  assert.deepEqual(connections, [{
    from: "web", name: "rates", appProtocol: "art.http", minStrength: "",
    targets: [
      { env: "local", bundle: "stand-in", port: "http", kubernetesService: NO_SERVICE, cloudSql: NO_CLOUD_SQL, cloudRun: UNNAMED },
      { env: "prod", bundle: "", port: "", kubernetesService: NO_SERVICE, cloudSql: NO_CLOUD_SQL, cloudRun: RATES },
    ],
  }]);
  const byId = { name: "rates", region: "us-central1", projectNumber: "", project: "other-project" };
  assert.deepEqual(connections[0].targets.map(cloudRunNamed), [NO_CLOUD_RUN, byId]);
  // A project goes by its number as well, which an output tells from an ID.
  assert.deepEqual(cloudRunNamed({ cloudRun: { ...RATES, project: "210987654321" } }), { ...byId, projectNumber: "210987654321", project: "" });
});

test("it is written back as a table of its own, and a target of another kind writes none", async () => {
  const cluster = await parsed();
  const written = clusterToToml(cluster);
  assert.equal(written.split("cloudRun]").length - 1, 1, written);
  assert.match(written, /\n\[\[connections\.targets\]\]\nenv = "prod"\n\n\[connections\.targets\.cloudRun\]\nname = "rates"\nproject = "other-project"\nregion = "us-central1"\n/);
  assert.deepEqual(await parseTomlToCluster(written), cluster);
});

test("on the local cluster the program is given the stand-in's address, in the one row and text it has for both", async () => {
  const cluster = await parsed();
  const web = named(cluster.bundles, "web", "bundles");
  const deployment = objectIn(objectsIn(kubernetesWorkload(web, { bundles: cluster.bundles, connections: cluster.connections, env: "local", declared: cluster })), "Deployment", "web");
  const [container] = deployment.spec.template.spec.containers;
  const host = "stand-in.stand-in.svc.cluster.local";
  assert.deepEqual(container.env, [{ name: "RATES_URL", value: `http://${host}:8080/v1` }, { name: "RATES_HOST", value: host }]);
  assert.deepEqual(container.args, [`--rates=${host}:8080`]);
});

test("cluster graph shows the edge as none, to a service with no tier, and says why", async () => {
  const cluster = await parsed();
  const graph = clusterGraph(cluster, "prod");
  const service = { name: "rates", region: "us-central1", projectNumber: "", project: "other-project" };
  assert.deepEqual(graph.edges.map((e) => [e.from, e.to, e.role, e.strength, e.service, e.cloudSql, e.cloudRun]), [["web", "", "unplaced", "none", NO_SERVICE, NO_CLOUD_SQL, service]]);
  assert.equal(renderGraph(graph).split("\n\n")[1], [
    `web → ${LABEL}   [none]   connection "rates"`,
    "  role:    unplaced, to what cloister does not place, which has no tier",
    `  carried: cloudRun → ${LABEL}, port 443, at the address its caller's Terraform gives`,
    `  held by: ${LABEL} is no bundle, so nothing cloister writes says who may reach it, which is up to settings in Google Cloud that cluster.toml does not state`,
  ].join("\n"));
  // The JSON every consumer reads: `to` is empty, and `cloudRun` names it. An
  // edge to a bundle carries an empty one.
  const edgeIn = async (of, env) => (await declaredOutput("Graph", clusterGraph(of, env))).edges[0];
  assert.deepEqual([(await edgeIn(cluster, "prod")).to, (await edgeIn(cluster, "prod")).cloudRun], ["", service]);
  assert.deepEqual([(await edgeIn(cluster, "local")).to, (await edgeIn(cluster, "local")).cloudRun], ["stand-in", NO_CLOUD_RUN]);
  const byNumber = await parsed((doc) => { prodOf(doc).cloudRun.project = "210987654321"; });
  assert.deepEqual([toLabel(await edgeIn(cluster, "prod")), toLabel(await edgeIn(cluster, "local")), toLabel(await edgeIn(byNumber, "prod"))], [
    LABEL, "stand-in", 'Cloud Run service "rates" in us-central1 of the project whose number is 210987654321',
  ]);
});

test("cluster k8s writes the bundles of that environment which Kubernetes runs, beside one that calls the service", async () => {
  const cluster = await parsed((doc) => doc.bundles.push(bundle("admin", { kind: "kubernetes" })));
  const admin = named(cluster.bundles, "admin", "bundles");
  const manifest = kubernetesWorkload(admin, { bundles: cluster.bundles, connections: cluster.connections, env: "prod", declared: cluster });
  const { files } = lowerK8s({ cluster, env: "prod", readManifest: (path) => (assert.equal(path, "admin-prod.yaml"), manifest) });
  assert.deepEqual([...new Set(files.filter(({ path }) => path.includes("/")).map(({ path }) => path.split("/")[0]))], ["admin"]);
  for (const { path, content } of files) assert.ok(!content.includes(RATES.project), path);
});

test("compose leaves the target out, in an environment of its own name too", async () => {
  const cluster = await parsed((doc) => {
    doc.bundles[0].placements[1] = { env: "compose", kind: "cloudRun" };
    prodOf(doc).env = "compose";
  });
  assert.deepEqual(networkPlan(cluster).edges, []);
});

test("nothing lowers the address of such a service yet, and cluster lower says so by its connection, of the bundle that has one", async () => {
  const cluster = await parsed(({ bundles }) => {
    bundles.push(bundle("sweep", { kind: "cloudRun" }));
    for (const { external, name, placements } of bundles.filter((b) => b.placements.length > 1)) {
      external.runs = "job";
      placements[1].manifest = `${name}.tf`;
    }
  });
  const { bundles, connections } = cluster;
  const lowered = (name) => cloudRunWorkload(named(bundles, name, "bundles"), { bundles, connections, env: "prod", declared: cluster });
  assert.throws(() => lowered("web"), {
    message: `bundle "web": connection "rates" reaches ${LABEL}, which cloister does not place, and nothing lowers the address of one yet`,
  });
  assert.match(lowered("sweep"), /^resource "google_cloud_run_v2_job" "sweep" \{$/m);
});

test("a service is named as Google names it, its project by an ID, one with a domain in it, or a number", async () => {
  for (const named of [
    { project: "210987654321" }, { project: "example.com:shop" }, { region: "northamerica-northeast2" }, { region: "europe-west12" }, { name: "r" }, { name: `r${"-9".repeat(24)}` },
  ]) {
    const { connections } = await parsed((doc) => Object.assign(prodOf(doc).cloudRun, named));
    assert.deepEqual(connections[0].targets[1].cloudRun, { ...RATES, ...named });
  }
});

test("the connection speaks what HTTP carries", async () => {
  for (const appProtocol of ["art.mcp-jsonrpc", "art.http", "art.http2", "art.grpc"]) {
    await parsed((doc) => {
      connectionOf(doc).appProtocol = appProtocol;
      doc.bundles[1].ports[0].appProtocol = appProtocol;
    });
  }
});

/** The target's own fields, in place of or beside the service's. */
const target = (fields) => (doc) => Object.assign(prodOf(doc), fields);
const service = (fields) => target({ cloudRun: { ...RATES, ...fields } });
/** The connection, speaking `appProtocol` in both environments. */
const speaking = (appProtocol) => (doc) => { connectionOf(doc).appProtocol = appProtocol; doc.bundles[1].ports[0].appProtocol = appProtocol; };
const ONE_OF_THEM = "A target is a bundle's port, a Service cloister does not place (kubernetesService), a database Cloud SQL runs (cloudSql) or a Cloud Run service cloister does not place (cloudRun), and exactly one of them";
const AT = 'connection "rates" (from "web") env "prod": ';
const notNamed = (part, value, why) => `cloudRun ${part} "${value}" ${why}. A service is named by its name, its region and its project's ID or number`;
const notHttp = (appProtocol) => `the connection speaks "${appProtocol}", and ${LABEL} serves HTTP alone, which carries art.mcp-jsonrpc, art.http, art.http2, art.grpc`;

for (const [what, change, message] of [
  ["a bundle's port and a service in one target", target({ bundle: "stand-in", port: "http" }), `the target names bundle "stand-in" and port "http" as well as a cloudRun. ${ONE_OF_THEM}`],
  ["a port's name beside a service", target({ port: "http" }), `the target names bundle "" and port "http" as well as a cloudRun. ${ONE_OF_THEM}`],
  ["each of the others beside it", target({ kubernetesService: { name: "ledger", namespace: "ops", port: 80 }, cloudSql: { instance: "p:r:i", port: 5432 } }),
    `the target names a kubernetesService as well as a cloudSql as well as a cloudRun. ${ONE_OF_THEM}`],
  ["a service with no name", service({ name: "" }), notNamed("name", "", "is empty")],
  ["a project alone", target({ cloudRun: { ...UNNAMED, project: "other-project" } }), notNamed("name", "", "is empty")],
  ["a service with no region", service({ region: "" }), notNamed("region", "", "is empty")],
  ["a service with no project", service({ project: "" }), notNamed("project", "", "is empty")],
  ["a name of fifty characters", service({ name: "r".repeat(50) }), notNamed("name", "r".repeat(50), "is 50 characters (at most 49)")],
  ["a name that starts with a digit", service({ name: "2-rates" }), notNamed("name", "2-rates", 'starts with "2", not a letter')],
  ["the address in place of the name", service({ name: "https://rates-h4sh3dname-uc.a.run.app" }), notNamed("name", "https://rates-h4sh3dname-uc.a.run.app", 'contains ":" (allowed: a-z, 0-9, hyphen)')],
  ["a place that is no region", service({ region: "global" }), notNamed("region", "global", "is not the name of a region, such as us-central1")],
  ["a project's display name", service({ project: "Other Project" }), notNamed("project", "Other Project", 'contains "O" (allowed: a-z, 0-9, hyphen)')],
  ["a wire HTTP does not carry", speaking("art.postgres"), notHttp("art.postgres")],
  ["a wire whose carrier is not known", speaking("x-example-rpc"), notHttp("x-example-rpc")],
  ["a minStrength above none", (doc) => { connectionOf(doc).minStrength = "policy"; },
    `minStrength "policy" is not met — the edge's strength is "none": ${LABEL} is no bundle, so nothing cloister writes says who may reach it, which is up to settings in Google Cloud that cluster.toml does not state (ADR-0070 §3)`],
]) {
  test(`cluster.toml refuses by name: ${what}`, async () => {
    await assert.rejects(parsed(change), (error) => (assert.equal(error.message.slice(error.message.indexOf("connection ")), AT + message), true));
  });
}

test("only a bundle placed cloudRun may name such a service, and each other placement is refused by its name", async () => {
  const refused = (kind, env) => `connection "rates" (from "web") env "${env}": ${LABEL} is reached as its caller's Terraform says, and "web" is placed "${kind}" for env "${env}". ` +
    "Only a bundle placed cloudRun may dial a Cloud Run service cloister does not place (ADR-0069 §1, amendment of 2027-01-02)";
  for (const kind of ["kubernetes", "knative", "microvm"]) {
    await assert.rejects(parsed(undefined, kind), (error) => (assert.ok(error.message.endsWith(refused(kind, "prod")), error.message), true));
  }
  // Compose runs what its own environment names.
  await assert.rejects(parsed((doc) => {
    doc.bundles[0].placements[1] = { env: "compose", kind: "compose" };
    prodOf(doc).env = "compose";
  }), (error) => (assert.ok(error.message.endsWith(refused("compose", "compose")), error.message), true));
});

test("two connections to one service are one edge declared twice, and to one of another region or project they are not", async () => {
  const second = (fields) => (doc) => doc.connections.push({ from: "web", name: "again", appProtocol: "art.http", targets: [{ env: "prod", cloudRun: { ...RATES, ...fields } }] });
  await assert.rejects(parsed(second({})), (error) => (assert.ok(error.message.endsWith(
    `connections "rates" and "again" (from "web") both reach ${LABEL}, port 443, in env "prod" — a duplicate edge; declare it once`,
  ), error.message), true));
  for (const fields of [{ region: "europe-west1" }, { project: "example-project" }, { name: "rates-2" }]) await parsed(second(fields));
});
