// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `inspect` and a service on Cloud Run that another configuration makes, as the
// target of a connection (`cloudRun`, ADR-0069 §1, amendment of 2027-01-02) and
// as what a plan or a state looks up of it (ADR-0073, amendment of that date):
// what is found of each call to one, and what is drafted of it. The plan is the
// first one of test/fixtures/terraform/google-looked-up-services/main.tf, and
// the state is the one after its apply. What the parser makes of such a
// connection is in ../cluster/cloud-run-targets.test.mjs, and what an address
// says of a service that no connection names so is in cloud-run-addresses.test.mjs.
//
//   node --test cli/test/facts/looked-up-services.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse, stringify } from "smol-toml";

import { codeBlocks } from "../../../lint/lib/markdown.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { expandMapping } from "../../lib/facts/mapping.mjs";
import { declaredReport } from "../../lib/facts/report-json.mjs";
import { buildReport, renderReport } from "../../lib/facts/report.mjs";
import { validateMapping } from "../../lib/facts/validate.mjs";
import { named } from "../fixtures/parsed.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`../../../test/fixtures/terraform/${name}.show.json`, import.meta.url), "utf8"));
const recorded = (name) => fixture(`google-looked-up-services/${name}`);
const [GOOGLE_MAPPING, GOOGLE_SPEC] = ["mappings/google", "spec/google.schema"].map((name) => JSON.parse(readFileSync(new URL(`../../lib/facts/${name}.json`, import.meta.url), "utf8")));
const DOCUMENTS = ["plan", "state"];

// ── the system, as cluster.toml declares it ─────────────────────────────────

const ours = "example-project";
const service = (name, project = "other-project", region = "us-central1") => ({ name, region, project });
/** What each connection of "web" reaches in "prod": a bundle, or a service that another configuration makes. */
const CALLS = {
  rates: service("rates"),
  quotes: service("quotes"),
  books: service("books", ours),
  first: service("first", ours),
  later: service("later", ours),
  prices: service("prices", "444444444444"),
  store: "store",
};
/** Each variable of "web", as its bundle declares it. */
const VARIABLES = {
  RATES_URL: { connection: "rates" },
  RATES_BY_NUMBER: { connection: "rates", path: "/v1" },
  QUOTES_URL: { connection: "quotes" },
  BOOKS_URL: { connection: "books" },
  FIRST_URL: { connection: "first" },
  LATER_URL: { connection: "later" },
  STORE_URL: { connection: "store" },
  PRICES_URL: { connection: "prices" },
};

const program = (name, external = {}, more = {}) => ({
  name, kind: "external", tier: "cluster",
  external: { image: "us-docker.pkg.dev/example-project/shop/app:1", ...external },
  ports: [{ name: "http", port: 8080, appProtocol: "art.http", expose: "cluster" }],
  placements: [{ env: "prod", kind: "cloudRun", ports: [{ name: "http", port: 443 }] }],
  ...more,
});
const connection = (from, name, target) => ({ from, name, appProtocol: "art.http", targets: [{ env: "prod", ...(typeof target === "string" ? { bundle: target, port: "http" } : { cloudRun: target }) }] });

/** The declared system, where "web" has the connections in `calls` and the variables in `variables`, and the job "nightly" the connections in `nightly`. */
const clusterOf = ({ calls = CALLS, variables = VARIABLES, nightly = ["books", "rates"] } = {}) => parseTomlToCluster(stringify({
  metadata: { name: "shop", version: "0.0.1" },
  bundles: [
    program("web", {
      ...(calls.rates ? { args: ["--rates=${CLOISTER_CONNECTION_ADDR_rates}"] } : {}),
      env: Object.entries(variables).filter(([, row]) => calls[row.connection]).map(([name, row]) => ({ name, ...row })),
    }),
    program("nightly", { runs: "job", env: nightly.map((name) => ({ name: `${name.toUpperCase()}_URL`, connection: name })) }, { ports: [], placements: [{ env: "prod", kind: "cloudRun" }] }),
    program("store"),
  ],
  connections: [...Object.entries(calls).map(([name, target]) => connection("web", name, target)), ...nightly.map((name) => connection("nightly", name, CALLS[name]))],
}));

/** The report on `doc`, held to the system as `declared` says it. */
const reportOf = async (doc, declared) => buildReport(importFacts(doc), await clusterOf(declared), { env: "prod" });
const said = ({ kind, matched, reason, dial }) => `${kind}: ${matched ?? reason ?? dial.where}`;
/** What the report finds of each connection of `from`, by its name; of each variable of its, by the variable's; and of each call that no connection is to, by where it is given the address. */
const connectionsIn = (report, from = "web") => Object.fromEntries(report.findings.filter((f) => f.connection?.from === from).map((f) => [f.connection.name, said(f)]));
const variablesIn = (report, bundle = "web") => Object.fromEntries(report.findings.filter((f) => f.value?.bundle === bundle && f.value.field === "env").map((f) => [f.value.name, said(f)]));
const undeclaredIn = (report, from = "web") => Object.fromEntries(report.findings.filter((f) => f.kind === "undeclared" && f.dial && f.from === from).map((f) => [f.dial.where, f.reason]));

/** How a message names a service: `the` one that the inputs give, and the one a connection reaches. */
const label = ({ name, region, project }) => `Cloud Run service "${name}" in ${region} of ${/^[0-9]+$/.test(project) ? `the project whose number is ${project}` : `project "${project}"`}`;
const the = (target) => `the ${label(target)}`;
const reached = (name) => `evidenced: the address of ${label(CALLS[name])}, the target of connection "${name}", with the same path`;

// ── what is found of each call ──────────────────────────────────────────────

test("a call to a service of another configuration's is the connection's that names it, in the first plan and in the state", async () => {
  const after = (name) => `unknown: its value is taken from data.google_cloud_run_v2_service.${name}, and is known only after apply`;
  const waits = (name) => `"web" dials the Cloud Run service "${name}" in us-central1 (referenced by configuration in env ${name.toUpperCase()}_URL), which may be`;
  const connections = {
    rates: "evidenced: env RATES_BY_NUMBER", quotes: "evidenced: env QUOTES_URL", books: "evidenced: env BOOKS_URL", first: "evidenced: env FIRST_URL", prices: "evidenced: env PRICES_URL",
    later: `unknown: ${waits("later")} this one: these inputs do not give its project`,
    store: `unknown: ${waits("store")} "store": these inputs do not give its project`,
  };
  const variables = {
    RATES_URL: reached("rates"), RATES_BY_NUMBER: reached("rates"), QUOTES_URL: reached("quotes"), BOOKS_URL: reached("books"), FIRST_URL: reached("first"), PRICES_URL: reached("prices"),
    LATER_URL: after("later"), STORE_URL: after("store"),
    BOOKS_IMAGE: "undeclared: the workload sets it, and the bundle declares no such variable",
  };
  const made = { later: "evidenced: env LATER_URL", store: "evidenced: env STORE_URL" };
  const given = { LATER_URL: reached("later"), STORE_URL: 'evidenced: the address of "store", the target of connection "store", with the same path' };
  for (const name of DOCUMENTS) {
    const report = await reportOf(recorded(name));
    assert.deepEqual(connectionsIn(report), name === "plan" ? connections : { ...connections, ...made }, name);
    assert.deepEqual(variablesIn(report), name === "plan" ? variables : { ...variables, ...given }, name);
    // An argument is held to it too.
    assert.ok(report.findings.some((f) => f.kind === "evidenced" && f.value?.bundle === "web" && f.value.field === "command"), name);
    // A job calls one by the same rule, where the call gets there: this one sends nothing by a network.
    assert.deepEqual(connectionsIn(report, "nightly"), {
      books: `unknown: "nightly" has the address of ${label(CALLS.books)} (env BOOKS_URL), which takes only what comes by a network (its ingress is INGRESS_TRAFFIC_INTERNAL_ONLY), and nothing "nightly" sends does (it has no vpc_access)`,
      rates: "evidenced: env RATES_URL",
    }, name);
    assert.deepEqual([undeclaredIn(report), undeclaredIn(report, "nightly")], [{}, {}], name);
  }
});

test("a project goes by its ID or its number, and where the inputs do not show that the two are one, it is said", async () => {
  for (const name of DOCUMENTS) {
    // The address of a service that is looked up by its project's ID has the number, whichever of them cluster.toml has, and whichever it is looked up by.
    for (const [called, project] of [["rates", "210987654321"], ["quotes", "210987654321"], ["books", "123456789012"], ["first", "123456789012"]]) {
      const report = await reportOf(recorded(name), { calls: { ...CALLS, [called]: service(called, project) } });
      assert.equal(connectionsIn(report)[called], `evidenced: env ${called === "rates" ? "RATES_BY_NUMBER" : `${called.toUpperCase()}_URL`}`, `${name} ${called}`);
      assert.equal(variablesIn(report)[`${called.toUpperCase()}_URL`], `evidenced: the address of ${label(service(called, project))}, the target of connection "${called}", with the same path`, `${name} ${called}`);
    }
    // No resource here is in the project of the one that is not looked up.
    const report = await reportOf(recorded(name), { calls: { ...CALLS, prices: service("prices", "third-project") } });
    const may = 'these inputs do not give the number of project "third-project". If it is 444444444444, cluster.toml can name the project as they do';
    assert.equal(connectionsIn(report).prices, `unknown: "web" dials ${the(CALLS.prices)} (env PRICES_URL), which may be this one: ${may}`, name);
    assert.equal(variablesIn(report).PRICES_URL, `unknown: it is the address of ${the(CALLS.prices)}, which may be the one that connection "prices" reaches: ${may}`, name);
    assert.deepEqual(undeclaredIn(report), {}, name);
  }
});

test("a program that is given the address of another service than its connection's is told so, and that call is undeclared", async () => {
  const given = `it is the address of ${the(CALLS.rates)}, and the bundle binds it to connection "rates", which in "prod" reaches`;
  for (const name of DOCUMENTS) {
    for (const other of [service("rates-2"), service("rates", "other-project", "europe-west1"), service("rates", ours), service("rates", "123456789012"), service("rates", "444444444444")]) {
      const report = await reportOf(recorded(name), { calls: { ...CALLS, rates: other } });
      const { rates } = connectionsIn(report);
      assert.equal(rates.startsWith(`unknown: nothing "web" is started with names ${label(other)} in these inputs`), true, rates);
      assert.deepEqual([variablesIn(report).RATES_URL, variablesIn(report).RATES_BY_NUMBER], Array(2).fill(`contradicted: ${given} ${label(other)}`), name);
      assert.deepEqual(undeclaredIn(report), { "env RATES_BY_NUMBER": "declares no such connection" }, name);
    }
  }
  // The address of a program that is made here is none of a service that is not, wherever that program runs.
  const report = await reportOf(recorded("state"), { calls: { ...CALLS, store: service("store", "other-project") } });
  assert.equal(variablesIn(report).STORE_URL, `contradicted: it is the address of ${the(service("store", ours))}, and the bundle binds it to connection "store", which in "prod" reaches ${label(service("store"))}`);
  const doc = recorded("state");
  doc.values.root_module.resources.push(...fixture("kubernetes-plan").planned_values.root_module.resources.filter((r) => r.name === "server"));
  templateIn(doc, "web").values.containers[0].env.find((row) => row.name === "RATES_URL").value = "http://server.shop.svc.cluster.local:8080";
  assert.equal(variablesIn(await reportOf(doc)).RATES_URL, `contradicted: it is the address of "server", and the bundle binds it to connection "rates", which in "prod" reaches ${label(CALLS.rates)}`);
});

test("a call that no connection is to is undeclared, and one that a bundle has no way to declare is listed", async () => {
  const undeclared = (...variables) => Object.fromEntries(variables.map((variable) => [`env ${variable}`, "declares no such connection"]));
  for (const name of DOCUMENTS) {
    const report = await reportOf(recorded(name), { calls: {}, variables: {}, nightly: [] });
    assert.deepEqual(undeclaredIn(report), undeclared("BOOKS_URL", "FIRST_URL", "LATER_URL", "PRICES_URL", "QUOTES_URL", "RATES_BY_NUMBER", "STORE_URL"), name);
    assert.deepEqual(undeclaredIn(report, "nightly"), undeclared("BOOKS_URL", "RATES_URL"), name);
    assert.ok(renderReport(report).includes(`\n  undeclared  web dials ${the(CALLS.rates)} (env RATES_BY_NUMBER), and cluster.toml declares no such connection\n`), renderReport(report));
  }
  // A program on Kubernetes may call one too, and cluster.toml says so of a program on Cloud Run alone.
  const elsewhere = fixture("kubernetes-plan");
  const caller = elsewhere.planned_values.root_module.resources.find((r) => r.address === "kubernetes_deployment_v1.caller");
  const [container] = caller.values.spec[0].template[0].spec[0].container;
  container.env[0].value = "https://rates-210987654321.us-central1.run.app";
  const { toml } = draftCluster(importFacts(fixture("kubernetes-plan")), { env: "prod", name: "shop" });
  const report = buildReport(importFacts(elsewhere), await parseTomlToCluster(toml), { env: "prod" });
  assert.deepEqual(undeclaredIn(report, caller.values.metadata[0].name), {});
  assert.ok(renderReport(report).includes(`\n    dials: the Cloud Run service "rates" in us-central1 of the project whose number is 210987654321  (env ${container.env[0].name})\n`), renderReport(report));
});

// ── what the inputs look up ─────────────────────────────────────────────────

const RUN = "data.google_cloud_run_v2_service";
/** The row of `doc` for the lookup at `address`, wherever a plan has it, and what a plan knows of it only after the apply. */
function lookupIn(doc, address) {
  const rows = [doc.planned_values ?? doc.values, doc.prior_state?.values].flatMap((part) => part?.root_module.resources ?? []);
  return { ...rows.find((r) => r.address === address), unknown: doc.resource_changes?.find((c) => c.address === address)?.change.after_unknown };
}
/** The plan, after `edit` of the row of "later", a lookup that waits for the apply. */
const planWith = (edit) => {
  const doc = recorded("plan");
  edit(lookupIn(doc, `${RUN}.later`));
  return doc;
};
/** The template of `program` in `doc`, where its containers are, and which parts of it a plan knows only after the apply. */
function templateIn(doc, program) {
  const address = program === "nightly" ? "google_cloud_run_v2_job.nightly" : `google_cloud_run_v2_service.${program}`;
  const inner = ({ template: [template] }) => template.template?.[0] ?? template;
  const change = doc.resource_changes?.find((c) => c.address === address);
  return { values: inner((doc.planned_values ?? doc.values).root_module.resources.find((r) => r.address === address).values), unknown: change && inner(change.change.after_unknown) };
}

/** What the configuration gives `variable` of `program`, in `doc`, a plan. */
const configuredIn = (doc, program, variable) => doc.configuration.root_module.resources.find((r) => r.address === `google_cloud_run_v2_service.${program}`)
  .expressions.template[0].containers[0].env.find((row) => row.name.constant_value === variable);

test("a lookup that waits for the apply is read from what the plan has of it: the service it is, and not where that answers", async () => {
  const dialled = (name, by = "") => `"web" dials the Cloud Run service "later" in us-central1${name} (referenced by configuration in env LATER_URL), which may be this one${by}`;
  for (const [what, edit, found, undeclared] of [
    ["its project by its ID", ({ values }) => { values.project = ours; }, "evidenced: env LATER_URL"],
    ["its project by its number, which an address of another service shows", ({ values }) => { values.project = "123456789012"; }, "evidenced: env LATER_URL"],
    ["another project", ({ values }) => { values.project = "third-project"; }, 'unknown: nothing "web" is started with names', { "env LATER_URL": "declares no such connection" }],
    ["a project by a number that is no project's here", ({ values }) => { values.project = "555555555555"; }, 'unknown: nothing "web" is started with names', { "env LATER_URL": "declares no such connection" }],
    ["a region that is not known yet", ({ values, unknown }) => { values.project = ours; delete values.location; unknown.location = true; },
      'unknown: "web" dials the Cloud Run service "later" of project "example-project" (referenced by configuration in env LATER_URL), which may be this one: these inputs do not give its region'],
    ["a name that is not known yet", ({ values, unknown }) => { values.project = ours; delete values.name; unknown.name = true; },
      'unknown: "web" dials a Cloud Run service in us-central1 of project "example-project" whose name these inputs do not give (referenced by configuration in env LATER_URL), which may be this one: these inputs do not give its name'],
    ["a project that is marked sensitive", ({ values, sensitive_values: marked }) => { values.project = ours; marked.project = true; }, `unknown: ${dialled("", ": these inputs do not give its project")}`],
  ]) {
    const report = await reportOf(planWith(edit));
    const { later } = connectionsIn(report);
    assert.ok(undeclared ? later.startsWith(found) : later === found, `${what}: ${later}`);
    assert.deepEqual(undeclaredIn(report), undeclared ?? {}, what);
    // Its address is not there, so the variable is not held to one.
    assert.match(variablesIn(report).LATER_URL, /^unknown: its value is taken from data\.google_cloud_run_v2_service\.later, and is known only after apply$/, what);
  }
});

test("one whose name is not known yet may be the bundle's that a connection reaches, unless the rest of it is another's", async () => {
  const only = { calls: { store: "store" }, variables: { STORE_URL: VARIABLES.STORE_URL } };
  const called = (project) => `a Cloud Run service in us-central1 of project "${project}" whose name these inputs do not give`;
  /** The plan where the lookup behind LATER_URL has no name yet and is in `project`, and STORE_URL has the address of nothing. */
  const unnamed = (project) => {
    const doc = planWith(({ values, unknown }) => { values.project = project; delete values.name; unknown.name = true; });
    const { values: { containers: [{ env }] }, unknown: { containers: [unknown] } } = templateIn(doc, "web");
    const at = env.findIndex(({ name }) => name === "STORE_URL");
    env[at].value = "off";
    delete unknown.env[at].value;
    configuredIn(doc, "web", "STORE_URL").value = { constant_value: "off" };
    return doc;
  };
  const found = async (doc) => {
    const report = await reportOf(doc, only);
    return [connectionsIn(report).store, undeclaredIn(report)["env LATER_URL"]];
  };
  const by = "(referenced by configuration in env LATER_URL)";
  assert.deepEqual(await found(unnamed(ours)), [`unknown: "web" dials ${called(ours)} ${by}, which may be "store": these inputs do not give its name`, undefined]);
  const [nothing, undeclared] = await found(unnamed("other-project"));
  assert.match(nothing, /^unknown: nothing "web" is started with names "store" in these inputs/);
  assert.equal(undeclared, "declares no such connection");
  // Beside a call to the bundle it is another, and may be the caller's own address where the caller is in its region.
  const both = planWith(({ values, unknown }) => { values.project = ours; delete values.name; unknown.name = true; });
  lookupIn(both, `${RUN}.store`).values.project = ours;
  assert.deepEqual(await found(both), ["evidenced: env STORE_URL", undefined]);
  both.planned_values.root_module.resources.find((r) => r.address === "google_cloud_run_v2_service.web").values.location = "europe-west1";
  assert.deepEqual(await found(both), ["evidenced: env STORE_URL", "declares no such connection"]);
  // Where the bundle is none of these inputs, it may be that.
  const without = unnamed("other-project");
  for (const part of [without.planned_values.root_module, without.configuration.root_module]) part.resources = part.resources.filter((r) => r.address !== "google_cloud_run_v2_service.store");
  without.resource_changes = without.resource_changes.filter((c) => c.address !== "google_cloud_run_v2_service.store");
  assert.deepEqual(await found(without), [`unknown: "web" dials ${called("other-project")} ${by}, and no workload in these inputs is named "store"`, undefined]);
});

test("one that waits again in a later plan is read as it was in the first one", async () => {
  // Another change of what it depends on: the plan has what the configuration gives of it, and nothing that was read before.
  const doc = recorded("plan");
  const resources = doc.prior_state.values.root_module.resources;
  for (const address of [`${RUN}.rates`, "data.google_cloud_run_service.first"]) {
    const [row] = resources.splice(resources.findIndex((r) => r.address === address), 1);
    const { name, location, project } = row.values;
    const after = address === `${RUN}.rates` ? { ingress: true, uri: true, urls: true } : { metadata: true, status: true };
    doc.planned_values.root_module.resources.push({ ...row, values: { name, location, project } });
    doc.resource_changes.push({ address, mode: "data", type: row.type, name: row.name, change: { after_unknown: after } });
  }
  for (const [program, ...variables] of [["web", "RATES_URL", "FIRST_URL"], ["nightly", "RATES_URL"]]) {
    const { values: { containers: [container] }, unknown: { containers: [unknown] } } = templateIn(doc, program);
    for (const variable of variables) {
      delete named(container.env, variable).value;
      unknown.env[container.env.findIndex(({ name }) => name === variable)].value = true;
    }
    // An argument list with one that is not known is not there.
    if (container.args) { delete container.args; unknown.args = true; }
  }
  const report = await reportOf(doc);
  const { rates, first } = connectionsIn(report);
  // What the configuration takes of it says which service is called, in an argument too.
  assert.deepEqual([rates, first, connectionsIn(report, "nightly").rates], ["evidenced: args", "evidenced: env FIRST_URL", "evidenced: env RATES_URL"]);
  // No other service here shows that the number in the address is its project's.
  const { RATES_URL, RATES_BY_NUMBER } = variablesIn(report);
  assert.deepEqual([RATES_URL, RATES_BY_NUMBER], [`unknown: its value is taken from ${RUN}.rates, and is known only after apply`, `unknown: it is the address of the Cloud Run service "rates" in us-central1 of the project whose number is 210987654321, which may be the one that connection "rates" reaches: these inputs do not give the number of project "other-project". If it is 210987654321, cluster.toml can name the project as they do`]);
});

test("a project whose lookup waits for the apply goes by the number that an address of a service in it shows", async () => {
  const doc = recorded("plan");
  const lookup = { address: "data.google_project.other", mode: "data", type: "google_project", name: "other" };
  doc.planned_values.root_module.resources.push({ ...lookup, provider_name: "registry.opentofu.org/hashicorp/google", values: { project_id: "other-project" }, sensitive_values: {} });
  doc.resource_changes.push({ ...lookup, change: { after_unknown: { number: true } } });
  assert.equal(variablesIn(await reportOf(doc)).RATES_BY_NUMBER, reached("rates"));
});

test("of a service that is looked up, what a call to it needs is read, and nothing of what it is started with", async () => {
  for (const name of DOCUMENTS) {
    const doc = recorded(name);
    for (const address of [`${RUN}.rates`, `${RUN}.later`, "data.google_cloud_run_service.first"]) {
      const { values } = lookupIn(doc, address);
      values.template = [{ service_account: "its-owners@other-project.iam.gserviceaccount.com", containers: [{ image: "its-owners", env: [{ name: "ITS_OWNERS", value: "its-owners" }] }] }];
    }
    const { facts, skipped } = importFacts(doc);
    assert.deepEqual(facts.filter(({ address }) => address.startsWith("data.")).map(({ address }) => address).sort(), [
      "data.google_cloud_run_service.first", ...["books", "later", "quotes", "rates", "store"].map((one) => `${RUN}.${one}`),
    ], name);
    assert.doesNotMatch(JSON.stringify(facts), /its.owners/i, name);
    assert.deepEqual(skipped, {}, name);
    // It is no workload of this configuration's: it is in no section, and no bundle is looked for among them.
    const report = await reportOf(doc);
    assert.deepEqual(report.sections.flatMap((s) => s.resources).map((r) => r.name).sort(), ["nightly", "store", "web"], name);
  }
});

test("one that is made here as well is the one that is made here, once its project is known", async () => {
  const doc = recorded("plan");
  assert.match(connectionsIn(await reportOf(doc)).store, /^unknown: .*, which may be "store": these inputs do not give its project$/);
  lookupIn(doc, `${RUN}.store`).values.project = ours;
  const report = await reportOf(doc);
  assert.equal(connectionsIn(report).store, "evidenced: env STORE_URL");
  // A connection that names it as a service of another configuration's is to it all the same.
  const named = await reportOf(doc, { calls: { ...CALLS, store: service("store", ours) } });
  assert.equal(connectionsIn(named).store, "evidenced: env STORE_URL");
});

test("a program calls it where it takes an address of it, known yet or not, and not where it takes anything else of it", async () => {
  /** The first plan, where BOOKS_URL of "web" has `value`, or one not known before the apply, and is configured as `configured`. */
  const giving = (configured, value) => {
    const doc = recorded("plan");
    const { values, unknown } = templateIn(doc, "web");
    const i = values.containers[0].env.findIndex((row) => row.name === "BOOKS_URL");
    if (value === undefined) { delete values.containers[0].env[i].value; unknown.containers[0].env[i].value = true; } else values.containers[0].env[i].value = value;
    configuredIn(doc, "web", "BOOKS_URL").value = configured;
    return { doc, values, unknown };
  };
  // BOOKS_IMAGE has its image.
  const { books } = connectionsIn(await reportOf(giving({ constant_value: "none" }, "none").doc));
  assert.ok(books.startsWith(`unknown: nothing "web" is started with names ${label(CALLS.books)} in these inputs`), books);
  // A text that its address is only a part of, and the rest of which is made by this plan.
  const { doc, values, unknown } = giving({ references: [`${RUN}.books.uri`, `${RUN}.books`, "google_cloud_run_v2_service.store.id", "google_cloud_run_v2_service.store"] });
  assert.equal(connectionsIn(await reportOf(doc)).books, "evidenced: env BOOKS_URL");
  // What is known of the service says whether the call gets there.
  for (const part of [values, unknown]) part.vpc_access = [];
  assert.equal(connectionsIn(await reportOf(doc)).books,
    `unknown: "web" has the address of ${label(CALLS.books)} (referenced by configuration in env BOOKS_URL), which takes only what comes by a network (its ingress is INGRESS_TRAFFIC_INTERNAL_ONLY), and nothing "web" sends does (it has no vpc_access)`);
});

test("whether a call to it gets there follows from its ingress, in both versions of Cloud Run's API", async () => {
  for (const name of DOCUMENTS) {
    for (const [ingress, annotation, takes] of [
      ["INGRESS_TRAFFIC_INTERNAL_ONLY", "internal", "takes only what comes by a network"],
      ["INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER", "internal-and-cloud-load-balancing", "may take only what comes by a network"],
      ["INGRESS_TRAFFIC_ALL", "all"],
    ]) {
      const doc = recorded(name);
      for (const one of ["rates", "books"]) lookupIn(doc, `${RUN}.${one}`).values.ingress = ingress;
      lookupIn(doc, "data.google_cloud_run_service.first").values.metadata[0].effective_annotations["run.googleapis.com/ingress"] = annotation;
      const called = { books: ["env BOOKS_URL", `ingress is ${ingress}`], rates: ["env RATES_BY_NUMBER", `ingress is ${ingress}`], first: ["env FIRST_URL", `metadata.effective_annotations["run.googleapis.com/ingress"] is ${annotation}`] };
      const found = async () => Object.fromEntries(Object.entries(connectionsIn(await reportOf(doc))).filter(([one]) => called[one]));
      const arrives = Object.fromEntries(Object.entries(called).map(([one, [where]]) => [one, `evidenced: ${where}`]));
      // "web" sends all its traffic by a network, until it sends none so.
      assert.deepEqual(await found(), arrives, `${name} ${ingress}`);
      const { values, unknown } = templateIn(doc, "web");
      for (const part of [values, unknown ?? {}]) part.vpc_access = [];
      assert.deepEqual(await found(), takes === undefined ? arrives : Object.fromEntries(Object.entries(called).map(([one, [where, setting]]) => [
        one, `unknown: "web" has the address of ${label(CALLS[one])} (${where}), which ${takes} (its ${setting}), and nothing "web" sends does (it has no vpc_access)`,
      ])), `${name} ${ingress}`);
    }
  }
});

// ── what is written of it ───────────────────────────────────────────────────

test("the JSON output has such a service in `cloudRun`, of a connection, of a call that none is to and of what a program dials", async () => {
  const NO_SERVICE = { name: "", namespace: "", port: 0 };
  const cloudSql = { instance: "", port: 0 };
  const { prices: _, ...calls } = CALLS;
  const report = await reportOf(recorded("plan"), { calls: { ...calls, quotes: service("quotes", "210987654321") } });
  const { findings, declaredConnections, sections } = await declaredReport(report);
  const declared = (name) => declaredConnections.find((c) => c.from === "web" && c.name === name);
  const to = (name, cloudRun) => ({ from: "web", to: "", name, env: "prod", service: NO_SERVICE, cloudSql, cloudRun: { region: "us-central1", projectNumber: "", project: "", ...cloudRun } });
  // As cluster.toml has it: its project by its ID, or by its number.
  assert.deepEqual(declared("rates"), to("rates", { name: "rates", project: "other-project" }));
  assert.deepEqual(declared("quotes"), to("quotes", { name: "quotes", projectNumber: "210987654321" }));
  assert.deepEqual(declared("store").cloudRun, { name: "", region: "", projectNumber: "", project: "" });
  assert.deepEqual(findings.find((f) => f.subject.connection?.name === "rates").subject.connection, declared("rates"));
  // As the inputs have it: by each of its project's names that they give.
  const dial = { from: "web", to: "", section: "", by: "address", where: "env PRICES_URL", service: NO_SERVICE, cloudSql, cloudRun: { name: "prices", region: "us-central1", projectNumber: "444444444444", project: "" } };
  assert.deepEqual(findings.filter((f) => f.subject.dial), [{ kind: "undeclared", subject: { dial }, basis: { reason: "declares no such connection" } }]);
  const { dials } = sections.flatMap((s) => s.resources).find((r) => r.name === "web");
  assert.deepEqual(dials.find((d) => d.where === "env PRICES_URL"), dial);
  assert.deepEqual(dials.find((d) => d.where === "env LATER_URL"), { ...dial, by: "configuration", where: "env LATER_URL", cloudRun: { name: "later", region: "us-central1", projectNumber: "", project: "" } });
  // One that is made here is the resource it is.
  const made = (await declaredReport(await reportOf(recorded("state")))).sections.flatMap((s) => s.resources).find((r) => r.name === "web").dials.find((d) => d.where === "env STORE_URL");
  assert.deepEqual([made.to, made.section, made.cloudRun], ["store", "Cloud Run services", { name: "", region: "", projectNumber: "", project: "" }]);
});

test("the text output says what each program calls, a service that is made here whose name is not known yet too", async () => {
  const doc = recorded("plan");
  const dialled = (text) => text.split("\n").filter((line) => line.startsWith("    dials: "));
  assert.deepEqual(dialled(renderReport(buildReport(importFacts(doc)))).slice(0, 2), [
    `    dials: ${the(CALLS.books)}  (env BOOKS_URL)`, `    dials: ${the(CALLS.first)}  (env FIRST_URL)`,
  ]);
  const { values } = doc.planned_values.root_module.resources.find((r) => r.address === "google_cloud_run_v2_service.store");
  delete values.name;
  doc.resource_changes.find((c) => c.address === "google_cloud_run_v2_service.store").change.after_unknown.name = true;
  configuredIn(doc, "web", "STORE_URL").value = { references: ["google_cloud_run_v2_service.store.uri", "google_cloud_run_v2_service.store"] };
  assert.ok(dialled(renderReport(buildReport(importFacts(doc)))).includes(
    "    dials: a Cloud Run service in us-central1 of project \"example-project\" whose name these inputs do not give  (Cloud Run services; referenced by configuration in env STORE_URL)",
  ), renderReport(buildReport(importFacts(doc))));
});

// ── the mapping ─────────────────────────────────────────────────────────────

test("a mapping says of a service that is looked up which one's rules its attributes follow, and reads each that they take", () => {
  const refused = (type, edit, message) => {
    const mapping = structuredClone(GOOGLE_MAPPING);
    edit(mapping.types[type], mapping.types);
    assert.throws(() => validateMapping(expandMapping(mapping), GOOGLE_SPEC), { message });
  };
  const FIRST = "data.google_cloud_run_service";
  const unlike = (like) => `mapping: ${RUN} lookedUp is like ${like}, which this mapping does not describe as a service on Cloud Run`;
  for (const [edit, message] of [
    [(e) => { e.lookedUp = "google_cloud_run_v2_service"; }, `mapping: ${RUN}.lookedUp must be a table`],
    [(e) => { e.lookedUp = null; }, `mapping: ${RUN}.lookedUp must be a table`],
    [(e) => { delete e.lookedUp.like; }, unlike("undefined")],
    [(e) => { e.lookedUp.like = "google_cloud_run_v3_service"; }, unlike('"google_cloud_run_v3_service"')],
    [(e) => { e.lookedUp.like = "google_sql_database_instance"; }, unlike('"google_sql_database_instance"')],
    [(e) => { e.lookedUp.like = FIRST; }, unlike(`"${FIRST}"`)],
    [(e) => { e.lookedUp.section = "Cloud Run services"; }, `mapping: ${RUN}.lookedUp has unknown key "section"`],
    [(e) => { delete e.name; }, `mapping: ${RUN}.lookedUp is for an entry that reads a "name" and has no "report"`],
    [(e, types) => { e.report = structuredClone(types.google_cloud_run_v2_service.report); }, `mapping: ${RUN}.lookedUp is for an entry that reads a "name" and has no "report"`],
    [(e) => { e.like = "google_cloud_run_v2_service"; }, /unknown key "like"/],
    [(e) => { e.read = ["location", "ingress"]; }, `mapping: ${RUN}.lookedUp takes "uri", which is not in its "read" or "strings" list`],
    [(e) => { delete e.strings; }, `mapping: ${RUN}.lookedUp takes "urls", which is not in its "read" or "strings" list`],
    [(e) => { delete e.ids; }, `mapping: ${RUN}.lookedUp takes "project", which is not in its "ids" list`],
    [(e) => { e.read = ["ingress", "uri"]; }, `mapping: ${RUN}.lookedUp takes "location", which is not in its "read" list`],
    [(e) => { e.read = ["location", "uri"]; }, `mapping: ${RUN}.lookedUp takes "ingress", which is not in its "read" list`],
  ]) refused(RUN, edit, message);
  refused(FIRST, (e) => { delete e.maps; }, `mapping: ${FIRST}.lookedUp takes "metadata.effective_annotations", which is not in its "maps" list`);
  refused(FIRST, (e) => { delete e.lookedUp.exposure; }, `mapping: ${FIRST}.lookedUp takes "metadata.annotations", which is not in its "maps" list`);
});

test("the plan and the state have the connection that docs/plan-checker.md shows, whose service the configuration looks up as the page does", async () => {
  const text = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  const section = text("docs/plan-checker.md").split("\n## ").find((one) => one.startsWith("A service that another configuration makes\n"));
  const [edge, row, ...others] = codeBlocks(section, "toml").map((block) => parse(block));
  const [lookup, ...more] = codeBlocks(section, "hcl");
  assert.deepEqual([others, more], [[], []], "a block that no test here reads");
  assert.ok(text("test/fixtures/terraform/google-looked-up-services/main.tf").includes(`\n${lookup}\n`));
  const dev = { env: "dev", kind: "kubernetes" };
  const cluster = await parseTomlToCluster(stringify({
    metadata: { name: "shop", version: "0.0.1" },
    bundles: [
      program("orders", row.bundles.external, { placements: [{ env: "prod", kind: "cloudRun", name: "web", ports: [{ name: "http", port: 443 }] }, dev] }),
      program("rates-stand-in", {}, { placements: [dev] }),
    ],
    connections: edge.connections,
  }));
  for (const name of DOCUMENTS) {
    const report = buildReport(importFacts(recorded(name)), cluster, { env: "prod" });
    assert.deepEqual([connectionsIn(report, "orders"), variablesIn(report, "orders").RATES_URL], [{ rates: "evidenced: env RATES_BY_NUMBER" }, reached("rates")], name);
  }
});
