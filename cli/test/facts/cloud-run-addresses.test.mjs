// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which Cloud Run service an address names, held to cluster.toml (ADR-0074 §4,
// amendment of 2027-01-01). Google gives a service an address by its name, its
// region and its project's number, which a program may be given before any
// service is made.
//
// The documents are recorded, each in full and then trimmed to what the
// mappings read: the first plan of a configuration, its state once all of it is
// made, and the plan of one service more (test/fixtures/terraform/
// google-addresses); and the first plan and the state of one that makes its
// project too (google-project). One cluster.toml is held to each.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { predictedHost } from "../../lib/cluster/emit-cloud-run.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { cloudRunAt } from "../../lib/facts/cloud-run.mjs";
import { GOOGLE_MAPPING, GOOGLE_SPEC } from "../../lib/facts/cloudflare.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { projectsOf, sameProject } from "../../lib/facts/google-projects.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { declaredReport } from "../../lib/facts/report-json.mjs";
import { buildReport, renderReport } from "../../lib/facts/report.mjs";
import { validateMapping } from "../../lib/facts/validate.mjs";

const recorded = (name) => () => JSON.parse(readFileSync(new URL(`../../../test/fixtures/terraform/${name}.show.json`, import.meta.url), "utf8"));
const rootOf = (doc) => (doc.planned_values ?? doc.values).root_module;
/** `doc` of a configuration without the resources at `addresses`. */
function without(doc, ...addresses) {
  const kept = ({ address }) => !addresses.includes(address);
  rootOf(doc).resources = rootOf(doc).resources.filter(kept);
  if (doc.resource_changes) doc.resource_changes = doc.resource_changes.filter(kept);
  return doc;
}
/** The recorded documents, without the two other services called "server", one in another region and one in another project. */
const alone = (name) => () => without(recorded(name)(), "google_cloud_run_v2_service.server_eu", "google_cloud_run_v2_service.server_other");
const ADDRESSES = { plan: alone("google-addresses/plan"), later: alone("google-addresses/later-plan"), state: alone("google-addresses/state") };
const MADE = { plan: recorded("google-project/plan"), state: recorded("google-project/state") };
/** `doc` of a configuration that looks nothing up. */
function unread(doc) {
  delete doc.prior_state;
  rootOf(doc).resources = rootOf(doc).resources.filter(({ mode }) => mode !== "data");
  return doc;
}
/** What `doc` has of the resource at `address`: its values, which of them are sensitive, and which a plan knows only after apply. */
function shownOf(doc, address) {
  const { values, sensitive_values: sensitive } = rootOf(doc).resources.find((r) => r.address === address);
  return { values, sensitive, unknown: doc.resource_changes?.find((c) => c.address === address).change.after_unknown };
}

/** The row of `doc` that gives "caller" the variable `name`. */
const givenIn = (doc, name) => shownOf(doc, "google_cloud_run_v2_service.caller").values.template[0].containers[0].env.find((row) => row.name === name);

const IMAGE = "us-docker.pkg.dev/example-project/shop/app:1";
const at443 = { ports: [{ name: "http", port: 443 }] };
/** A cluster placed on Cloud Run: what each bundle declares, what it is `called` there where that is another name, and which bundles each calls. */
function clusterOf(bundles, calls) {
  return parseTomlToCluster(stringifyToml({
    metadata: { name: "shop", version: "1.0.0" },
    bundles: Object.entries(bundles).map(([name, { env = {}, called, ...external }]) => ({
      name,
      kind: "external",
      tier: "cluster",
      description: name,
      external: { image: IMAGE, ...external, env: Object.entries(env).map(([variable, row]) => ({ name: variable, ...row })) },
      ...(external.runs === "job" ? {} : { ports: [{ name: "http", port: 8080, appProtocol: "art.http", expose: "cluster" }] }),
      placements: [{ env: "prod", kind: "cloudRun", ...(called ? { name: called } : {}), ...(external.runs === "job" ? {} : at443) }],
    })),
    connections: Object.entries(calls).flatMap(([from, tos]) => tos.map((to) => ({ from, name: to, appProtocol: "art.http", targets: [{ env: "prod", bundle: to, port: "http" }] }))),
  }));
}
const check = (doc, cluster) => buildReport(importFacts(doc), cluster, { env: "prod" });
/** What is found of each variable of `bundle`: [kind, what matched or why]. */
const variablesOf = (report, bundle) => Object.fromEntries(report.findings.filter(({ value }) => value?.bundle === bundle && value.field === "env").map(({ kind, value, matched, reason }) => [value.name, [kind, matched ?? reason]]));
/** What is found of each connection: [kind, where it is dialled or why]. */
const connectionsOf = (report) => Object.fromEntries(report.findings.filter(({ connection }) => connection).map(({ kind, connection, dial, reason }) => [`${connection.from} → ${connection.to}`, [kind, dial ? dial.where : reason]]));
/** Each call that cluster.toml does not declare: [who makes it, where it is given the address, why]. */
const undeclaredOf = (report) => report.findings.filter(({ kind, dial }) => kind === "undeclared" && dial).map(({ from, dial, reason }) => [from, dial.where, reason]);
const dialsOf = (report, name) => report.sections.flatMap((s) => s.resources).find((r) => r.name === name && r.dials.length > 0)?.dials.map(({ to, where, cloudRun }) => [to || cloudRun, where]) ?? [];

/** A service, as a message names it. */
const service = (name, { in: region = "us-central1", of = 'project "example-project"' } = {}) => `the Cloud Run service "${name}" in ${region} of ${of}`;
const NUMBER = "the project whose number is 123456789012";
const reached = (name) => ["evidenced", `the address of "${name}", the target of connection "${name}", with the same path`];
const another = (named, reaches) => ["contradicted", `it is the address of ${named}, and the bundle binds it to connection "server", which in "prod" reaches ${reaches}`];
const unnamed = (name) => ["unknown", `it is the address of ${service(name)}, and no workload in these inputs is named "${name}"`];
const unwhole = (name) => ["unknown", `its text is not the whole address of one workload in these inputs, so whether it reaches "${name}" is not shown`];
const SAME_SECRET = ["evidenced", "the same secret, at the same key or version"];
const PIN = { secret: "pin", secretKey: "latest" };

/** Each variable of "caller": how its bundle declares it, what is found of it in the first plan, and what elsewhere, where that is something else. */
const CALLER = {
  BY_DATA: [{ connection: "server" }, reached("server")],
  BY_VAR: [{ connection: "server", path: "/v1" }, reached("server")],
  BY_URI: [{ connection: "server" }, ["unknown", "its value is taken from google_cloud_run_v2_service.server, and is known only after apply"], { later: reached("server"), state: reached("server") }],
  OTHER_REGION: [{ connection: "server" }, another(service("server", { in: "europe-west1" }), service("server"))],
  OTHER_PROJECT: [{ connection: "server" }, another(service("server", { of: 'project "other-project"' }), service("server"))],
  UNKNOWN_PROJECT: [{ connection: "server" }, another(service("server", { of: "the project whose number is 555555555555" }), `${service("server")}, whose number is 123456789012`)],
  // One with a traffic tag leads to a revision, and a service's own name may hold what parts the two.
  TAGGED: [{ connection: "server" }, unwhole("server")],
  NUMBERED: [{ connection: "shop-2" }, reached("shop-2")],
  FIRST_VERSION: [{ connection: "first" }, reached("first")],
  // The other address of a service that another configuration makes, as this one looked it up.
  READ: [{ connection: "ledger" }, unnamed("ledger")],
  READ_BY_NUMBER: [{ connection: "ledger" }, unnamed("ledger")],
  ITSELF: [{ connection: "server" }, another(service("caller"), service("server"))],
  LATE: [{ connection: "late" }, unnamed("late"), { later: reached("late") }],
  // A secret's full name has its project's number where Google gives it.
  PIN: [PIN, SAME_SECRET],
  PIN_BY_NUMBER: [PIN, SAME_SECRET],
};
const declaredOf = (table) => Object.fromEntries(Object.entries(table).map(([name, [row]]) => [name, row]));
const foundOf = (table, document) => Object.fromEntries(Object.entries(table).map(([name, [, planned, elsewhere = {}]]) => [name, elsewhere[document] ?? planned]));
const SHOP = {
  server: { env: { CALLER: { connection: "caller" } } },
  caller: { args: ["--server=${CLOISTER_CONNECTION_ADDR_server}", "--last"], env: declaredOf(CALLER) },
  "shop-2": {},
  first: {},
  late: { env: { PEER: { connection: "server" } } },
  ledger: {},
  nightly: { runs: "job", env: { SERVER: { connection: "server" } } },
};
const CALLS = { server: ["caller"], caller: ["server", "shop-2", "first", "ledger", "late"], nightly: ["server"], late: ["server"] };

test("a program given a Cloud Run address is held to the service it names, in a plan made before any is and after", async () => {
  const cluster = await clusterOf(SHOP, CALLS);
  const dials = (name, where) => `"caller" dials ${service(name)} (${where}), and no workload in these inputs is named "${name}"`;
  const edges = {
    "server → caller": ["evidenced", "env CALLER"],
    "caller → server": ["evidenced", "env BY_DATA"],
    "caller → shop-2": ["evidenced", "env NUMBERED"],
    "caller → first": ["evidenced", "env FIRST_VERSION"],
    "caller → ledger": ["unknown", dials("ledger", "env READ")],
    "caller → late": ["unknown", dials("late", "env LATE")],
    "nightly → server": ["evidenced", "env SERVER"],
    "late → server": ["unknown", 'no workload named "late" in these inputs'],
  };
  const late = { "caller → late": ["evidenced", "env LATE"], "late → server": ["evidenced", "env PEER"] };
  for (const [document, doc] of Object.entries(ADDRESSES)) {
    const report = check(doc(), cluster);
    assert.deepEqual(variablesOf(report, "caller"), foundOf(CALLER, document), document);
    assert.deepEqual(variablesOf(report, "server"), { CALLER: reached("caller") }, document);
    assert.deepEqual(variablesOf(report, "nightly"), { SERVER: reached("server") }, document);
    assert.deepEqual(variablesOf(report, "late"), document === "later" ? { PEER: reached("server") } : {}, document);
    assert.deepEqual(connectionsOf(report), { ...edges, ...(document === "later" ? late : {}) }, document);
    // An argument is held to it as a variable is.
    assert.ok(report.findings.some(({ kind, value }) => kind === "evidenced" && value?.bundle === "caller" && value.field === "command"), document);
    // A call to another service of a bundle's name is none to the bundle, and no connection is to that one.
    assert.deepEqual(undeclaredOf(report), ["OTHER_PROJECT", "OTHER_REGION", "UNKNOWN_PROJECT"].map((name) => ["caller", `env ${name}`, "declares no such connection"]), document);
  }
});

test("an address says which service is dialled, whether or not these inputs have it", () => {
  const report = buildReport(importFacts(ADDRESSES.plan()), undefined);
  const project = { id: "example-project", number: "123456789012" };
  const region = "us-central1";
  assert.deepEqual(dialsOf(report, "caller"), [
    ["server", "env BY_DATA"],
    ["first", "env FIRST_VERSION"],
    [{ name: "late", region, project }, "env LATE"],
    ["shop-2", "env NUMBERED"],
    [{ name: "server", region, project: { id: "other-project", number: "210987654321" } }, "env OTHER_PROJECT"],
    [{ name: "server", region: "europe-west1", project }, "env OTHER_REGION"],
    [{ name: "ledger", region, project }, "env READ"],
    [{ name: "server", region, project: { id: "", number: "555555555555" } }, "env UNKNOWN_PROJECT"],
  ]);
  for (const line of [
    `    dials: ${service("late")}  (env LATE)`,
    `    dials: ${service("server", { of: "the project whose number is 555555555555" })}  (env UNKNOWN_PROJECT)`,
  ]) assert.ok(renderReport(report).split("\n").includes(line), renderReport(report));
  // With all three, the address of each leads to it: a resource is listed once, where it is dialled first.
  const all = buildReport(importFacts(recorded("google-addresses/plan")()), undefined);
  assert.deepEqual(dialsOf(all, "caller").filter(([to]) => to === "server"), [["server", "env BY_DATA"], ["server", "env OTHER_PROJECT"], ["server", "env OTHER_REGION"]]);
});

test("where a plan shows no project's number, what it does not show is said, and nothing is guessed", async () => {
  const cluster = await clusterOf(SHOP, CALLS);
  const may = (name, number = NUMBER) => `${service(name, { of: number })}, which may be "${name}": these inputs do not give the number of project "example-project"`;
  const report = check(unread(ADDRESSES.plan()), cluster);
  const found = variablesOf(report, "caller");
  const given = (name, number) => ["unknown", `it is the address of ${may(name, number)}`];
  assert.deepEqual([found.BY_DATA, found.BY_VAR, found.NUMBERED, found.FIRST_VERSION], [given("server"), given("server"), given("shop-2"), given("first")]);
  // Another number may be that project's as well as another's.
  assert.deepEqual(found.UNKNOWN_PROJECT, given("server", "the project whose number is 555555555555"));
  // A service elsewhere, or of another name, is another whatever the numbers are.
  assert.deepEqual(found.OTHER_REGION, another(service("server", { in: "europe-west1", of: NUMBER }), service("server")));
  assert.deepEqual(found.ITSELF, another(service("caller", { of: NUMBER }), service("server")));
  assert.deepEqual(found.LATE, ["unknown", `it is the address of ${service("late", { of: NUMBER })}, and no workload in these inputs is named "late"`]);
  const edges = connectionsOf(report);
  assert.deepEqual(edges["nightly → server"], ["unknown", `"nightly" dials ${may("server").replace(", which", () => " (env SERVER), which")}`]);
  // The configuration takes one address from the service itself, which says more than the one that may be its.
  assert.deepEqual(edges["caller → server"], ["evidenced", "env BY_URI"]);
  // Another that may be its all the same is not called undeclared, nor is the caller's own, or one that no workload here is called.
  assert.deepEqual(undeclaredOf(report), [["caller", "env OTHER_REGION", "declares no such connection"]]);
  // One that two variables and an argument name is listed once, where it is dialled first.
  const dialled = dialsOf(report, "caller").filter(([to]) => to.name === "server" && to.region === "us-central1" && to.project.number === "123456789012");
  assert.deepEqual(dialled.map(([, where]) => where), ["env BY_DATA"]);
  // An address whose number the configuration was given as an empty text is nobody's.
  const empty = unread(ADDRESSES.plan());
  givenIn(empty, "BY_DATA").value = "https://server-.us-central1.run.app";
  assert.deepEqual(variablesOf(check(empty, cluster), "caller").BY_DATA, unwhole("server"));

  // A state has each service's own addresses, with its project's number in one, so it needs no project looked up.
  assert.deepEqual(variablesOf(check(unread(ADDRESSES.state()), cluster), "caller"), {
    ...foundOf(CALLER, "state"),
    OTHER_PROJECT: another(service("server", { of: "the project whose number is 210987654321" }), `${service("server")}, whose number is 123456789012`),
    // Whose the other address of a service is, only what has the service says.
    READ: unwhole("ledger"),
  });
  // So does a later plan, for a service that is not made yet too.
  const later = check(unread(ADDRESSES.later()), cluster);
  assert.deepEqual([variablesOf(later, "caller").LATE, variablesOf(later, "late").PEER], [reached("late"), reached("server")]);
});

test("a dial to another service of the bundle's name is not the bundle's, and is said where nothing else dials it", async () => {
  const cluster = await clusterOf(SHOP, CALLS);
  const found = (doc) => connectionsOf(check(doc, cluster))["caller → server"];
  /** The first plan, where "caller" is given no address of a service called "server" but those in `variables`. */
  const giving = (...variables) => {
    const doc = ADDRESSES.plan();
    const { values, unknown } = shownOf(doc, "google_cloud_run_v2_service.caller");
    const [container] = values.template[0].containers;
    container.args = ["--last"];
    const configured = doc.configuration.root_module.resources.find((r) => r.address === "google_cloud_run_v2_service.caller").expressions.template[0].containers[0].env;
    for (const [i, row] of container.env.entries()) {
      const named = /:\/\/server-/.test(row.value ?? "") || row.name === "BY_URI";
      if (!named || variables.includes(row.name)) continue;
      row.value = "";
      delete unknown.template[0].containers[0].env[i].value;
      configured.find(({ name }) => name.constant_value === row.name).value = { constant_value: "" };
    }
    return doc;
  };
  const here = `and "server" in these inputs is ${service("server")}`;
  assert.deepEqual(found(giving("OTHER_REGION")), ["unknown", `"caller" dials ${service("server", { in: "europe-west1" })} (env OTHER_REGION), ${here}`]);
  assert.deepEqual(found(giving("UNKNOWN_PROJECT")), ["unknown", `"caller" dials ${service("server", { of: "the project whose number is 555555555555" })} (env UNKNOWN_PROJECT), ${here}, whose number is 123456789012`]);
  assert.deepEqual(found(giving()), ["unknown", 'nothing "caller" is started with names "server" in these inputs']);
  // One that may be the bundle's is told before one that is not.
  assert.deepEqual(found(unread(giving("OTHER_REGION", "UNKNOWN_PROJECT"))), [
    "unknown",
    `"caller" dials ${service("server", { of: "the project whose number is 555555555555" })} (env UNKNOWN_PROJECT), which may be "server": these inputs do not give the number of project "example-project"`,
  ]);
  // The bundle's name is the one it has there.
  const renamed = await clusterOf({ api: { called: "server" }, nightly: { runs: "job", env: { SERVER: { connection: "api" } } } }, { nightly: ["api"] });
  assert.deepEqual(connectionsOf(check(unread(ADDRESSES.plan()), renamed)), {
    "nightly → api": ["unknown", `"nightly" dials ${service("server", { of: NUMBER })} (env SERVER), which may be "api": these inputs do not give the number of project "example-project"`],
  });
});

test("a service whose region or project these inputs do not give may be the one that an address names", async () => {
  const cluster = await clusterOf(SHOP, CALLS);
  const of = (edit) => {
    const doc = ADDRESSES.plan();
    edit(shownOf(doc, "google_cloud_run_v2_service.server"));
    return variablesOf(check(doc, cluster), "caller").BY_DATA;
  };
  const may = (what) => ["unknown", `it is the address of ${service("server")}, which may be "server": these inputs do not give ${what}`];
  // One that runs in several regions is in "global".
  assert.deepEqual(of(({ values }) => { values.location = "global"; }), may("its region"));
  for (const [field, what] of [["location", "its region"], ["project", "its project"]]) {
    assert.deepEqual(of(({ values, unknown }) => { delete values[field]; unknown[field] = true; }), may(what));
  }
  // A project may be given by its number, and is then that project all the same.
  assert.deepEqual(of(({ values }) => { values.project = "123456789012"; }), reached("server"));
  assert.deepEqual(of(({ values }) => { values.project = "210987654321"; }), another(service("server"), service("server", { of: 'project "other-project"' })));
  // One whose region is not given is another all the same where its project is.
  assert.deepEqual(of(({ values }) => { Object.assign(values, { location: "global", project: "other-project" }); }), another(service("server"), 'the Cloud Run service "server" of project "other-project"'));
  const region = ADDRESSES.plan();
  shownOf(region, "google_cloud_run_v2_service.server").values.location = "global";
  givenIn(region, "BY_DATA").value = "https://server-123456789012..run.app";
  assert.deepEqual(variablesOf(check(region, cluster), "caller").BY_DATA, unwhole("server"));
  // What no region and no service is called says nothing in an address.
  for (const host of ["server-123456789012.global", "2-server-123456789012.us-central1", `${"s".repeat(50)}-123456789012.us-central1`]) {
    const doc = ADDRESSES.plan();
    givenIn(doc, "BY_DATA").value = `https://${host}.run.app`;
    assert.deepEqual(variablesOf(check(doc, cluster), "caller").BY_DATA, unwhole("server"), host);
  }
  // Each of two that the inputs know by their projects' numbers alone is called by its own, once.
  const numbered = ADDRESSES.plan();
  shownOf(numbered, "google_cloud_run_v2_service.server").values.project = "444444444444";
  const by = (number) => service("server", { of: `the project whose number is ${number}` });
  assert.deepEqual(variablesOf(check(numbered, cluster), "caller").UNKNOWN_PROJECT, another(by("555555555555"), by("444444444444")));
  // So is what the inputs call by the bundle's name and is no service.
  const job = without(ADDRESSES.plan(), "google_cloud_run_v2_service.server");
  shownOf(job, "google_cloud_run_v2_job.nightly").values.name = "server";
  assert.deepEqual(variablesOf(check(job, cluster), "caller").BY_DATA, another(service("server"), '"server" (Cloud Run jobs)'));

  // Two services whose projects are not given are not in one for that.
  const state = unread(ADDRESSES.state());
  const [server, shop] = ["server", "shop_2"].map((name) => shownOf(state, `google_cloud_run_v2_service.${name}`));
  for (const { sensitive } of [server, shop]) sensitive.project = true;
  server.values.urls = ["https://server-210987654321.us-central1.run.app"];
  delete shop.values.urls;
  const found = variablesOf(check(state, cluster), "caller");
  assert.deepEqual(found.OTHER_PROJECT, reached("server"));
  assert.deepEqual(found.NUMBERED, ["unknown", `it is the address of ${service("shop-2")}, which may be "shop-2": these inputs do not give its project`]);
});

test("a project whose lookup waits for the apply goes by the number that the address of a service here shows", async () => {
  // In a later plan "late" is not made yet, and the address it is to have follows from what the others' show.
  const doc = unread(ADDRESSES.later());
  const lookup = { address: "data.google_project.here", mode: "data", type: "google_project", name: "here" };
  rootOf(doc).resources.push({ ...lookup, provider_name: "registry.opentofu.org/hashicorp/google", values: { project_id: "example-project" }, sensitive_values: {} });
  doc.resource_changes.push({ ...lookup, change: { after_unknown: { name: true, number: true } } });
  assert.deepEqual(variablesOf(check(doc, await clusterOf(SHOP, CALLS)), "caller").LATE, reached("late"));
});

test("an address that two resources have is no one's", async () => {
  // One service, described by both versions of its API.
  const doc = ADDRESSES.state();
  const twin = structuredClone(rootOf(doc).resources.find((r) => r.address === "google_cloud_run_service.first"));
  twin.address = "google_cloud_run_service.server";
  twin.values.name = "server";
  rootOf(doc).resources.push(twin);
  const report = check(doc, await clusterOf(SHOP, CALLS));
  assert.deepEqual(variablesOf(report, "caller").BY_DATA, unwhole("server"));
  assert.ok(!dialsOf(report, "caller").some(([, where]) => where === "env BY_DATA"));
});

test("a project that the same configuration makes is read once it is made", async () => {
  const cluster = await clusterOf({ ping: { env: { PONG: { connection: "pong" } } }, pong: { env: { PING: { connection: "ping" } } } }, { ping: ["pong"], pong: ["ping"] });
  const planned = variablesOf(check(MADE.plan(), cluster), "ping");
  assert.deepEqual(planned, { PONG: ["unknown", "its value is taken from google_project.made, and is known only after apply"] });
  const state = MADE.state();
  // By the project alone: as if no service had an address yet.
  for (const name of ["ping", "pong"]) {
    const { values } = shownOf(state, `google_cloud_run_v2_service.${name}`);
    for (const field of ["urls", "uri"]) delete values[field];
  }
  for (const doc of [MADE.state(), state]) {
    const report = check(doc, cluster);
    assert.deepEqual([variablesOf(report, "ping"), variablesOf(report, "pong")], [{ PONG: reached("pong") }, { PING: reached("ping") }]);
    assert.deepEqual(connectionsOf(report), { "ping → pong": ["evidenced", "env PONG"], "pong → ping": ["evidenced", "env PING"] });
  }
});

test("a first-version service is dialled at the address its state gives it", () => {
  const doc = ADDRESSES.state();
  const { url } = shownOf(doc, "google_cloud_run_service.first").values.status[0];
  assert.equal(url, "https://first-h4sh3dname-uc.a.run.app");
  shownOf(doc, "google_cloud_run_v2_service.caller").values.template[0].containers[0].env.find(({ name }) => name === "FIRST_VERSION").value = url;
  assert.ok(dialsOf(buildReport(importFacts(doc), undefined), "caller").some(([to, where]) => to === "first" && where === "env FIRST_VERSION"));
});

// ── what a configuration looked up ──────────────────────────────────────────

test("a data source is read where a mapping names its type, from what a plan has read or a state holds", () => {
  const looked = (doc) => importFacts(doc).facts.filter((f) => f.address.startsWith("data.")).map(({ address, name, attrs }) => [address, name, attrs.number]);
  const all = [["data.google_cloud_run_v2_service.ledger", "ledger", undefined], ["data.google_project.other", "other-project", "210987654321"], ["data.google_project.this", "example-project", "123456789012"]];
  for (const [document, doc] of Object.entries(ADDRESSES)) assert.deepEqual(looked(doc()), all, document);
  // In a module too, and what no mapping names is neither read nor counted as left out: it is not this configuration's.
  for (const document of ["plan", "state"]) {
    const doc = ADDRESSES[document]();
    const module = document === "plan" ? doc.prior_state.values.root_module : doc.values.root_module;
    const [other, self] = module.resources.filter(({ type }) => type === "google_project");
    module.resources = module.resources.filter((r) => r !== other);
    other.address = "module.names.data.google_project.other";
    module.child_modules = [{ address: "module.names", resources: [other] }];
    module.resources.push(
      { ...self, address: "data.google_secret_manager_secret.pin", type: "google_secret_manager_secret", values: { id: "projects/example-project/secrets/pin" } },
    );
    const { facts, skipped } = importFacts(doc);
    assert.deepEqual(facts.map((f) => f.address).filter((address) => address.includes("data.")).sort(), ["data.google_cloud_run_v2_service.ledger", "data.google_project.this", "module.names.data.google_project.other"], document);
    assert.deepEqual(skipped, {}, document);
  }
  // A plan has what there was before it beside what it looked up, and no resource is read there.
  const later = ADDRESSES.later();
  const was = { address: "google_project.was", mode: "managed", type: "google_project", name: "was", values: { project_id: "was-project", number: "444444444444" }, sensitive_values: {} };
  later.prior_state.values.root_module.resources.push(was);
  assert.ok(!importFacts(later).facts.some(({ address }) => address === was.address));
  // One the document marks sensitive is withheld, as any attribute is.
  const marked = ADDRESSES.plan();
  for (const r of marked.prior_state.values.root_module.resources) r.sensitive_values = { number: true };
  assert.deepEqual(looked(marked).map(([, , number]) => number), [undefined, undefined, undefined]);
});

// ── a draft ─────────────────────────────────────────────────────────────────

/** The draft of `doc`: its connections, each bundle's variables and arguments, and its notes. */
function draftOf(doc) {
  const { toml, notes } = draftCluster(importFacts(doc), { env: "prod", name: "shop" });
  const { bundles, connections = [] } = structuredClone(parseToml(toml));
  const external = (name) => bundles.find((b) => b.name === name).external;
  return {
    notes,
    connections: connections.map(({ from, name }) => `${from} → ${name}`).sort(),
    env: (name) => Object.fromEntries((external(name).env ?? []).map(({ name: variable, ...row }) => [variable, row])),
    args: (name) => external(name).args,
  };
}

test("a draft connects what an address names, and says what it does not know of one", () => {
  const plan = draftOf(ADDRESSES.plan());
  assert.deepEqual(plan.connections, ["caller → first", "caller → late", "caller → ledger", "caller → server", "caller → shop-2", "nightly → server", "server → caller"]);
  assert.deepEqual(plan.env("caller"), {
    BY_DATA: { connection: "server" },
    BY_VAR: { connection: "server", path: "/v1" },
    BY_URI: { connection: "server" },
    FIRST_VERSION: { connection: "first" },
    NUMBERED: { connection: "shop-2" },
    READ: { value: "${CLOISTER_CONNECTION_URL_ledger}" },
    READ_BY_NUMBER: { value: "${CLOISTER_CONNECTION_URL_ledger}" },
    LATE: { value: "${CLOISTER_CONNECTION_URL_late}" },
    PIN,
    PIN_BY_NUMBER: PIN,
  });
  assert.deepEqual(plan.args("caller"), ["--server=${CLOISTER_CONNECTION_ADDR_server}", "--last"]);
  const notDrafted = (notes) => notes.filter((note) => /^[a-z0-9-]+ → /.test(note));
  // A connection goes by the service's name, and "caller" has one of that name: what its operator is to write is said.
  const named = (cloudRun) => `is not drafted: "caller" has a connection named "server". Write it by hand: a connection named "<a name>" with appProtocol = "art.http", whose target for env = "prod" has cloudRun = { ${cloudRun} }, and \${CLOISTER_CONNECTION_URL_<a name>} where the program is given its address`;
  assert.deepEqual(notDrafted(plan.notes), [
    `caller → ${service("server", { of: 'project "other-project"' })} (env OTHER_PROJECT) ${named('name = "server", region = "us-central1", project = "other-project"')}`,
    `caller → ${service("server", { in: "europe-west1" })} (env OTHER_REGION) ${named('name = "server", region = "europe-west1", project = "example-project"')}`,
    `caller → ${service("server", { of: "the project whose number is 555555555555" })} (env UNKNOWN_PROJECT) ${named('name = "server", region = "us-central1", project = "555555555555"')}`,
  ]);

  // Where the project's number is not shown, it says what would settle it, and what to write.
  const blind = draftOf(unread(ADDRESSES.plan()));
  const may = (name) => `it may be "${name}", and these inputs do not give the number of project "example-project". If it is, declare a connection to "${name}", and name it where the program is given the address`;
  assert.deepEqual(blind.connections, ["caller → late", "caller → ledger", "caller → server"]);
  const said = notDrafted(blind.notes);
  for (const note of [
    `server → ${service("caller", { of: NUMBER })} (env CALLER) is not drafted: ${may("caller")}`,
    `caller → ${service("shop-2", { of: NUMBER })} (env NUMBERED) is not drafted: ${may("shop-2")}`,
    `caller → ${service("caller", { of: NUMBER })} (env ITSELF) is not drafted: it may be "caller" itself, and these inputs do not give the number of project "example-project"`,
  ]) assert.ok(said.includes(note), said.join("\n"));
  // In an argument the address stays as it is, and the draft says whose it is.
  assert.ok(blind.notes.includes(`"caller": in its args is the address of ${service("server", { of: NUMBER })}, which it has no drafted connection to. It stays as "prod" has it, in every environment`), blind.notes.join("\n"));
  assert.deepEqual(blind.args("caller"), ["--server=server-123456789012.us-central1.run.app:443", "--last"]);

  // The name of one of several is no bundle's, so there is nothing to connect.
  const all = draftOf(unread(recorded("google-addresses/plan")()));
  assert.ok(notDrafted(all.notes).includes(`nightly → ${service("server", { of: NUMBER })} (env SERVER) is not drafted: it may be "server", and these inputs do not give the number of project "example-project"`), all.notes.join("\n"));
});

// ── the JSON output ─────────────────────────────────────────────────────────

test("the JSON output has such a service in `cloudRun`, and of any other dial nothing there", async () => {
  const NONE = { name: "", region: "", projectNumber: "", project: "" };
  const json = declaredReport(check(ADDRESSES.plan(), await clusterOf(SHOP, CALLS)));
  const { dials } = json.sections.flatMap((s) => s.resources).find((r) => r.name === "caller");
  assert.deepEqual(dials.map(({ to, where, cloudRun }) => [to, where, cloudRun]), [
    ["server", "env BY_DATA", NONE],
    ["first", "env FIRST_VERSION", NONE],
    ["", "env LATE", { name: "late", region: "us-central1", projectNumber: "123456789012", project: "example-project" }],
    ["shop-2", "env NUMBERED", NONE],
    ["", "env OTHER_PROJECT", { name: "server", region: "us-central1", projectNumber: "210987654321", project: "other-project" }],
    ["", "env OTHER_REGION", { name: "server", region: "europe-west1", projectNumber: "123456789012", project: "example-project" }],
    ["", "env READ", { name: "ledger", region: "us-central1", projectNumber: "123456789012", project: "example-project" }],
    ["", "env UNKNOWN_PROJECT", { name: "server", region: "us-central1", projectNumber: "555555555555", project: "" }],
  ]);
});

// ── the address, and a project's two names ──────────────────────────────────

test("what `cluster lower` writes of an address is read as the service it is written for", () => {
  const projects = projectsOf([["shop", "123456789012"]]);
  for (const name of ["server", "shop-2", "a", "a1-2-3", "shop-123456789012"]) {
    for (const [number, project] of [["123456789012", { id: "shop", number: "123456789012" }], ["7", { id: "", number: "7" }]]) {
      for (const region of ["us-central1", "northamerica-northeast2", "europe-west12"]) {
        assert.deepEqual(cloudRunAt(predictedHost(name, number, region).join(""), projects), { name, region, project }, `${name} ${number} ${region}`);
      }
    }
  }
  for (const host of [
    // The address whose last part Google chooses, and one of a revision by its tag.
    "server-h4sh3dname-uc.a.run.app", "server-1234567890.a.run.app", "green---myservice-abcdef.a.run.app", "canary---server-123456789012.us-central1.run.app",
    // No number, no name, no region, and a name that is another's.
    "server.us-central1.run.app", "server-.us-central1.run.app", "-123456789012.us-central1.run.app", "server-123456789012.run.app", "server-123456789012..run.app",
    "server-123456789012.us-central1.run.app.example.com", "www.server-123456789012.us-central1.run.app", "server-123456789012.us-central1.run.example", "server-123456789012.us-central1-run.app",
  ]) assert.equal(cloudRunAt(host, projects), null, host);
});

test("a project has an ID and a number, and two names of one are one where the inputs show both", () => {
  const projects = projectsOf([["shop", "123456789012"], ["bank-3", "333333333333"]]);
  assert.deepEqual(["shop", "123456789012", "other", "555555555555", "bank-3", ""].map(projects), [
    { id: "shop", number: "123456789012" },
    { id: "shop", number: "123456789012" },
    { id: "other", number: "" },
    { id: "", number: "555555555555" },
    { id: "bank-3", number: "333333333333" },
    { id: "", number: "" },
  ]);
  for (const [a, b, same] of [
    ["shop", "shop", true], ["shop", "123456789012", true], ["shop", "other", false], ["shop", "bank-3", false], ["shop", "555555555555", false],
    ["other", "other", true], ["other", "another", false], ["other", "123456789012", false],
    ["555555555555", "555555555555", true], ["555555555555", "444444444444", false],
    ["other", "555555555555", null], ["", "shop", null], ["", "123456789012", null], ["", "", null], ["", "other", null], ["", "555555555555", null],
  ]) {
    assert.equal(sameProject(projects(a), projects(b)), same, `${a} and ${b}`);
    assert.equal(sameProject(projects(b), projects(a)), same, `${b} and ${a}`);
  }
});

// ── the mapping ─────────────────────────────────────────────────────────────

test("a mapping that says a type is a project, or a Cloud Run service, says where it reads what each has", () => {
  const SERVICE = "google_cloud_run_v2_service";
  const refused = (type, edit, message) => {
    const mapping = structuredClone(GOOGLE_MAPPING);
    edit(mapping.types[type]);
    assert.throws(() => validateMapping(mapping, GOOGLE_SPEC), { message });
  };
  for (const [edit, message] of [
    [(e) => { e.project = "number"; }, "mapping: google_project.project must be a table"],
    [(e) => { e.project = null; }, "mapping: google_project.project must be a table"],
    [(e) => { e.project = { number: "number", id: "id" }; }, /google_project\.project.*"?id"?/],
    [(e) => { delete e.name; }, 'mapping: google_project.project is for an entry that reads a "name", which is the project\'s ID'],
    [(e) => { e.project = { number: "org_id" }; }, 'mapping: google_project.project number "org_id" is not in its "read" list'],
    [(e) => { e.project = {}; }, 'mapping: google_project.project number "undefined" is not in its "read" list'],
  ]) refused("google_project", edit, message);
  for (const [edit, message] of [
    [(e) => { e.report.cloudRun = "location"; }, `mapping: ${SERVICE}.report cloudRun must be a table`],
    [(e) => { e.report.cloudRun = null; }, `mapping: ${SERVICE}.report cloudRun must be a table`],
    [(e) => { e.report.cloudRun.name = "name"; }, /google_cloud_run_v2_service\.report cloudRun.*"?name"?/],
    [(e) => { e.report.cloudRun.project = "location"; }, `mapping: ${SERVICE}.report cloudRun project "location" is not in its "ids" list`],
    [(e) => { e.report.cloudRun.region = "project"; }, `mapping: ${SERVICE}.report cloudRun region "project" is not in its "read" list`],
    // A list of texts is no object.
    [(e) => { e.read.push("urls.host"); }, /urls\.host"? is not a nested attribute/],
  ]) refused(SERVICE, edit, message);
  // An attribute that the provider types as a list of one object is walked into, and no further than it goes.
  for (const [path, message] of [
    ["status.urn", /google_cloud_run_service.*"status\.urn"|status\.urn/],
    ["status.url.host", /"?status\.url\.host"? is not a nested attribute/],
    ["autogenerate_revision_name.on", /"?autogenerate_revision_name\.on"? is not a nested attribute/],
    ["status.conditions", /status\.conditions/],
  ]) refused("google_cloud_run_service", (e) => { e.read = e.read.map((read) => (read === "status.url" ? path : read)); e.report.address = path; }, message);
});
