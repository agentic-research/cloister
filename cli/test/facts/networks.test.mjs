// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `inspect` and the network that a program on Cloud Run sends by, where it is
// given an address that takes only what comes by one (ADR-0074 §4, amendment of
// 2027-01-02). The plan is the first one of
// test/fixtures/terraform/google-networks/main.tf, and the state is the one
// after its apply.
//
//   node --test cli/test/facts/networks.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { GOOGLE_MAPPING } from "../../lib/facts/cloudflare.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { buildReport, renderReport } from "../../lib/facts/report.mjs";
import { validateMapping } from "../../lib/facts/validate.mjs";
import { named } from "../fixtures/parsed.mjs";

const jsonIn = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const recorded = (name) => jsonIn(`../../../test/fixtures/terraform/google-networks/${name}.show.json`);

/** The report on `doc`, held to a cluster.toml that connects each program to what `made`, the state after the apply, shows it is given. */
async function reportOf(doc, made = recorded("state")) {
  const { toml } = draftCluster(importFacts(made), { env: "prod", name: "networks" });
  return buildReport(importFacts(doc), await parseTomlToCluster(toml), { env: "prod" });
}
const calledIn = ({ to, cloudSql }) => cloudSql?.instance.split(":").at(-1) ?? to;
/** What the report finds of each program's connections, by the name of what each reaches. */
function connectionsIn(report) {
  const found = {};
  for (const f of report.findings) if (f.connection) (found[f.connection.from] ??= {})[calledIn(f.connection)] = f.kind === "evidenced" ? "evidenced" : `${f.kind}: ${f.reason}`;
  return found;
}
/** A resource's row in each part of a document that has it. */
const plannedIn = (doc, address) => named((doc.planned_values ?? doc.values).root_module.resources, address.split(".")[1], "resources");

const nothing = (says) => (from) => `nothing "${from}" sends does (${says})`;
const privately = (says) => (from) => `"${from}" sends by one only what goes to a private address (${says}): whether that address is private there is up to the network's name server`;
const notKnown = (says) => (from) => `what "${from}" sends by one is not known (${says})`;
const there = "evidenced";

const NONE = nothing("it has no vpc_access");
const PRIVATE = privately("its vpc_access egress is PRIVATE_RANGES_ONLY");
const OLDER = "its template.metadata.annotations";
const OLDER_NONE = nothing(`${OLDER} has no run.googleapis.com/vpc-access-connector or run.googleapis.com/network-interfaces`);
/** What becomes of what each program sends to each address it is given. */
const SENDS = {
  "by-none": { store: NONE, behind: NONE, "older-store": NONE, open: there, orders: NONE, made: NONE },
  "by-private": { store: PRIVATE, behind: PRIVATE, "older-store": PRIVATE, open: there, orders: there, made: there },
  "by-all": { store: there, behind: there, "older-store": there, open: there, orders: there, made: there },
  "by-default": { store: privately("its vpc_access egress is not set, which is PRIVATE_RANGES_ONLY") },
  "by-connector": { store: there },
  "by-hidden": { store: notKnown("its vpc_access egress is marked sensitive") },
  "by-later": { store: there },
  "by-block": { store: there },
  "job-none": { store: NONE },
  "job-all": { store: there },
  "older-none": { store: OLDER_NONE },
  "older-blank": { store: OLDER_NONE },
  "older-private": { store: privately(`${OLDER}["run.googleapis.com/vpc-access-egress"] is not set, which is private-ranges-only`) },
  "older-all": { store: there },
  "older-inside": { store: there },
};
const ONLY_AFTER_APPLY = {
  "by-later": { store: notKnown("its vpc_access egress is known only after apply") },
  "older-none": { store: notKnown(`${OLDER} is known only after apply`) },
};
/** What each address is, and what says that it takes only what comes by a network. */
const ADDRESSES = {
  store: ['the address of "store"', "env STORE_URL", "takes only what comes by a network (its ingress is INGRESS_TRAFFIC_INTERNAL_ONLY)"],
  behind: ['the address of "behind"', "env BEHIND_URL", "may take only what comes by a network (its ingress is INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER)"],
  "older-store": ['the address of "older-store"', "env OLDER_URL", 'takes only what comes by a network (its metadata.annotations["run.googleapis.com/ingress"] is internal)'],
  orders: ['a private address of Cloud SQL instance "example-project:us-central1:orders"', "env DB_HOST", "takes only what comes by a network"],
  made: ['a private address of Cloud SQL instance "example-project:us-central1:made"', "env MADE_HOST", "takes only what comes by a network"],
};
/** The findings of `sends`, a table as `SENDS` is; `given` says how a document shows a program an address. */
const findingsOf = (sends, given) => Object.fromEntries(Object.entries(sends).map(([from, targets]) => [from, Object.fromEntries(Object.entries(targets).map(([to, what]) => {
  if (what === there) return [to, there];
  const [address, where, takes] = ADDRESSES[to];
  return [to, `unknown: "${from}" has ${address} (${given(to)}${where}), which ${takes}, and ${what(from)}`];
}))]));

test("a program that is given an address which only a network reaches is said to call it where what it sends goes by one", async () => {
  // The first plan gives no address that the apply makes, and says what each is taken from. The database "orders" is looked up.
  const inPlan = (to) => (to === "orders" ? "" : "referenced by configuration in ");
  assert.deepEqual(connectionsIn(await reportOf(recorded("plan"))), findingsOf({ ...SENDS, ...ONLY_AFTER_APPLY }, inPlan));
  const inState = await reportOf(recorded("state"));
  assert.deepEqual(connectionsIn(inState), findingsOf(SENDS, () => ""));
  assert.match(renderReport(inState), /\n {2}unknown {5}job-none → store \(connection "[^"]+", env prod\): "job-none" has the address of "store" \(env STORE_URL\), which takes only/);
});

test("one way to a database that needs no network is enough", async () => {
  const MADE = "google_sql_database_instance.made";
  const ofNone = async (doc) => connectionsIn(await reportOf(doc))["by-none"];
  // Its public address, or its socket, before or after its private one.
  for (const value of ["203.0.113.8", "/cloudsql/example-project:us-central1:made"]) for (const add of ["push", "unshift"]) {
    const doc = recorded("state");
    plannedIn(doc, MADE).values.public_ip_address = "203.0.113.8";
    const { values, sensitive_values } = plannedIn(doc, "google_cloud_run_v2_service.by_none");
    values.template[0].containers[0].env[add]({ name: "MADE_TOO", value });
    sensitive_values.template[0].containers[0].env[add]({});
    const found = await ofNone(doc);
    assert.deepEqual([found.made, found.orders], [there, findingsOf(SENDS, () => "")["by-none"].orders], `${add} ${value}`);
  }
  // A first plan says which of its attributes each variable is taken from, or that it is taken from the whole of it.
  const inside = [`${MADE}.private_ip_address`, MADE];
  for (const [variables, expected] of [
    [{ MADE_HOST: inside }, findingsOf(SENDS, () => "referenced by configuration in ")["by-none"].made],
    [{ MADE_HOST: [`${MADE}.connection_name`, MADE] }, there],
    [{ MADE_HOST: [`${MADE}.private_ip_address`, `${MADE}.public_ip_address`, MADE] }, there],
    [{ MADE_HOST: [MADE] }, there],
    [{ OPEN_URL: inside, MADE_HOST: [`${MADE}.connection_name`, MADE] }, there],
  ]) {
    const doc = recorded("plan");
    const { env } = named(doc.configuration.root_module.resources, "by_none", "resources").expressions.template[0].containers[0];
    for (const [name, references] of Object.entries(variables)) env.find((row) => row.name.constant_value === name).value.references = references;
    assert.equal((await ofNone(doc)).made, expected, JSON.stringify(variables));
  }
});

test("where a document withholds what a program sends by a network, or has a setting the mapping does not sort, that is said", async () => {
  const said = async (doc) => {
    const { store, orders } = connectionsIn(await reportOf(doc))["by-private"];
    return [store, orders].map((finding) => finding.replace(/^unknown: .*, and /, () => ""));
  };
  const marked = (name, part, marker) => {
    const doc = recorded(name);
    part(doc).template[0].vpc_access = marker;
    return doc;
  };
  const inState = (marker) => marked("state", (doc) => plannedIn(doc, "google_cloud_run_v2_service.by_private").sensitive_values, marker);
  const sensitive = notKnown("its vpc_access is marked sensitive")("by-private");
  assert.deepEqual(await said(inState(true)), [sensitive, sensitive]);
  assert.deepEqual(await said(inState([true])), [sensitive, sensitive]);
  const later = marked("plan", (doc) => named(doc.resource_changes, "by_private", "changes").change.after_unknown, true);
  const unknown = notKnown("its vpc_access is known only after apply")("by-private");
  assert.deepEqual(await said(later), [unknown, unknown]);
  // It is in a network, whatever the setting says, and what goes to a private address goes by that.
  const other = recorded("state");
  plannedIn(other, "google_cloud_run_v2_service.by_private").values.template[0].vpc_access[0].egress = "SOME_TRAFFIC";
  assert.deepEqual(await said(other), [notKnown("its vpc_access egress is SOME_TRAFFIC, which the mapping does not sort")("by-private"), there]);
});

test("a service of the first API version is in a network by its connector or its interface, and says by a third annotation what it sends", async () => {
  const [CONNECTOR, EGRESS] = ["run.googleapis.com/vpc-access-connector", "run.googleapis.com/vpc-access-egress"];
  const other = `${OLDER}["${EGRESS}"] is some-traffic, which the mapping does not sort`;
  for (const [annotations, expected] of [
    [{ [CONNECTOR]: "inside", [EGRESS]: "all" }, null],
    [{ [CONNECTOR]: "inside", [EGRESS]: "" }, SENDS["older-private"].store],
    [{ [CONNECTOR]: "inside", [EGRESS]: "some-traffic" }, notKnown(other)],
    [{ [EGRESS]: "all-traffic" }, OLDER_NONE],
  ]) {
    const doc = recorded("state");
    plannedIn(doc, "google_cloud_run_service.older_private").values.template[0].metadata[0].annotations = annotations;
    const wanted = findingsOf({ "older-private": { store: expected ?? there } }, () => "")["older-private"].store;
    assert.equal(connectionsIn(await reportOf(doc))["older-private"].store, wanted, JSON.stringify(annotations));
  }
});

test("a caller of a kind whose mapping reads no such setting is held to what it is given alone", async () => {
  const doc = recorded("state");
  const { uri } = plannedIn(doc, "google_cloud_run_v2_service.store").values;
  const container = [{ name: "web", image: "registry.example/web:1", env: [{ name: "STORE_URL", value: uri, value_from: [] }] }];
  doc.values.root_module.resources.push({
    address: "kubernetes_deployment_v1.web", mode: "managed", type: "kubernetes_deployment_v1", name: "web", provider_name: "registry.opentofu.org/hashicorp/kubernetes",
    values: { metadata: [{ name: "web", namespace: "shop" }], spec: [{ template: [{ spec: [{ container }] }] }] }, sensitive_values: {},
  });
  assert.deepEqual(connectionsIn(await reportOf(doc, doc)).web, { store: there });
});

test("a service whose setting these inputs do not state, or withhold, is not said to take only what comes by a network", async () => {
  const STORE = "google_cloud_run_v2_service.store";
  for (const edit of [
    (row) => { delete row.values.ingress; },
    (row) => { row.sensitive_values.ingress = true; },
    (row) => { row.values.ingress = "INGRESS_TRAFFIC_SOME"; },
  ]) {
    const doc = recorded("state");
    edit(plannedIn(doc, STORE));
    assert.equal(connectionsIn(await reportOf(doc))["by-none"].store, there, String(edit));
  }
});

test("a mapping says what puts a workload in a network, and sorts each value of the setting once", () => {
  const SPEC = jsonIn("../../lib/facts/spec/google.schema.json");
  const [SERVICE, OLDER_SERVICE, INSTANCE] = ["google_cloud_run_v2_service", "google_cloud_run_service", "google_sql_database_instance"];
  const edited = (type, edit) => () => {
    const mapping = structuredClone(GOOGLE_MAPPING);
    edit(mapping.types[type].report);
    return validateMapping(mapping, SPEC);
  };
  for (const type of [SERVICE, OLDER_SERVICE, INSTANCE]) assert.doesNotThrow(edited(type, () => {}));
  assert.doesNotThrow(edited(INSTANCE, (r) => { delete r.cloudSql.private; }));
  const network = (type, edit) => edited(type, (report) => edit(report.bundle.network, report.bundle));
  const at = (type) => `mapping: ${type}.report bundle network`;
  for (const [type, edit, message] of [
    [SERVICE, (_, bundle) => { bundle.network = "vpc_access"; }, `${at(SERVICE)} must be a table`],
    [SERVICE, (n) => { n.keys = ["connector"]; }, `${at(SERVICE)} has unknown key "keys"`],
    [SERVICE, (n) => { n.list = "env"; }, `${at(SERVICE)} needs a "list" the entry reads and an "egress" it reads from it`],
    [SERVICE, (n) => { delete n.list; }, `${at(SERVICE)} needs a "list" the entry reads and an "egress" it reads from it`],
    [SERVICE, (n) => { n.egress = "tags"; }, `${at(SERVICE)} needs a "list" the entry reads and an "egress" it reads from it`],
    [SERVICE, (n) => { n.all = []; }, `${at(SERVICE)} needs "all" to be a list of values`],
    [SERVICE, (n) => { n.all.push(""); }, `${at(SERVICE)} needs "all" to be a list of values`],
    [SERVICE, (n) => { n.private = "PRIVATE_RANGES_ONLY"; }, `${at(SERVICE)} needs "private" to be a list of values`],
    [SERVICE, (n) => { n.private.push("ALL_TRAFFIC"); }, `${at(SERVICE)} lists one value as both "all" and "private"`],
    [SERVICE, (n) => { n.default = "NONE"; }, `${at(SERVICE)} default "NONE" is in neither "all" nor "private"`],
    [SERVICE, (n) => { delete n.default; }, `${at(SERVICE)} default "undefined" is in neither "all" nor "private"`],
    [OLDER_SERVICE, (n) => { n.list = "env"; }, `${at(OLDER_SERVICE)} has unknown key "list"`],
    ...[(n) => { n.map = "template.labels"; }, (n) => { n.keys = []; }, (n) => { delete n.egress; }].map((edit) => [
      OLDER_SERVICE, edit, `${at(OLDER_SERVICE)} with a "map" needs it to be one of the entry's "maps", and "keys" and an "egress" of it`,
    ]),
  ]) assert.throws(network(type, edit), (error) => (assert.ok(error.message.startsWith(message), error.message), true), message);
  assert.throws(edited(INSTANCE, (r) => { r.cloudSql.private = "region"; }), new Error(`mapping: ${INSTANCE}.report cloudSql private "region" is not one of its "address"`));
});
