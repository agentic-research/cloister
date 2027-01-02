// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `inspect` and a connection whose target is a database that Cloud SQL runs
// (`cloudSql`, ADR-0069 §1, amendment of 2027-01-01). Both plans are of one
// configuration, test/fixtures/terraform/google-database.tf: the first one,
// when none of its databases is made, and one after two of them were. What the
// parser takes of such a target is in ../cluster/cloud-sql-targets.test.mjs,
// and what a draft makes of these plans in drafted-databases.test.mjs.
//
//   node --test cli/test/facts/cloud-sql-targets.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stringify } from "smol-toml";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { GOOGLE_MAPPING } from "../../lib/facts/cloudflare.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { declaredReport } from "../../lib/facts/report-json.mjs";
import { buildReport, renderReport } from "../../lib/facts/report.mjs";
import { validateMapping } from "../../lib/facts/validate.mjs";
import { bundleIn, named } from "../fixtures/parsed.mjs";
import { withChanges } from "../fixtures/plan-changes.mjs";

const jsonIn = (rel) => JSON.parse(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8"));
const firstPlan = () => jsonIn("../../../test/fixtures/terraform/google-database-first-plan.show.json");
const plan = () => jsonIn("../../../test/fixtures/terraform/google-database-plan.show.json");

const RUN = "google_cloud_run_v2_service";
const INSTANCE = "google_sql_database_instance";
const PLACE = "example-project:us-central1:";

const program = (name, external = {}, more = {}) => ({
  name, kind: "external", tier: "cluster",
  external: { image: `example.com/${name}:1`, ...external },
  ports: [{ name: "http1", port: 8080, appProtocol: "art.http", expose: "cluster" }],
  placements: [{ env: "prod", kind: "cloudRun" }],
  ...more,
});
const reaches = (from, id, { name = "db", appProtocol = "art.postgres", port = 5432 } = {}) => ({
  from, name, appProtocol, targets: [{ env: "prod", cloudSql: { instance: PLACE + id, port } }],
});
const DB_HOST = { name: "DB_HOST", value: "${CLOISTER_CONNECTION_HOST_db}" };
const DB_PORT = { name: "DB_PORT", value: "${CLOISTER_CONNECTION_PORT_db}" };

/** What cluster.toml declares of the configuration: a connection for each way one of its programs is given a database. */
const system = () => ({
  metadata: { name: "shop", version: "0.0.1" },
  bundles: [
    program("api", { env: [DB_HOST, DB_PORT] }),
    program("admin", { args: ["--listen=8080"], env: [DB_HOST] }),
    program("books", { env: [{ name: "LEDGER_DSN", value: "app@tcp(${CLOISTER_CONNECTION_ADDR_db})/books" }] }),
    program("trial"),
    program("report", { runs: "job", args: ["--from=host=${CLOISTER_CONNECTION_HOST_db} user=report"] }, { ports: [] }),
    program("older"),
  ],
  connections: [
    reaches("api", "orders"), reaches("admin", "orders"), reaches("books", "ledger", { appProtocol: "art.mysql", port: 3306 }),
    reaches("trial", "scratch-1"), reaches("report", "archive"), reaches("older", "orders"), reaches("older", "archive", { name: "archive" }),
  ],
});
const connectionOf = (doc, from, name = "db") => named(doc.connections.filter((c) => c.from === from), name, `connections of "${from}"`);
const targetOf = (doc, from) => connectionOf(doc, from).targets[0];

/** The report on `doc`, held to the system, `change`d first, in "prod" unless `options` say otherwise. */
async function reportOf(doc, change = () => {}, options = { env: "prod" }) {
  const declares = system();
  change(declares);
  return buildReport(importFacts(doc), await parseTomlToCluster(stringify(declares)), options);
}

/** What the report prints of `bundle`'s connections, of what else it dials and of what it is started with, each line with single spaces. */
const said = (report, bundle) => renderReport(report).split("\nFindings:\n")[1].split("\n")
  .map((line) => line.trim().replace(/ +/g, " "))
  .filter((line) => line.split(" ")[1] === bundle && !/port "http1" expose = /.test(line));

const edge = (from, id, { name = "db", port = 5432 } = {}) => `${from} → Cloud SQL instance "${PLACE}${id}", port ${port} (connection "${name}", env prod)`;
const asDeclared = (bundle, ...starts) => `evidenced ${bundle} in env prod, as declared: placement, runs, image (by reference: no digest), command, ${starts.map((name) => `env "${name}", `).join("")}port "http1" (the provider's default)`;

/** The planned values of the resource at `address`, and the first container of a Cloud Run service's. */
const plannedAt = (doc, address) => doc.planned_values.root_module.resources.find((r) => r.address === address);
const containerAt = (doc, name) => plannedAt(doc, `${RUN}.${name}`).values.template[0].containers[0];
/** The plan, with `text` in place of what the plan gives variable `name` of service `service`, written there as a constant. */
function planWith(service, name, text, doc = plan()) {
  const at = containerAt(doc, service).env.findIndex((row) => row.name === name);
  containerAt(doc, service).env[at].value = text;
  const written = doc.configuration.root_module.resources.find((r) => r.address === `${RUN}.${service}`);
  written.expressions.template[0].containers[0].env[at] = { name: { constant_value: name }, value: { constant_value: text } };
  const { after_unknown: unknown } = doc.resource_changes.find((r) => r.address === `${RUN}.${service}`).change;
  delete unknown.template[0].containers[0].env[at].value;
  return doc;
}

test("each way a program is given a database shows its connection, and what it is started with is as declared", async () => {
  const report = await reportOf(plan());
  // At its address; at its socket, by the text and by the volume; inside a
  // longer text, with the port; by the text of a name no resource here has;
  // and in the annotation that the older API reads, which names two.
  assert.deepEqual(said(report, "api"), [`evidenced ${edge("api", "orders")}: env DB_HOST`, asDeclared("api", "DB_HOST", "DB_PORT")]);
  assert.deepEqual(said(report, "admin"), [`evidenced ${edge("admin", "orders")}: env DB_HOST`, asDeclared("admin", "DB_HOST")]);
  assert.deepEqual(said(report, "books"), [`evidenced ${edge("books", "ledger", { port: 3306 })}: env LEDGER_DSN`, asDeclared("books", "LEDGER_DSN")]);
  assert.deepEqual(said(report, "report"), [`evidenced ${edge("report", "archive")}: args`, asDeclared("report").replace(/, port .*$/, "")]);
  assert.deepEqual(said(report, "older"), [
    `evidenced ${edge("older", "orders")}: annotations`, `evidenced ${edge("older", "archive", { name: "archive" })}: annotations`, asDeclared("older"),
  ]);
  // What holds a database's address is said of the variable, and not the address.
  const matched = report.findings.find((f) => f.value?.bundle === "api" && f.value.name === "DB_HOST").matched;
  assert.equal(matched, `the same text, and the host of Cloud SQL instance "${PLACE}orders" for connection "db"`);
  assert.ok(!renderReport(report).includes("10.20.0."), "an address is printed");
});

test("a plan of databases that are not made yet shows them by what its configuration refers to", async () => {
  const report = await reportOf(firstPlan());
  const later = (bundle, name, instance) => `unknown ${bundle} env "${name}" in env prod: its value is taken from ${INSTANCE}.${instance}, and is known only after apply`;
  assert.deepEqual(said(report, "api"), [`evidenced ${edge("api", "orders")}: referenced by configuration in env DB_HOST`, asDeclared("api", "DB_PORT"), later("api", "DB_HOST", "orders")]);
  assert.deepEqual(said(report, "admin"), [`evidenced ${edge("admin", "orders")}: referenced by configuration in env DB_HOST`, asDeclared("admin"), later("admin", "DB_HOST", "orders")]);
  assert.deepEqual(said(report, "books"), [`evidenced ${edge("books", "ledger", { port: 3306 })}: referenced by configuration in env LEDGER_DSN`, asDeclared("books"), later("books", "LEDGER_DSN", "ledger")]);
  assert.deepEqual(said(report, "report"), [`evidenced ${edge("report", "archive")}: args`, asDeclared("report").replace(/, port .*$/, "")]);
  // The annotation is one text, unknown until the one name in it is: of the
  // other, which the configuration writes there, the plan says nothing.
  assert.deepEqual(said(report, "older"), [
    `evidenced ${edge("older", "orders")}: referenced by configuration in annotations`,
    `unknown ${edge("older", "archive", { name: "archive" })}: nothing "older" is started with names Cloud SQL instance "${PLACE}archive" in these inputs; its list of Cloud SQL instances is known only after apply and was not read`,
    asDeclared("older"),
  ]);
});

test("a database whose ID a plan does not give may be the declared one, where its project is the declared one's", async () => {
  // It may be another of these inputs too, and is listed beside them.
  const { sections } = await reportOf(firstPlan());
  assert.deepEqual(named(sections.map((s) => ({ ...s, name: s.title })), "Databases").resources.map((r) => r.instance.id), ["ledger", "orders", ""]);
  const how = '"trial" dials a Cloud SQL instance of project "example-project" whose ID these inputs do not give (referenced by configuration in env INSTANCE_CONNECTION_NAME)';
  const unset = 'undeclared trial env "INSTANCE_CONNECTION_NAME" in env prod: the workload sets it, and the bundle declares no such variable';
  // One whose region is given, and whose ID is not, has no connection name either.
  const placed = firstPlan();
  plannedAt(placed, `${INSTANCE}.scratch`).values.region = "us-central1";
  delete placed.resource_changes.find((r) => r.address === `${INSTANCE}.scratch`).change.after_unknown.region;
  for (const doc of [plan(), firstPlan(), placed]) {
    assert.deepEqual(said(await reportOf(doc), "trial"), [`unknown ${edge("trial", "scratch-1")}: ${how}, which may be this one`, asDeclared("trial"), unset]);
    // Another project's it can't be.
    const elsewhere = await reportOf(doc, (d) => { targetOf(d, "trial").cloudSql.instance = "other-project:us-central1:scratch-1"; });
    assert.deepEqual(said(elsewhere, "trial"), [
      `unknown ${edge("trial", "scratch-1").replace("example-project", "other-project")}: nothing "trial" is started with names Cloud SQL instance "other-project:us-central1:scratch-1" in these inputs; its env is known only after apply and was not read`,
      `undeclared trial dials a Cloud SQL instance of project "example-project" whose ID these inputs do not give (Databases; referenced by configuration in env INSTANCE_CONNECTION_NAME), and cluster.toml declares no such connection`,
      asDeclared("trial"), unset,
    ]);
  }
  // Beside a dial to the declared one, it is another.
  const both = plan();
  containerAt(both, "trial").args = [`--db=/cloudsql/${PLACE}scratch-1`];
  assert.deepEqual(said(await reportOf(both), "trial").slice(0, 2), [
    `evidenced ${edge("trial", "scratch-1")}: args`,
    `undeclared trial dials a Cloud SQL instance of project "example-project" whose ID these inputs do not give (Databases; referenced by configuration in env INSTANCE_CONNECTION_NAME), and cluster.toml declares no such connection`,
  ]);
  // A provider that does not say which project it works in gives a plan none.
  const nowhere = firstPlan();
  delete plannedAt(nowhere, `${INSTANCE}.orders`).values.project;
  assert.equal(said(await reportOf(nowhere), "api")[0],
    `unknown ${edge("api", "orders")}: "api" dials Cloud SQL instance "orders", whose project these inputs do not give (referenced by configuration in env DB_HOST), which may be this one`);
  // Nor is the address of such a one held to be, or not to be, the declared one's.
  const made = plan();
  delete plannedAt(made, `${INSTANCE}.orders`).values.project;
  assert.deepEqual(said(await reportOf(made), "api"), [
    `unknown ${edge("api", "orders")}: "api" dials Cloud SQL instance "orders", whose project these inputs do not give (env DB_HOST), which may be this one`,
    asDeclared("api", "DB_PORT"),
    `unknown api env "DB_HOST" in env prod: these inputs do not show whether what it is given for connection "db" is the address of Cloud SQL instance "${PLACE}orders", which that connection reaches in "prod"`,
  ]);
});

test("a project's ID may hold a domain's, with a colon after it", async () => {
  const whole = "example.com:shop:us-central1:orders";
  for (const host of ["10.20.0.3", `/cloudsql/${whole}`]) {
    const doc = planWith("api", "DB_HOST", host);
    plannedAt(doc, `${INSTANCE}.orders`).values.project = "example.com:shop";
    assert.deepEqual(said(await reportOf(doc, (d) => { targetOf(d, "api").cloudSql.instance = whole; }), "api"), [
      `evidenced ${edge("api", "orders").replace("example-project", "example.com:shop")}: env DB_HOST`, asDeclared("api", "DB_HOST", "DB_PORT"),
    ], host);
  }
});

test("with no environment named, a database that no connection reaches is undeclared wherever its caller is placed", async () => {
  const report = await reportOf(plan(), (d) => {
    bundleIn(d, "api").placements = [{ env: "prod", kind: "kubernetes", manifest: "api.yaml" }];
    d.connections = d.connections.filter((c) => c.from !== "api");
    bundleIn(d, "api").external.env = [];
  }, {});
  assert.deepEqual(said(report, "api"), [`undeclared api dials Cloud SQL instance "${PLACE}orders" (Databases; env DB_HOST), and cluster.toml declares no such connection`]);
});

/** A declaration that differs from the plan, and what is said of the bundle it is about. */
const GIVEN = 'it is given the address of Cloud SQL instance "example-project:us-central1:orders" for connection "db", which reaches';
for (const [what, change, lines] of [
  ["another instance", (d) => { targetOf(d, "api").cloudSql.instance = `${PLACE}other`; }, [
    `unknown ${edge("api", "other")}: nothing "api" is started with names Cloud SQL instance "${PLACE}other" in these inputs`,
    `undeclared api dials Cloud SQL instance "${PLACE}orders" (Databases; env DB_HOST), and cluster.toml declares no such connection`,
    asDeclared("api", "DB_PORT"),
    `contradicted api env "DB_HOST" in env prod: ${GIVEN} Cloud SQL instance "${PLACE}other" in "prod"`,
  ]],
  ["another region", (d) => { targetOf(d, "api").cloudSql.instance = "example-project:us-east1:orders"; }, [
    `unknown ${edge("api", "orders").replace("us-central1", "us-east1")}: nothing "api" is started with names Cloud SQL instance "example-project:us-east1:orders" in these inputs`,
    `undeclared api dials Cloud SQL instance "${PLACE}orders" (Databases; env DB_HOST), and cluster.toml declares no such connection`,
    asDeclared("api", "DB_PORT"),
    `contradicted api env "DB_HOST" in env prod: ${GIVEN} Cloud SQL instance "example-project:us-east1:orders" in "prod"`,
  ]],
  ["another port", (d) => { targetOf(d, "api").cloudSql.port = 6432; }, [
    `evidenced ${edge("api", "orders", { port: 6432 })}: env DB_HOST`,
    asDeclared("api", "DB_HOST"),
    `contradicted api env "DB_PORT" in env prod: it is given port 5432 for connection "db", which reaches port 6432 of Cloud SQL instance "${PLACE}orders" in "prod"`,
  ]],
  ["no connection", (d) => { d.connections = d.connections.filter((c) => c.from !== "api"); bundleIn(d, "api").external.env = []; }, [
    `undeclared api dials Cloud SQL instance "${PLACE}orders" (Databases; env DB_HOST), and cluster.toml declares no such connection`,
    asDeclared("api"),
    'undeclared api env "DB_HOST" in env prod: the workload sets it, and the bundle declares no such variable',
    'undeclared api env "DB_PORT" in env prod: the workload sets it, and the bundle declares no such variable',
  ]],
  ["a bundle in the database's place", (d) => {
    d.bundles.push(program("postgres", {}, { ports: [{ name: "sql", port: 5432, appProtocol: "art.postgres", expose: "cluster" }] }));
    connectionOf(d, "api").targets = [{ env: "prod", bundle: "postgres", port: "sql" }];
  }, [
    'unknown api → postgres (connection "db", env prod): no workload named "postgres" in these inputs',
    `undeclared api dials Cloud SQL instance "${PLACE}orders" (Databases; env DB_HOST), and cluster.toml declares no such connection`,
    asDeclared("api", "DB_PORT"),
    `contradicted api env "DB_HOST" in env prod: ${GIVEN} "postgres" in "prod"`,
  ]],
  ["the bundle on Kubernetes, which has no way to declare it yet", (d) => {
    bundleIn(d, "api").placements = [{ env: "prod", kind: "kubernetes", manifest: "api.yaml" }];
    d.connections = d.connections.filter((c) => c.from !== "api");
    bundleIn(d, "api").external.env = [];
  }, [
    `undeclared api dials Cloud SQL instance "${PLACE}orders" (Databases; env DB_HOST), and cluster.toml has no way to declare it yet: only a bundle placed cloudRun may dial a database Cloud SQL runs, and "api" is placed kubernetes in "prod"`,
    'contradicted api placement in env prod: its "prod" placement row says kubernetes, and the inputs describe a cloudRun workload (Cloud Run services)',
    asDeclared("api").replace("placement, ", ""),
    'undeclared api env "DB_HOST" in env prod: the workload sets it, and the bundle declares no such variable',
    'undeclared api env "DB_PORT" in env prod: the workload sets it, and the bundle declares no such variable',
  ]],
]) {
  test(`where cluster.toml declares ${what}, each thing that differs is told by its name`, async () => {
    assert.deepEqual(said(await reportOf(plan(), change), "api"), lines);
  });
}

test("a region is compared where a plan gives it: an ID identifies an instance in its project", async () => {
  const elsewhere = (from) => (d) => { targetOf(d, from).cloudSql.instance = targetOf(d, from).cloudSql.instance.replace("us-central1", "us-east1"); };
  // The first plan does not say where "orders" goes, and does of "ledger".
  assert.equal(said(await reportOf(firstPlan(), elsewhere("api")), "api")[0], `evidenced ${edge("api", "orders").replace("us-central1", "us-east1")}: referenced by configuration in env DB_HOST`);
  assert.equal(said(await reportOf(firstPlan(), elsewhere("books")), "books")[1],
    `undeclared books dials Cloud SQL instance "${PLACE}ledger" (Databases; referenced by configuration in env LEDGER_DSN), and cluster.toml declares no such connection`);
});

test("a text is the database's by its socket's directory, whatever stands after it, or by an address of it", async () => {
  const held = async (doc, text) => {
    const report = await reportOf(doc, (d) => { named(bundleIn(d, "api").external.env, "DB_HOST").value = text; });
    const { kind, matched, reason } = report.findings.find((f) => f.value?.bundle === "api" && f.value.name === "DB_HOST");
    return [said(report, "api")[0], kind, matched ?? reason];
  };
  const host = `the same text, and the host of Cloud SQL instance "${PLACE}orders" for connection "db"`;
  const evidenced = `evidenced ${edge("api", "orders")}: env DB_HOST`;
  const TOKEN = "${CLOISTER_CONNECTION_HOST_db}";
  for (const [text, declares] of [
    [`/cloudsql/${PLACE}orders`, TOKEN],
    [`/cloudsql/${PLACE}orders/.s.PGSQL.5432`, `${TOKEN}/.s.PGSQL.5432`],
    [`postgresql://app@localhost/orders?host=/cloudsql/${PLACE}orders`, `postgresql://app@localhost/orders?host=${TOKEN}`],
  ]) assert.deepEqual(await held(planWith("api", "DB_HOST", text), declares), [evidenced, "evidenced", host], text);
  // Each address of it is one: public, private, and its DNS name.
  for (const [field, address] of [["public_ip_address", "203.0.113.7"], ["dns_name", "orders.example.internal"]]) {
    const doc = planWith("api", "DB_HOST", address);
    plannedAt(doc, `${INSTANCE}.orders`).values[field] = address;
    assert.deepEqual(await held(doc, TOKEN), [evidenced, "evidenced", host], field);
  }
});

test("an address that these inputs do not show to be the database's is not taken for it, and another's is told", async () => {
  const held = async (doc) => said(await reportOf(doc), "api").filter((line) => !line.startsWith("evidenced api in env"));
  const unshown = `unknown api env "DB_HOST" in env prod: these inputs do not show whether what it is given for connection "db" is the address of Cloud SQL instance "${PLACE}orders", which that connection reaches in "prod"`;
  const unseen = `unknown ${edge("api", "orders")}: nothing "api" is started with names Cloud SQL instance "${PLACE}orders" in these inputs`;
  assert.deepEqual(await held(planWith("api", "DB_HOST", "10.9.9.9")), [unseen, unshown]);
  // Two networks may give one private address to an instance each.
  const both = planWith("api", "DB_HOST", "10.20.0.3");
  plannedAt(both, `${INSTANCE}.ledger`).values.private_ip_address = "10.20.0.3";
  assert.deepEqual(await held(both), [unseen, unshown]);
  // What starts as the directory of a socket and holds no connection name.
  assert.deepEqual(await held(planWith("api", "DB_HOST", "/cloudsql/orders")), [unseen, unshown]);
  assert.deepEqual(await held(planWith("api", "DB_HOST", `/cloudsql/${PLACE}archive`)), [
    unseen,
    `undeclared api dials Cloud SQL instance "${PLACE}archive" (env DB_HOST), and cluster.toml declares no such connection`,
    `contradicted api env "DB_HOST" in env prod: it is given the address of Cloud SQL instance "${PLACE}archive" for connection "db", which reaches Cloud SQL instance "${PLACE}orders" in "prod"`,
  ]);
  // A workload's address, for a connection to a database.
  const workload = planWith("api", "DB_HOST", "books-abc.a.run.app");
  plannedAt(workload, `${RUN}.books`).values.uri = "https://books-abc.a.run.app";
  delete workload.resource_changes.find((r) => r.address === `${RUN}.books`).change.after_unknown.uri;
  assert.equal((await held(workload)).at(-1), `contradicted api env "DB_HOST" in env prod: it is given the address of "books" for connection "db", which reaches Cloud SQL instance "${PLACE}orders" in "prod"`);
});

test("a connection name that stands by itself is a database's where the inputs or cluster.toml have that name, and a part of a longer one is not", async () => {
  const given = async (text, change) => said(await reportOf(planWith("trial", "INSTANCE_CONNECTION_NAME", text), change), "trial")[0];
  const toArchive = (d) => { targetOf(d, "trial").cloudSql.instance = `${PLACE}archive`; };
  const unseen = (id) => `unknown ${edge("trial", id)}: nothing "trial" is started with names Cloud SQL instance "${PLACE}${id}" in these inputs`;
  // "orders" is a resource here, "archive" one that cluster.toml alone names.
  assert.equal(await given(`${PLACE}orders`, (d) => { targetOf(d, "trial").cloudSql.instance = `${PLACE}orders`; }), `evidenced ${edge("trial", "orders")}: env INSTANCE_CONNECTION_NAME`);
  assert.equal(await given(`${PLACE}archive`, toArchive), `evidenced ${edge("trial", "archive")}: env INSTANCE_CONNECTION_NAME`);
  for (const text of [`--instances=${PLACE}archive,${PLACE}orders`, `--instances=${PLACE}archive-2,${PLACE}archive`]) {
    assert.equal(await given(text, toArchive), `evidenced ${edge("trial", "archive")}: env INSTANCE_CONNECTION_NAME`, text);
  }
  for (const text of [`${PLACE}archive-2`, `my-${PLACE}archive`, `x:${PLACE}archive`, `${PLACE}archive.old`]) assert.equal(await given(text, toArchive), unseen("archive"), text);
  // One of the inputs' that cluster.toml does not name.
  const spare = planWith("trial", "INSTANCE_CONNECTION_NAME", `${PLACE}spare`);
  plannedAt(spare, `${INSTANCE}.ledger`).values.name = "spare";
  assert.equal(said(await reportOf(spare), "trial")[1], `undeclared trial dials Cloud SQL instance "${PLACE}spare" (Databases; env INSTANCE_CONNECTION_NAME), and cluster.toml declares no such connection`);
  // Text of that form that nothing here knows is not read as one.
  assert.equal(await given("a:b:c"), unseen("scratch-1"));
});

test("what an instance runs is held to the connection's wire, whether or not the inputs show who dials it", async () => {
  const wire = (from, appProtocol) => (d) => { connectionOf(d, from).appProtocol = appProtocol; };
  const runs = (version, appProtocol) => `contradicted ${edge("api", "orders")}: the instance runs ${version}, which does not speak ${appProtocol}`;
  assert.equal(said(await reportOf(plan(), wire("api", "art.mysql")), "api")[0], runs("POSTGRES_17", "art.mysql"));
  const unread = planWith("api", "DB_HOST", "10.9.9.9");
  assert.equal(said(await reportOf(unread, wire("api", "art.mysql")), "api")[0], runs("POSTGRES_17", "art.mysql"));
  const running = (version) => {
    const doc = plan();
    const { values } = plannedAt(doc, `${INSTANCE}.orders`);
    if (version === null) delete values.database_version;
    else values.database_version = version;
    return doc;
  };
  const evidenced = `evidenced ${edge("api", "orders")}: env DB_HOST`;
  assert.equal(said(await reportOf(running("MYSQL_8_4"), wire("api", "art.mysql")), "api")[0], evidenced);
  // Its mapping names no wire of SQL Server's, and a vendor's label is the
  // vendor's to hold.
  assert.equal(said(await reportOf(running("SQLSERVER_2022_STANDARD")), "api")[0], runs("SQLSERVER_2022_STANDARD", "art.postgres"));
  assert.equal(said(await reportOf(running("SQLSERVER_2022_STANDARD"), wire("api", "x-example-tds")), "api")[0], evidenced);
  assert.equal(said(await reportOf(plan(), wire("api", "x-example-tds")), "api")[0], evidenced);
  // Of an instance no input describes, or whose version is not given, nothing is said.
  assert.equal(said(await reportOf(running(null), wire("api", "art.mysql")), "api")[0], evidenced);
  assert.equal(said(await reportOf(plan(), wire("report", "art.mysql")), "report")[0], `evidenced ${edge("report", "archive")}: args`);
});

test("the older API's annotation names databases with a comma between each two, and what is no connection name there is none", async () => {
  const doc = plan();
  const older = "google_cloud_run_service.older";
  plannedAt(doc, older).values.template[0].metadata[0].annotations["run.googleapis.com/cloudsql-instances"] = ` ${PLACE}archive , orders,, ${PLACE}other`;
  doc.configuration.root_module.resources.find((r) => r.address === older).expressions.template[0].metadata[0].annotations = {};
  assert.deepEqual(said(await reportOf(doc), "older").slice(0, 3), [
    `unknown ${edge("older", "orders")}: nothing "older" is started with names Cloud SQL instance "${PLACE}orders" in these inputs`,
    `evidenced ${edge("older", "archive", { name: "archive" })}: annotations`,
    `undeclared older dials Cloud SQL instance "${PLACE}other" (annotations), and cluster.toml declares no such connection`,
  ]);
});

test("the sockets a service is given are dials of it, though none of its texts names one", async () => {
  const doc = planWith("admin", "DB_HOST", "/var/run/db");
  assert.equal(said(await reportOf(doc), "admin")[0], `evidenced ${edge("admin", "orders")}: volumes`);
  // A job's the same, one level deeper.
  const job = plan();
  plannedAt(job, "google_cloud_run_v2_job.report").values.template[0].template[0].containers[0].args = ["--quiet"];
  assert.equal(said(await reportOf(job), "report")[0], `evidenced ${edge("report", "archive")}: volumes`);
});

test("where a secret holds the program's address of it, the edge is declared and not observed, unless it is given the socket", async () => {
  const inSecret = (sockets) => {
    const doc = plan();
    const parts = [
      plannedAt(doc, `${RUN}.admin`).values, doc.configuration.root_module.resources.find((r) => r.address === `${RUN}.admin`).expressions,
      doc.resource_changes.find((r) => r.address === `${RUN}.admin`).change.after_unknown,
    ].map(({ template: [template] }) => template);
    const ref = (text) => ({ value_source: [{ secret_key_ref: [{ secret: text("orders-url"), version: text("latest") }] }] });
    const rows = [{ name: "DATABASE_URL", ...ref((text) => text) }, { name: { constant_value: "DATABASE_URL" }, ...ref((text) => ({ constant_value: text })) }, ref(() => undefined)];
    for (const [i, template] of parts.entries()) {
      template.containers[0].env = [rows[i]];
      if (!sockets) template.volumes = [];
    }
    return doc;
  };
  const fromSecret = (d) => { bundleIn(d, "admin").external.env = [{ name: "DATABASE_URL", connection: "db", secret: "orders-url", secretKey: "latest" }]; };
  assert.deepEqual(said(await reportOf(inSecret(true), fromSecret), "admin"), [`evidenced ${edge("admin", "orders")}: volumes`, asDeclared("admin", "DATABASE_URL")]);
  assert.deepEqual(said(await reportOf(inSecret(false), fromSecret), "admin"), [
    `unknown ${edge("admin", "orders")}: cluster.toml says its address is in secret "orders-url" (env DATABASE_URL). A secret's value is never read, so this edge is declared, not observed`,
    asDeclared("admin", "DATABASE_URL"),
  ]);
});

test("what is no workload is no bundle: a database or a queue of a bundle's name is not it", async () => {
  // The database that "api" dials is called "books", as a bundle is.
  const doc = plan();
  const { values } = plannedAt(doc, `${INSTANCE}.orders`);
  values.name = "books";
  values.connection_name = `${PLACE}books`;
  const toBooks = (d) => {
    connectionOf(d, "api").appProtocol = "art.http";
    connectionOf(d, "api").targets = [{ env: "prod", bundle: "books", port: "http1" }];
  };
  assert.deepEqual(said(await reportOf(doc, toBooks), "api").slice(0, 2), [
    'unknown api → books (connection "db", env prod): nothing "api" is started with names "books" in these inputs',
    `undeclared api dials Cloud SQL instance "${PLACE}books" (Databases; env DB_HOST), and cluster.toml declares no such connection`,
  ]);
  // And so with a queue, which a connection has no way to name.
  const queued = firstPlan();
  const QUEUE = "google_cloud_tasks_queue.books";
  queued.planned_values.root_module.resources.push({ address: QUEUE, mode: "managed", type: "google_cloud_tasks_queue", name: "books", values: { name: "books", location: "us-central1" }, sensitive_values: {} });
  const api = queued.configuration.root_module.resources.find((r) => r.address === `${RUN}.api`);
  const [host] = api.expressions.template[0].containers[0].env;
  host.value = { references: [`${QUEUE}.name`, QUEUE] };
  assert.deepEqual(said(await reportOf(withChanges(queued), toBooks), "api").slice(0, 2), [
    'unknown api → books (connection "db", env prod): nothing "api" is started with names "books" in these inputs; its env is known only after apply and was not read',
    "undeclared api dials books (Queues; referenced by configuration in env DB_HOST), and cluster.toml has no way to declare it yet: a connection reaches a bundle, a Service cloister does not place, a database Cloud SQL runs or a Cloud Run service cloister does not place",
  ]);
});

test("the JSON output has the database in `cloudSql`, with no port of a dial, and the text what a resource dials", async () => {
  const report = await reportOf(plan(), (d) => { d.connections = d.connections.filter((c) => c.from !== "report"); bundleIn(d, "report").external.args = []; });
  const { findings, declaredConnections, ...rest } = await declaredReport(report);
  const NO_SERVICE = { name: "", namespace: "", port: 0 };
  const cloudRun = { name: "", region: "", projectNumber: "", project: "" };
  const api = { from: "api", to: "", name: "db", env: "prod", service: NO_SERVICE, cloudSql: { instance: `${PLACE}orders`, port: 5432 }, cloudRun };
  assert.deepEqual(declaredConnections.find((c) => c.from === "api"), api);
  assert.deepEqual(findings.find((f) => f.subject.connection?.from === "api").subject.connection, api);
  // No resource here is the database that "report" dials.
  const dial = { from: "report", to: "", section: "", by: "address", where: "args", service: NO_SERVICE, cloudSql: { instance: `${PLACE}archive`, port: 0 }, cloudRun };
  assert.deepEqual(findings.filter((f) => f.subject.dial).map((f) => f.subject.dial), [dial]);
  const resources = rest.sections.flatMap((s) => s.resources);
  assert.deepEqual(named(resources, "report").dials, [dial]);
  assert.deepEqual(named(resources, "admin").dials, [{ from: "admin", to: "orders", section: "Databases", by: "address", where: "env DB_HOST", service: NO_SERVICE, cloudSql: { instance: `${PLACE}orders`, port: 0 }, cloudRun }]);
  // One that the plan does not name whole has no connection name to give.
  assert.deepEqual(named(resources, "trial").dials.map(({ to, section, cloudSql }) => ({ to, section, cloudSql })), [{ to: "", section: "Databases", cloudSql: { instance: "", port: 0 } }]);
  const text = renderReport(report);
  assert.match(text, / {2}admin {2}us-central1 {2}INGRESS_TRAFFIC_INTERNAL_ONLY\n(?: {4}[a-z]+: withheld .*\n)* {4}dials: Cloud SQL instance "example-project:us-central1:orders" {2}\(Databases; env DB_HOST\)\n/);
  assert.match(text, / {4}dials: Cloud SQL instance "example-project:us-central1:archive" {2}\(args\)\n/);
});

test("a mapping says which fields give a database's name and what each engine speaks, from what its entry reads", () => {
  const SPEC = jsonIn("../../lib/facts/spec/google.schema.json");
  const edited = (type, edit) => () => {
    const mapping = structuredClone(GOOGLE_MAPPING);
    edit(mapping.types[type].report);
    return validateMapping(mapping, SPEC);
  };
  assert.doesNotThrow(edited(INSTANCE, () => {}));
  const at = `mapping: ${INSTANCE}.report cloudSql`;
  for (const [edit, message] of [
    [(r) => { r.cloudSql = ["orders"]; }, `${at} must be a table`],
    [(r) => { r.cloudSql.name = "name"; }, `mapping: ${INSTANCE}.report cloudSql has unknown key "name"`],
    [(r) => { r.cloudSql.project = "region"; }, `${at} project "region" is not in its "ids" list`],
    [(r) => { r.cloudSql.region = "settings"; }, `${at} region "settings" is not in its "read" list`],
    [(r) => { delete r.cloudSql.version; }, `${at} version "undefined" is not in its "read" list`],
    [(r) => { r.cloudSql.engines = {}; }, `${at} needs a non-empty "engines" table`],
    [(r) => { r.cloudSql.engines.POSTGRES = "art.postgres"; }, `${at} engine "POSTGRES" must be a table`],
    [(r) => { r.cloudSql.engines.POSTGRES.label = "x"; }, `mapping: ${INSTANCE}.report cloudSql engine "POSTGRES" has unknown key "label"`],
    [(r) => { r.cloudSql.engines.POSTGRES.port = 0; }, `${at} engine "POSTGRES" port must be 1-65535`],
  ]) assert.throws(edited(INSTANCE, edit), (error) => (assert.ok(error.message.startsWith(message), error.message), true));
  assert.throws(edited(INSTANCE, (r) => { r.cloudSql.engines.POSTGRES.appProtocol = "art.sql"; }), /engine "POSTGRES" appProtocol .*art\.sql/);
  // A list or a map that names databases holds their names, and nothing else.
  const named = (edit) => edited(RUN, (r) => edit(r.dials.find((d) => d.names === "cloudSql")));
  assert.throws(named((d) => { d.names = "bundle"; }), new Error(`mapping: ${RUN}.report dials names "bundle", and can name cloudSql alone`));
  const ofMap = (edit) => edited("google_cloud_run_service", (r) => edit(r.dials.find((d) => d.map !== undefined)));
  const needs = (map) => new Error(`mapping: google_cloud_run_service.report dials on map "${map}" needs a "key", and "names" for what it holds`);
  assert.throws(ofMap((d) => { delete d.names; }), needs("template.metadata.annotations"));
  assert.throws(ofMap((d) => { delete d.key; }), needs("template.metadata.annotations"));
  assert.throws(ofMap((d) => { d.map = "template.labels"; }), /dials needs a "prefix" and a "list" the entry reads, or one of its "maps"/);
  assert.throws(ofMap((d) => { d.list = "env"; }), /has unknown key "list"/);
});
