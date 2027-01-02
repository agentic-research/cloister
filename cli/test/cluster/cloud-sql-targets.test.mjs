// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A connection whose target is a database that Cloud SQL runs (`cloudSql`,
// ADR-0069 §1, amendment of 2027-01-01), for a system whose database is a
// container on a local cluster: what the parser accepts and refuses, what is
// written back, what the program is given on that cluster, and what `cluster
// graph` says of the edge. What `inspect` holds a plan to is in
// ../facts/cloud-sql-targets.test.mjs.
//
//   node --test cli/test/cluster/cloud-sql-targets.test.mjs
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stringify } from "smol-toml";

import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { NO_CLOUD_SQL, NO_SERVICE, cloudSqlOf, toLabel } from "../../lib/cluster/connections.mjs";
import { lowerK8s } from "../../lib/cluster/emit-k8s.mjs";
import { kubernetesWorkload } from "../../lib/cluster/emit-workload.mjs";
import { clusterGraph, renderGraph } from "../../lib/cluster/graph.mjs";
import { networkPlan } from "../../lib/cluster/http-networks.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { declaredOutput } from "../../lib/output-format.mjs";
import { named, objectIn, objectsIn } from "../fixtures/parsed.mjs";

const DATABASE = { instance: "example-project:us-central1:orders", port: 5432 };
const LABEL = 'Cloud SQL instance "example-project:us-central1:orders"';
const SERVICE = { name: "ledger", namespace: "ops", port: 5432 };

/** A bundle that Kubernetes runs on the local cluster, and `kind` in the environment "prod". */
const bundle = (name, { external = {}, kind, ports = [] }) => ({
  name, kind: "external", tier: "cluster",
  external: { image: `example.com/${name}:1`, ...external },
  ports,
  placements: [{ env: "local", kind: "kubernetes", manifest: `${name}.yaml` }, ...(kind ? [{ env: "prod", kind, ...(["kubernetes", "knative"].includes(kind) ? { manifest: `${name}-prod.yaml` } : {}) }] : [])],
});

/** The system: a program placed `kind` in "prod", and its database, a container on the local cluster and Cloud SQL's in "prod". */
const system = (kind = "cloudRun") => ({
  metadata: { name: "orders", version: "0.0.1" },
  bundles: [
    bundle("api", {
      kind,
      external: {
        ...(kind === "microvm" ? { executionMode: "microvm" } : {}),
        args: ["--dsn=app@tcp(${CLOISTER_CONNECTION_ADDR_db})/orders"],
        env: [{ name: "DB_HOST", value: "${CLOISTER_CONNECTION_HOST_db}" }, { name: "DB_PORT", value: "${CLOISTER_CONNECTION_PORT_db}" }],
      },
    }),
    bundle("postgres", { ports: [{ name: "sql", port: 5432, appProtocol: "art.postgres", expose: "cluster" }] }),
  ],
  connections: [{
    from: "api", name: "db", appProtocol: "art.postgres",
    targets: [{ env: "local", bundle: "postgres", port: "sql" }, { env: "prod", cloudSql: { ...DATABASE } }],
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

test("a target that names a database is parsed as one, with no bundle and no port name", async () => {
  const { connections } = await parsed();
  const cloudRun = { name: "", region: "", project: "" };
  assert.deepEqual(connections, [{
    from: "api", name: "db", appProtocol: "art.postgres", minStrength: "",
    targets: [
      { env: "local", bundle: "postgres", port: "sql", kubernetesService: NO_SERVICE, cloudSql: NO_CLOUD_SQL, cloudRun },
      { env: "prod", bundle: "", port: "", kubernetesService: NO_SERVICE, cloudSql: DATABASE, cloudRun },
    ],
  }]);
  assert.deepEqual(connections[0].targets.map(cloudSqlOf), [NO_CLOUD_SQL, DATABASE]);
});

test("it is written back as a table of its own, and a target of another kind writes none", async () => {
  const cluster = await parsed();
  const written = clusterToToml(cluster);
  assert.equal(written.split("cloudSql").length - 1, 1, written);
  assert.match(written, /\n\[\[connections\.targets\]\]\nenv = "prod"\n\n\[connections\.targets\.cloudSql\]\ninstance = "example-project:us-central1:orders"\nport = 5432\n/);
  assert.deepEqual(await parseTomlToCluster(written), cluster);
});

test("on the local cluster the program is given the container's address, in the one text it has for both", async () => {
  const cluster = await parsed();
  const api = named(cluster.bundles, "api", "bundles");
  const deployment = objectIn(objectsIn(kubernetesWorkload(api, { bundles: cluster.bundles, connections: cluster.connections, env: "local", declared: cluster })), "Deployment", "api");
  const [container] = deployment.spec.template.spec.containers;
  assert.deepEqual(container.env, [{ name: "DB_HOST", value: "postgres.postgres.svc.cluster.local" }, { name: "DB_PORT", value: "5432" }]);
  assert.deepEqual(container.args, ["--dsn=app@tcp(postgres.postgres.svc.cluster.local:5432)/orders"]);
});

test("cluster graph shows the edge as none, to a database with no tier, and says why", async () => {
  const cluster = await parsed();
  const graph = clusterGraph(cluster, "prod");
  assert.deepEqual(graph.edges.map((e) => [e.from, e.to, e.role, e.strength, e.service, e.cloudSql]), [["api", "", "unplaced", "none", NO_SERVICE, DATABASE]]);
  assert.equal(renderGraph(graph).split("\n\n")[1], [
    `api → ${LABEL}, port 5432   [none]   connection "db"`,
    "  role:    unplaced, to what cloister does not place, which has no tier",
    `  carried: cloudRun → ${LABEL}, port 5432, at the address its caller's Terraform gives`,
    `  held by: ${LABEL} is no bundle, so nothing cloister writes says who may reach it, which is up to settings in Google Cloud that cluster.toml does not state`,
  ].join("\n"));
  // The JSON every consumer reads: `to` is empty, and `cloudSql` names it. An
  // edge to a bundle carries an empty one.
  const edgeIn = async (env) => (await declaredOutput("Graph", clusterGraph(cluster, env))).edges[0];
  assert.deepEqual([(await edgeIn("prod")).to, (await edgeIn("prod")).cloudSql], ["", DATABASE]);
  assert.deepEqual([(await edgeIn("local")).to, (await edgeIn("local")).cloudSql], ["postgres", NO_CLOUD_SQL]);
  assert.deepEqual([toLabel(await edgeIn("prod")), toLabel(await edgeIn("local"))], [`${LABEL}, port 5432`, "postgres"]);
});

test("cluster k8s writes the bundles of that environment which Kubernetes runs, beside one that dials the database", async () => {
  const cluster = await parsed((doc) => doc.bundles.push(bundle("web", { kind: "kubernetes" })));
  const web = named(cluster.bundles, "web", "bundles");
  const manifest = kubernetesWorkload(web, { bundles: cluster.bundles, connections: cluster.connections, env: "prod", declared: cluster });
  const { files } = lowerK8s({ cluster, env: "prod", readManifest: (path) => (assert.equal(path, "web-prod.yaml"), manifest) });
  assert.deepEqual([...new Set(files.filter(({ path }) => path.includes("/")).map(({ path }) => path.split("/")[0]))], ["web"]);
  for (const { path, content } of files) assert.ok(!content.includes(DATABASE.instance), path);
});

test("compose leaves out a target that is no bundle, in an environment of its own name too", async () => {
  // Another placement runs the program there, and this target is its to dial.
  for (const [kind, manifest, named] of [["cloudRun", {}, { cloudSql: DATABASE }], ["kubernetes", { manifest: "api-compose.yaml" }, { kubernetesService: SERVICE }]]) {
    const cluster = await parsed((doc) => {
      doc.bundles[0].placements[1] = { env: "compose", kind, ...manifest };
      doc.connections[0].targets[1] = { env: "compose", ...named };
    });
    assert.deepEqual(networkPlan(cluster).edges, [], kind);
  }
});

test("a connection name has a project, a region and an ID, and a project's own ID may hold a domain's", async () => {
  for (const instance of ["p:r:i", "example-project:europe-west1:orders-2", "example.com:shop:us-central1:orders"]) {
    const { connections } = await parsed((doc) => { prodOf(doc).cloudSql.instance = instance; });
    assert.equal(connections[0].targets[1].cloudSql.instance, instance);
  }
});

test("the connection speaks a database's wire: MySQL's, PostgreSQL's, or a vendor's label", async () => {
  for (const appProtocol of ["art.mysql", "art.postgres", "x-example-tds"]) {
    await parsed((doc) => {
      connectionOf(doc).appProtocol = appProtocol;
      doc.bundles[1].ports[0].appProtocol = appProtocol;
    });
  }
});

/** The target's own fields, in place of or beside the database's. */
const target = (fields) => (doc) => Object.assign(prodOf(doc), fields);
const instance = (name) => target({ cloudSql: { instance: name, port: 5432 } });
const port = (number) => target({ cloudSql: { instance: DATABASE.instance, port: number } });
const ONE_OF_THEM = "A target is a bundle's port, a Service cloister does not place (kubernetesService), a database Cloud SQL runs (cloudSql) or a Cloud Run service cloister does not place (cloudRun), and exactly one of them";
const AT = 'connection "db" (from "api") env "prod": ';
const notAName = (name, why) => `cloudSql instance "${name}" ${why}. It is the instance's connection name, <project>:<region>:<instance>`;
const THREE = "is not a project, a region and an instance, with a colon between each two";

for (const [what, change, message] of [
  ["a bundle's port and a database in one target", target({ bundle: "postgres", port: "sql" }), `the target names bundle "postgres" and port "sql" as well as a cloudSql. ${ONE_OF_THEM}`],
  ["a port's name beside a database", target({ port: "sql" }), `the target names bundle "" and port "sql" as well as a cloudSql. ${ONE_OF_THEM}`],
  ["a Service and a database in one target", target({ kubernetesService: SERVICE }), `the target names a kubernetesService as well as a cloudSql. ${ONE_OF_THEM}`],
  ["all three in one target", target({ bundle: "postgres", port: "sql", kubernetesService: SERVICE }), `the target names bundle "postgres" and port "sql" as well as a kubernetesService as well as a cloudSql. ${ONE_OF_THEM}`],
  ["a database with a port and no name", instance(""), notAName("", "is empty")],
  ["an instance's ID alone", instance("orders"), notAName("orders", THREE)],
  ["a name with no region", instance("example-project:orders"), notAName("example-project:orders", THREE)],
  ["a name whose region is empty", instance("example-project::orders"), notAName("example-project::orders", THREE)],
  ["a capital letter", instance("example-project:us-central1:Orders"), notAName("example-project:us-central1:Orders", 'contains "O" (allowed: a-z, 0-9, hyphen)')],
  ["a dot in the region", instance("example-project:us.central1:orders"), notAName("example-project:us.central1:orders", 'contains "." (allowed: a-z, 0-9, hyphen)')],
  ["an ID that starts with a digit", instance("example-project:us-central1:2-orders"), notAName("example-project:us-central1:2-orders", 'gives the instance an ID that starts with "2", not a letter')],
  ["a database with a name and no port", port(0), "cloudSql port must be 1-65535, the port a caller dials (got 0)"],
  ["a port past 65535", port(65536), "cloudSql port must be 1-65535, the port a caller dials (got 65536)"],
  ["a wire no database speaks", (doc) => { connectionOf(doc).appProtocol = "art.http"; doc.bundles[1].ports[0].appProtocol = "art.http"; },
    `the connection speaks "art.http", and ${LABEL} is a database. Cloud SQL runs MySQL (art.mysql), PostgreSQL (art.postgres) and SQL Server, whose wire has an x-<vendor>-<protocol> label (ADR-0030 §A4)`],
  ["a minStrength above none", (doc) => { connectionOf(doc).minStrength = "policy"; },
    `minStrength "policy" is not met — the edge's strength is "none": ${LABEL} is no bundle, so nothing cloister writes says who may reach it, which is up to settings in Google Cloud that cluster.toml does not state (ADR-0070 §3)`],
]) {
  test(`cluster.toml refuses by name: ${what}`, async () => {
    await assert.rejects(parsed(change), (error) => (assert.equal(error.message.slice(error.message.indexOf("connection ")), AT + message), true));
  });
}

test("only a bundle placed cloudRun may name a database, and each other placement is refused by its name", async () => {
  for (const kind of ["kubernetes", "knative", "microvm"]) {
    await assert.rejects(parsed(undefined, kind), (error) => (assert.ok(error.message.endsWith(
      `${AT}${LABEL} is reached as its caller's Terraform says, and "api" is placed "${kind}" for env "prod". ` +
        "Only a bundle placed cloudRun may dial a database Cloud SQL runs (ADR-0069 §1, amendment of 2027-01-01)",
    ), error.message), true));
  }
  // Compose runs what its own environment names.
  await assert.rejects(parsed((doc) => {
    doc.bundles[0].placements[1] = { env: "compose", kind: "compose" };
    prodOf(doc).env = "compose";
  }), /is reached as its caller's Terraform says, and "api" is placed "compose" for env "compose"\. Only a bundle placed cloudRun may dial a database Cloud SQL runs/);
});

test("a target that names nothing is told each thing it may name", async () => {
  await assert.rejects(parsed((doc) => { delete prodOf(doc).cloudSql; }),
    /env "prod": the target names no bundle\. Name a bundle and its port, a Service cloister does not place \(kubernetesService\), a database Cloud SQL runs \(cloudSql\) or a Cloud Run service cloister does not place \(cloudRun\)/);
});

test("two connections to one port of a database are one edge declared twice, and to another port they are not", async () => {
  const second = (number) => (doc) => doc.connections.push({ from: "api", name: "again", appProtocol: "art.postgres", targets: [{ env: "prod", cloudSql: { ...DATABASE, port: number } }] });
  await assert.rejects(parsed(second(5432)), /connections "db" and "again" \(from "api"\) both reach Cloud SQL instance "example-project:us-central1:orders", port 5432, in env "prod" — a duplicate edge; declare it once/);
  await parsed(second(6432));
});
