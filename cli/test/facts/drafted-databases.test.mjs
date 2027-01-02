// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What `inspect --draft` makes of a database that Cloud SQL runs (ADR-0069 §1,
// amendment of 2027-01-01): the connection of each program that dials it, the
// token that stands for its address (ADR-0078 §5), and what is left to write by
// hand where a plan does not give the whole of its name. The plans are those of
// cloud-sql-targets.test.mjs, which holds what the report says of them.
//
//   node --test cli/test/facts/drafted-databases.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "smol-toml";

import { kubernetesWorkload } from "../../lib/cluster/emit-workload.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { buildReport } from "../../lib/facts/report.mjs";
import { bundleIn, named, objectIn, objectsIn } from "../fixtures/parsed.mjs";
import { withChanges } from "../fixtures/plan-changes.mjs";

const fixture = (name) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../test/fixtures/terraform/${name}.show.json`, import.meta.url)), "utf8"));
const firstPlan = () => fixture("google-database-first-plan");
const plan = () => fixture("google-database-plan");

const RUN = "google_cloud_run_v2_service";
const INSTANCE = "google_sql_database_instance";
const PLACE = "example-project:us-central1:";

const plannedAt = (doc, address) => doc.planned_values.root_module.resources.find((r) => r.address === address).values;
const argsOf = (doc, args) => { plannedAt(doc, `${RUN}.admin`).template[0].containers[0].args = args; return doc; };

/** The draft of `doc`: its notes about databases and addresses, and its cluster.toml, read. */
function drafted(doc, options = {}) {
  const { toml, notes } = draftCluster(importFacts(doc), { env: "prod", name: "shop", ...options });
  return { toml, declares: parse(toml), notes: notes.filter((note) => !/ (?:cpu|memory) limit | the plan knows its ports only after apply|\["run\.googleapis\.com\/ingress"\]/.test(note)) };
}
const notesOf = ({ notes }, bundle) => notes.filter((note) => note.startsWith(`${bundle} → `) || note.startsWith(`"${bundle}": `));
const connectionsOf = ({ declares }, bundle) => (declares.connections ?? []).filter((c) => c.from === bundle).map((c) => structuredClone(c));
const toDatabase = (from, name, appProtocol, port) => ({ from, name, appProtocol, targets: [{ env: "prod", cloudSql: { instance: PLACE + name, port } }] });

/** What `inspect` says of `doc` held to `declares`, of each connection and of what nothing declares. */
async function held(doc, declares) {
  const { findings } = buildReport(importFacts(doc), await parseTomlToCluster(stringify(declares)), { env: "prod" });
  const edges = findings.filter((f) => f.connection).map((f) => `${f.kind} ${f.connection.from} ${f.connection.name}`);
  const others = findings.filter((f) => ["undeclared", "contradicted"].includes(f.kind)).map((f) => `${f.kind} ${f.from ?? f.value.bundle} ${f.dial?.where ?? f.value.name}`);
  return { edges, others };
}

const HOST = "${CLOISTER_CONNECTION_HOST_orders}";
const APART = (where) => `in ${where} is the host of "orders" and no port. Where the program is given the port apart, write \${CLOISTER_CONNECTION_PORT_orders} there, since each environment has its own`;

test("a database is drafted as the target of each connection to it, and its address as the connection's", async () => {
  const draft = drafted(plan());
  assert.deepEqual(connectionsOf(draft, "api"), [toDatabase("api", "orders", "art.postgres", 5432)]);
  assert.deepEqual(connectionsOf(draft, "admin"), [toDatabase("admin", "orders", "art.postgres", 5432)]);
  assert.deepEqual(connectionsOf(draft, "books"), [toDatabase("books", "ledger", "art.mysql", 3306)]);
  assert.deepEqual(connectionsOf(draft, "older"), [toDatabase("older", "orders", "art.postgres", 5432)]);
  const env = (name) => (bundleIn(draft.declares, name).external.env ?? []).map((row) => ({ ...row }));
  assert.deepEqual(env("api"), [{ name: "DB_HOST", value: HOST }, { name: "DB_PORT", value: "5432" }]);
  assert.deepEqual(env("admin"), [{ name: "DB_HOST", value: HOST }]);
  assert.deepEqual(notesOf(draft, "api"), [`"api": ${APART("env DB_HOST")}`]);
  // The text around an address that is taken from elsewhere is not known to be
  // one for every environment, so its row is its operator's to write.
  assert.deepEqual(env("books"), []);
  assert.deepEqual(notesOf(draft, "books"), [`"books": env LEDGER_DSN is not drafted: it is taken from ${INSTANCE}.ledger, which may differ by environment. The address of "ledger" in its text is \${CLOISTER_CONNECTION_ADDR_ledger} in cluster.toml`]);
  assert.match(draft.toml, /^# \$\{CLOISTER_CONNECTION_…\} stands for an address, and each environment has its own \(ADR-0078 §5\)\.$/m);
  // The plan it was made of shows each connection it has, and what it lacks is what its notes name.
  assert.deepEqual(await held(plan(), draft.declares), {
    edges: ["evidenced admin orders", "evidenced api orders", "evidenced books ledger", "evidenced older orders"],
    others: [
      "undeclared trial env INSTANCE_CONNECTION_NAME", "undeclared older annotations", "undeclared report args",
      "undeclared books LEDGER_DSN", "undeclared trial INSTANCE_CONNECTION_NAME",
    ],
  });
});

test("where a plan does not give the whole of a database's name, the note says what it lacks and what to write, and that is taken", async () => {
  const draft = drafted(firstPlan());
  const by = "referenced by configuration in env";
  const write = (name, label, instance, port) =>
    `Write it by hand: a connection named "${name}" with appProtocol = "${label}", whose target for env = "prod" has cloudSql = { instance = "${instance}", port = ${port} }, and \${CLOISTER_CONNECTION_HOST_${name}} where the program is given its host`;
  const ofOrders = `api → Cloud SQL instance "orders" of project "example-project" (${by} DB_HOST) is not drafted: these inputs do not give its region, which its connection name has. ` +
    write("orders", "art.postgres", "example-project:<its region>:orders", 5432);
  assert.deepEqual(notesOf(draft, "api"), [ofOrders, `"api": env DB_HOST is not drafted: its value is taken from ${INSTANCE}.orders, and is known only after apply`]);
  assert.deepEqual(notesOf(draft, "trial")[0],
    `trial → a Cloud SQL instance of project "example-project" whose ID these inputs do not give (${by} INSTANCE_CONNECTION_NAME) is not drafted: these inputs do not give its region and ID, which its connection name has. ` +
      write("<a name>", "art.postgres", "example-project:<its region>:<its ID>", 5432));
  assert.deepEqual(notesOf(draft, "report"), [
    `report → Cloud SQL instance "${PLACE}archive" (args) is not drafted: these inputs do not say what it runs. ${write("archive", "<its label>", `${PLACE}archive`, "<its port>")}`,
    `"report": in its args is the address of Cloud SQL instance "${PLACE}archive", which it has no drafted connection to. It stays as "prod" has it, in every environment`,
  ]);
  // One that states its region is drafted whole, and where its address goes is said.
  assert.deepEqual(connectionsOf(draft, "books"), [toDatabase("books", "ledger", "art.mysql", 3306)]);
  assert.deepEqual(notesOf(draft, "books"), [`"books": env LEDGER_DSN is not drafted: its value is taken from ${INSTANCE}.ledger, and is known only after apply. Where it has the host of "ledger", cluster.toml has \${CLOISTER_CONNECTION_HOST_ledger}`]);

  // Written as the note says, with the region filled in.
  const [, name, appProtocol, cloudSql, token] = /named "([^"]+)" with appProtocol = "([^"]+)", whose target for env = "prod" has (cloudSql = \{.*\}), and (\S+) where/.exec(ofOrders.replace("<its region>", "us-central1"));
  draft.declares.connections.push({ from: "api", name, appProtocol, targets: [{ env: "prod", ...parse(cloudSql) }] });
  bundleIn(draft.declares, "api").external.env.push({ name: "DB_HOST", value: token });
  for (const doc of [firstPlan(), plan()]) {
    const { edges, others } = await held(doc, draft.declares);
    assert.ok(edges.includes("evidenced api orders"), edges.join("\n"));
    assert.deepEqual(others.filter((line) => line.split(" ")[1] === "api"), []);
  }

  const nowhere = firstPlan();
  delete plannedAt(nowhere, `${INSTANCE}.orders`).project;
  assert.match(notesOf(drafted(nowhere), "api")[0], /^api → Cloud SQL instance "orders", whose project these inputs do not give \(.*\) is not drafted: these inputs do not give its project and region, which its connection name has\. .*instance = "<its project>:<its region>:orders"/);
});

test("with a second environment the draft says what takes the database's place there, and that is lowered", async () => {
  const draft = drafted(plan(), { local: "kind" });
  assert.deepEqual(notesOf(draft, "api"), [
    '"api": connection "orders" has no target in "kind", since Cloud SQL runs its database. Declare the one that takes its place there as a bundle, and add a target for env = "kind" that names it and its port',
    `"api": ${APART("env DB_HOST")}`,
  ]);
  const lower = async () => {
    const cluster = await parseTomlToCluster(stringify(draft.declares));
    const manifest = kubernetesWorkload(named(cluster.bundles, "api", "bundles"), { bundles: cluster.bundles, connections: cluster.connections, env: "kind", declared: cluster });
    return objectIn(objectsIn(manifest), "Deployment", "api").spec.template.spec.containers[0].env;
  };
  await assert.rejects(lower(), new Error('bundle "api" env "DB_HOST": connection "orders" has no target for env "kind"'));
  draft.declares.bundles.push({
    name: "postgres", kind: "external", tier: "cluster", external: { image: "example.com/postgres:17" },
    ports: [{ name: "sql", port: 5432, appProtocol: "art.postgres", expose: "cluster" }],
    placements: [{ env: "kind", kind: "kubernetes", manifest: "postgres.yaml" }],
  });
  for (const c of draft.declares.connections) if (c.name === "orders") c.targets.push({ env: "kind", bundle: "postgres", port: "sql" });
  assert.deepEqual(await lower(), [{ name: "DB_HOST", value: "postgres.postgres.svc.cluster.local" }, { name: "DB_PORT", value: "5432" }]);
});

test("in a text a database's address or its socket's directory is its connection's, and what is no host stays and is said", () => {
  const stays = (what) => `"admin": in its args is ${what}. It stays as "prod" has it, in every environment`;
  const named = (id) => `Cloud SQL instance "${PLACE}${id}"`;
  const nameStays = stays(`the connection name of ${named("orders")}, which is no address`);
  const inEnv = `"admin": ${APART("env DB_HOST")}`;
  const inBoth = `"admin": ${APART("its args and env DB_HOST")}`;
  for (const [arg, declares, notes] of [
    [`--dsn=host=/cloudsql/${PLACE}orders user=app`, `--dsn=host=${HOST} user=app`, [inBoth]],
    ["--dsn=host=10.20.0.3 user=app", `--dsn=host=${HOST} user=app`, [inBoth]],
    ["--dsn=app@10.20.0.3:5432/orders", "--dsn=app@${CLOISTER_CONNECTION_ADDR_orders}/orders", [inEnv]],
    ["--both=10.20.0.3:5432,10.20.0.3", "--both=${CLOISTER_CONNECTION_ADDR_orders}," + HOST, [inBoth]],
    ["--pool=10.20.0.3:6432", "--pool=10.20.0.3:6432", [stays(`the address of ${named("orders")} at port 6432, and connection "orders" is dialled at 5432`), inEnv]],
    // The socket itself, for a client that is given no directory.
    [`--socket=/cloudsql/${PLACE}orders/.s.PGSQL.5432`, `--socket=/cloudsql/${PLACE}orders/.s.PGSQL.5432`, [stays(`the path of a socket of ${named("orders")}, which is no host`), inEnv]],
    // A library that dials the database itself is given its connection name.
    [`--instance=${PLACE}orders`, `--instance=${PLACE}orders`, [nameStays, inEnv]],
    // A socket that something else than Cloud Run puts there.
    [`--dir=/data/cloudsql/${PLACE}orders`, `--dir=/data/cloudsql/${PLACE}orders`, [nameStays, inEnv]],
    // Several in one text, each by itself.
    [`--at=${PLACE}orders=/cloudsql/${PLACE}orders`, `--at=${PLACE}orders=${HOST}`, [nameStays, inBoth]],
    [`--at=/cloudsql/${PLACE}orders=${PLACE}orders`, `--at=${HOST}=${PLACE}orders`, [nameStays, inBoth]],
    [`--hosts=10.20.0.3,/cloudsql/${PLACE}orders`, `--hosts=${HOST},${HOST}`, [inBoth]],
    ["--other=10.9.9.9", "--other=10.9.9.9", [inEnv]],
  ]) {
    const draft = drafted(argsOf(plan(), [arg]));
    assert.deepEqual(bundleIn(draft.declares, "admin").external.args, [declares], arg);
    assert.deepEqual(notesOf(draft, "admin").sort(), [...notes].sort(), arg);
    assert.deepEqual(connectionsOf(draft, "admin"), [toDatabase("admin", "orders", "art.postgres", 5432)], arg);
  }
});

test("a database that runs what no label here names, and a second one of its ID, are left to write by hand", () => {
  const doc = plan();
  plannedAt(doc, `${INSTANCE}.orders`).database_version = "SQLSERVER_2022_STANDARD";
  const draft = drafted(doc);
  assert.deepEqual(connectionsOf(draft, "api"), []);
  assert.equal(notesOf(draft, "api")[0],
    `api → Cloud SQL instance "${PLACE}orders" (env DB_HOST) is not drafted: it runs SQLSERVER_2022_STANDARD, and the label of what that speaks is a vendor's. ` +
      `Write it by hand: a connection named "orders" with appProtocol = "<its label>", whose target for env = "prod" has cloudSql = { instance = "${PLACE}orders", port = <its port> }, and \${CLOISTER_CONNECTION_HOST_orders} where the program is given its host`);

  // One program, and a database of one ID in each of two projects.
  const twice = argsOf(plan(), ["--old=10.20.0.9"]);
  const resources = twice.planned_values.root_module.resources;
  const old = structuredClone(resources.find((r) => r.address === `${INSTANCE}.orders`));
  Object.assign(old, { address: `${INSTANCE}.old`, name: "old" });
  Object.assign(old.values, { project: "old-project", connection_name: "old-project:us-central1:orders", private_ip_address: "10.20.0.9" });
  resources.push(old);
  // Another program's connection to it is not this one's.
  plannedAt(twice, "google_cloud_run_v2_job.report").template[0].template[0].containers[0].args = ["--from=10.20.0.9"];
  const both = drafted(withChanges(twice));
  assert.deepEqual(connectionsOf(both, "report").map(({ targets: [{ cloudSql }] }) => cloudSql.instance), ["old-project:us-central1:orders"]);
  assert.deepEqual(connectionsOf(both, "admin"), [toDatabase("admin", "orders", "art.postgres", 5432)]);
  assert.deepEqual(notesOf(both, "admin").filter((note) => note.includes("old-project")), [
    'admin → Cloud SQL instance "old-project:us-central1:orders" (args) is not drafted: "admin" has a connection named "orders". Write it by hand: a connection named "<a name>" with appProtocol = "art.postgres", ' +
      'whose target for env = "prod" has cloudSql = { instance = "old-project:us-central1:orders", port = 5432 }, and ${CLOISTER_CONNECTION_HOST_<a name>} where the program is given its host',
    '"admin": in its args is the address of Cloud SQL instance "old-project:us-central1:orders", which it has no drafted connection to. It stays as "prod" has it, in every environment',
  ]);
});

test("where a program dials a service and a database of one name, the connection of that name is the service's", async () => {
  const doc = plan();
  Object.assign(plannedAt(doc, `${INSTANCE}.orders`), { name: "books", connection_name: `${PLACE}books` });
  const url = "https://books-abc.a.run.app";
  const unknownOf = (name) => doc.resource_changes.find((r) => r.address === `${RUN}.${name}`).change.after_unknown;
  plannedAt(doc, `${RUN}.books`).uri = url;
  delete unknownOf("books").uri;
  // The program is given the service's address after the database's.
  const envIn = ({ template: [template] }) => template.containers[0].env;
  const inPlan = (resources) => resources.find((r) => r.address === `${RUN}.api`);
  envIn(plannedAt(doc, `${RUN}.api`)).push({ name: "BOOKS_URL", value: url });
  envIn(inPlan(doc.planned_values.root_module.resources).sensitive_values).push({});
  envIn(unknownOf("api")).push({});
  envIn(inPlan(doc.configuration.root_module.resources).expressions).push({ name: { constant_value: "BOOKS_URL" }, value: { constant_value: url } });

  const draft = drafted(doc);
  assert.deepEqual(connectionsOf(draft, "api"), [{ from: "api", name: "books", appProtocol: "art.http", targets: [{ env: "prod", bundle: "books", port: "http1" }] }]);
  assert.deepEqual(structuredClone(bundleIn(draft.declares, "api").external.env), [{ name: "DB_PORT", value: "5432" }, { name: "BOOKS_URL", connection: "books" }]);
  assert.deepEqual(notesOf(draft, "api"), [
    `api → Cloud SQL instance "${PLACE}books" (env DB_HOST) is not drafted: "api" has a connection named "books". Write it by hand: a connection named "<a name>" with appProtocol = "art.postgres", ` +
      `whose target for env = "prod" has cloudSql = { instance = "${PLACE}books", port = 5432 }, and \${CLOISTER_CONNECTION_HOST_<a name>} where the program is given its host`,
    `"api": env DB_HOST is not drafted: it is taken from ${INSTANCE}.orders, which may differ by environment`,
  ]);
  await parseTomlToCluster(draft.toml);
});

test("a database that a program on Kubernetes dials is not drafted, and the note says why", () => {
  const doc = fixture("kubernetes-plan");
  const caller = doc.planned_values.root_module.resources.find((r) => r.address === "kubernetes_deployment_v1.caller");
  caller.values.spec[0].template[0].spec[0].container[0].args = ["--db=10.20.0.3:5432"];
  const orders = plan().planned_values.root_module.resources.find((r) => r.address === `${INSTANCE}.orders`);
  doc.planned_values.root_module.resources.push(orders);
  const draft = drafted(withChanges(doc));
  assert.deepEqual(notesOf(draft, "caller").filter((note) => note.includes("Cloud SQL")), [
    `caller → Cloud SQL instance "${PLACE}orders" (args) is not drafted: only a bundle placed cloudRun may dial a database Cloud SQL runs, and "caller" is placed kubernetes`,
    `"caller": in its args is the address of Cloud SQL instance "${PLACE}orders", which it has no drafted connection to. It stays as "prod" has it, in every environment`,
  ]);
});
