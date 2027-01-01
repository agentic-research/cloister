// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `inspect` and a database that Cloud SQL runs, where the configuration looks
// it up and another one made it (ADR-0073, amendment of 2027-01-01). The plan
// is the first one of test/fixtures/terraform/google-looked-up-databases/main.tf,
// and the state is the one after its apply. What is read of a database that a
// configuration makes is in cloud-sql-targets.test.mjs.
//
//   node --test cli/test/facts/looked-up-databases.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse, stringify } from "smol-toml";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { buildReport, renderReport } from "../../lib/facts/report.mjs";
import { named } from "../fixtures/parsed.mjs";

const recorded = (name) => JSON.parse(readFileSync(new URL(`../../../test/fixtures/terraform/google-looked-up-databases/${name}.show.json`, import.meta.url), "utf8"));
const DOCUMENTS = ["plan", "state"];

const ORDERS = "example-project:us-central1:orders";
const LEDGER = "other-project:us-central1:ledger";

const program = (name, external, more = {}) => ({
  name, kind: "external", tier: "cluster",
  external: { image: `example.com/${name}:1`, ...external },
  ports: [{ name: "http1", port: 8080, appProtocol: "art.http", expose: "cluster" }],
  placements: [{ env: "prod", kind: "cloudRun" }],
  ...more,
});
const reaches = (from, instance, appProtocol = "art.postgres", port = 5432) => ({ from, name: "db", appProtocol, targets: [{ env: "prod", cloudSql: { instance, port } }] });

/** The report on `doc`, held to what cluster.toml declares of its configuration, with `books` connected to `ledger`. */
async function reportOf(doc, ledger = LEDGER) {
  return buildReport(importFacts(doc), await parseTomlToCluster(stringify({
    metadata: { name: "shop", version: "0.0.1" },
    bundles: [
      program("api", {
        args: ["--history=${CLOISTER_CONNECTION_ADDR_db}"],
        env: [{ name: "DB_HOST", value: "${CLOISTER_CONNECTION_HOST_db}" }, { name: "DB_PORT", value: "${CLOISTER_CONNECTION_PORT_db}" }],
      }),
      program("books", { env: [{ name: "LEDGER_DSN", value: "app@tcp(${CLOISTER_CONNECTION_ADDR_db})/books" }] }),
      program("report", { runs: "job" }, { ports: [] }),
    ],
    connections: [reaches("api", ORDERS), reaches("books", ledger, "art.mysql", 3306), reaches("report", ORDERS)],
  })), { env: "prod" });
}

/** What the report finds of each connection, by its caller, and of each variable and command, by its bundle. */
const connectionsIn = (report) => Object.fromEntries(report.findings.filter((f) => f.connection).map((f) => [f.connection.from, `${f.kind}: ${f.reason ?? f.dial.where}`]));
const startsIn = (report) => Object.fromEntries(report.findings.filter((f) => ["env", "command"].includes(f.value?.field)).map((f) => [`${f.value.bundle} ${f.value.name || f.value.field}`, `${f.kind}: ${f.reason ?? f.matched}`]));
const same = (what, instance) => `evidenced: the same text, and the ${what} of Cloud SQL instance "${instance}" for connection "db"`;
/** The rows of the document's resources, a plan's lookups apart from what it plans. */
const rowsOf = (doc, name) => (doc.prior_state ?? doc).values.root_module.resources.filter((r) => r.mode === "data" && r.values.name === name);

for (const name of DOCUMENTS) {
  test(`a database that the configuration looks up is found in its ${name} by what each program is given of it, and drafted`, async () => {
    const report = await reportOf(recorded(name));
    assert.deepEqual(connectionsIn(report), { api: "evidenced: env DB_HOST", books: "evidenced: env LEDGER_DSN", report: "evidenced: env INSTANCE_CONNECTION_NAME" });
    const { "api command": command, "report command": none, "books command": nothing, ...variables } = startsIn(report);
    assert.match(command, new RegExp(`^evidenced: .*, and the address of Cloud SQL instance "${ORDERS}" for connection "db"$`));
    assert.match(none, /^evidenced: /);
    assert.match(nothing, /^evidenced: /);
    assert.deepEqual(variables, {
      "api DB_HOST": same("host", ORDERS), "api DB_PORT": `evidenced: the same text, and port 5432 of Cloud SQL instance "${ORDERS}" for connection "db"`,
      "books LEDGER_DSN": same("address", LEDGER),
      "report INSTANCE_CONNECTION_NAME": "undeclared: the workload sets it, and the bundle declares no such variable",
    });
    const drafted = parse(draftCluster(importFacts(recorded(name)), { env: "prod", name: "drafted" }).toml).connections;
    assert.deepEqual(drafted.map((c) => [c.from, c.appProtocol, c.targets[0].cloudSql.instance]), [["api", "art.postgres", ORDERS], ["books", "art.mysql", LEDGER], ["report", "art.postgres", ORDERS]]);
  });
}

test("a program that is given the address of another looked-up database than its connection's is told so", async () => {
  assert.equal(startsIn(await reportOf(recorded("plan"), "other-project:us-central1:archive"))["books LEDGER_DSN"],
    `contradicted: it is given the address of Cloud SQL instance "${LEDGER}" for connection "db", which reaches Cloud SQL instance "other-project:us-central1:archive" in "prod"`);
});

test("a database is one, and listed once, however many of a configuration's resources are it", async () => {
  const listed = (report) => renderReport(report).match(/\nDatabases:\n((?: {2}.*\n)*)/)[1].split("\n").map((line) => line.trim()).filter(Boolean);
  const each = ["orders  POSTGRES_17  us-central1", "ledger  MYSQL_8_0  us-central1"];
  for (const name of DOCUMENTS) {
    assert.equal(rowsOf(recorded(name), "orders").length, 2, name);
    assert.deepEqual(listed(await reportOf(recorded(name))), each, name);
  }
  // Made here and looked up as well: one file makes it, and another names it.
  const made = recorded("state");
  const [, again] = rowsOf(made, "orders");
  Object.assign(again, { mode: "managed", address: "google_sql_database_instance.orders", name: "orders" });
  const report = await reportOf(made);
  assert.deepEqual([listed(report), connectionsIn(report).api], [each, "evidenced: env DB_HOST"]);
  // Each address is the database's, whichever of its resources shows it.
  again.values.private_ip_address = "10.20.0.9";
  for (const host of ["10.20.0.9", "10.20.0.3"]) {
    named(made.values.root_module.resources.find((r) => r.address === "google_cloud_run_v2_service.api").values.template[0].containers[0].env, "DB_HOST").value = host;
    assert.equal(startsIn(await reportOf(made))["api DB_HOST"], same("host", ORDERS), host);
  }
});

test("an address that two looked-up databases have is neither's", async () => {
  const doc = recorded("plan");
  rowsOf(doc, "ledger")[0].values.private_ip_address = "10.20.0.3";
  assert.equal(startsIn(await reportOf(doc))["api DB_HOST"],
    `unknown: these inputs do not show whether what it is given for connection "db" is the address of Cloud SQL instance "${ORDERS}", which that connection reaches in "prod"`);
});

test("of a looked-up database its name, its version and its addresses are read, and its password is not", () => {
  // The provider marks the password of one that is made here sensitive, and not that of one that is looked up.
  for (const name of DOCUMENTS) {
    const doc = recorded(name);
    for (const row of [...rowsOf(doc, "orders"), ...rowsOf(doc, "ledger")]) row.values.root_password = "not-a-secret";
    const facts = importFacts(doc);
    assert.ok(facts.facts.filter((f) => f.type === "data.google_sql_database_instance").length === 3 && !JSON.stringify(facts.facts).includes("not-a-secret"), name);
  }
});
