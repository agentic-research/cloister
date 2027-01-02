// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What `inspect --draft` writes of a service on Cloud Run that a program calls
// and that none of its inputs is (ADR-0069 §1, amendment of 2027-01-02): a
// connection to it, and that connection's address in place of the service's own;
// and what it says of one that it does not write. The plan is the first one of
// test/fixtures/terraform/google-looked-up-services/main.tf, and the state is
// the one after its apply. What a draft makes of an address of a service that
// the inputs have is in cloud-run-addresses.test.mjs and draft-addresses.test.mjs.
//
//   node --test cli/test/facts/drafted-services.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse, stringify } from "smol-toml";

import { kubernetesWorkload } from "../../lib/cluster/emit-workload.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { buildReport } from "../../lib/facts/report.mjs";
import { bundleIn, named, objectIn, objectsIn } from "../fixtures/parsed.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`../../../test/fixtures/terraform/${name}.show.json`, import.meta.url), "utf8"));
const firstPlan = () => fixture("google-looked-up-services/plan");
const state = () => fixture("google-looked-up-services/state");
const DATA = "data.google_cloud_run_v2_service";
const resourcesOf = (doc) => (doc.planned_values ?? doc.values).root_module.resources;
const rowIn = (doc, address) => resourcesOf(doc).find((r) => r.address === address);
const containerIn = (doc, program) => rowIn(doc, `google_cloud_run_v2_service.${program}`).values.template[0].containers[0];

/** The draft of `doc`: its cluster.toml, read, and its notes but those on limits, ports and who may reach each. */
function drafted(doc, options = {}) {
  const { toml, notes } = draftCluster(importFacts(doc), { env: "prod", name: "shop", ...options });
  return { declares: parse(toml), notes: notes.filter((note) => !/ cpu limit and memory limit | the plan knows its ports only after apply| do not state its ingress/.test(note)) };
}
/** Each connection of `bundle`, by its name: what it reaches, in the one environment the inputs are of. */
const reachedBy = ({ declares }, bundle) => Object.fromEntries(declares.connections.filter((c) => c.from === bundle).map(({ name, appProtocol, targets }) => {
  assert.deepEqual([appProtocol, targets.map(({ env }) => env)], ["art.http", ["prod"]]);
  return [name, structuredClone(targets[0].cloudRun ?? targets[0].bundle)];
}));
const variablesOf = ({ declares }, bundle) => Object.fromEntries((bundleIn(declares, bundle).external.env ?? []).map(({ name, ...row }) => [name, { ...row }]));
/** What `inspect` says of `doc` held to `declares`: of each connection, and of each call that none is to. */
async function held(doc, declares) {
  const { findings } = buildReport(importFacts(doc), await parseTomlToCluster(stringify(declares)), { env: "prod" });
  return {
    connections: Object.fromEntries(findings.filter((f) => f.connection).map((f) => [`${f.connection.from} ${f.connection.name}`, f.kind])),
    undeclared: findings.filter((f) => f.kind === "undeclared" && f.dial).map((f) => `${f.from} ${f.dial.where}`),
  };
}

const ours = "example-project";
const service = (name, project) => ({ name, region: "us-central1", project });
const url = (name) => ({ value: `\${CLOISTER_CONNECTION_URL_${name}}` });
const LOOKED_UP = { rates: service("rates", "other-project"), quotes: service("quotes", "other-project"), books: service("books", ours), first: service("first", ours) };
/** How a message names `name`, and what it says to write of it. */
const label = (name, project) => `the Cloud Run service "${name}" in us-central1${project ? ` of project "${project}"` : ""}`;
const byHand = (name, { region = "us-central1", project }) =>
  `Write it by hand: a connection named "${name}" with appProtocol = "art.http", whose target for env = "prod" has cloudRun = { name = "later", region = "${region}", project = "${project}" }, and \${CLOISTER_CONNECTION_URL_${name}} where the program is given its address`;
const ASSUMED = (bundle, names) => `"${bundle}": what a service that these inputs do not make speaks was not read, so appProtocol = "art.http" is assumed for ${names}: check it`;

test("a service that no resource here is, is drafted as the target of a connection, and its address as that connection's", async () => {
  // One that is not looked up goes by its project's number, which is all that its address says of it.
  const prices = service("prices", "444444444444");
  const plan = drafted(firstPlan());
  assert.deepEqual(reachedBy(plan, "web"), { books: LOOKED_UP.books, first: LOOKED_UP.first, prices, quotes: LOOKED_UP.quotes, rates: LOOKED_UP.rates });
  assert.deepEqual(reachedBy(plan, "nightly"), { books: LOOKED_UP.books, rates: LOOKED_UP.rates });
  assert.deepEqual(variablesOf(plan, "web"), {
    RATES_URL: url("rates"), RATES_BY_NUMBER: { value: "${CLOISTER_CONNECTION_URL_rates}/v1" }, QUOTES_URL: url("quotes"), BOOKS_URL: url("books"), FIRST_URL: url("first"), PRICES_URL: url("prices"),
  });
  assert.deepEqual(bundleIn(plan.declares, "web").external.args, ["--rates=${CLOISTER_CONNECTION_ADDR_rates}"]);
  // A state has each address, and not how a value is written: one with something after the address is not known to be the same everywhere.
  const made = drafted(state());
  assert.deepEqual(reachedBy(made, "web"), { ...reachedBy(plan, "web"), later: service("later", ours), store: "store" });
  assert.deepEqual(variablesOf(made, "web"), {
    BOOKS_URL: url("books"), FIRST_URL: url("first"), LATER_URL: url("later"), PRICES_URL: url("prices"), QUOTES_URL: url("quotes"), RATES_URL: url("rates"), STORE_URL: { connection: "store" },
  });
  assert.ok(made.notes.includes(ASSUMED("web", '"books", "first", "later", "prices", "quotes", and "rates"')), made.notes.join("\n"));

  // Each checks clean against what it was drafted from: a call that gets there, and one that does not.
  const evidenced = Object.fromEntries(["books", "first", "prices", "quotes", "rates"].map((name) => [`web ${name}`, "evidenced"]));
  const nightly = { "nightly books": "unknown", "nightly rates": "evidenced" };
  assert.deepEqual(await held(firstPlan(), plan.declares), { connections: { ...evidenced, ...nightly }, undeclared: ["web env LATER_URL", "web env STORE_URL"] });
  assert.deepEqual(await held(state(), made.declares), { connections: { ...evidenced, "web later": "evidenced", "web store": "evidenced", ...nightly }, undeclared: [] });
});

test("where a plan does not give the whole of a service's name, the note says what it lacks and what to write, and that is taken", async () => {
  const draft = drafted(firstPlan());
  const by = (variable) => `(referenced by configuration in env ${variable})`;
  const ofLater = `web → ${label("later")} ${by("LATER_URL")} is not drafted: these inputs do not give its project. ${byHand("later", { project: "<its project>" })}`;
  assert.deepEqual(draft.notes, [
    ofLater,
    `web → ${label("store")} ${by("STORE_URL")} is not drafted: it may be "store", and these inputs do not give its project. If it is, declare a connection to "store", and name it where the program is given the address`,
    ASSUMED("web", '"books", "first", "prices", "quotes", and "rates"'),
    ASSUMED("nightly", '"books" and "rates"'),
    `"web": env LATER_URL is not drafted: its value is taken from ${DATA}.later, and is known only after apply`,
    `"web": env STORE_URL is not drafted: its value is taken from ${DATA}.store, and is known only after apply`,
    // What is taken of it is no address.
    `"web": env BOOKS_IMAGE is not drafted: it is taken from ${DATA}.books, which may differ by environment`,
  ]);

  // Written as the notes say, with the project filled in.
  const [, name, appProtocol, cloudRun, token] = /named "([^"]+)" with appProtocol = "([^"]+)", whose target for env = "prod" has (cloudRun = \{.*\}), and (\S+) where/.exec(ofLater.replace("<its project>", () => ours));
  draft.declares.connections.push({ from: "web", name, appProtocol, targets: [{ env: "prod", ...parse(cloudRun) }] }, { from: "web", name: "store", appProtocol, targets: [{ env: "prod", bundle: "store", port: "http1" }] });
  bundleIn(draft.declares, "web").external.env.push({ name: "LATER_URL", value: token }, { name: "STORE_URL", connection: "store" });
  const inPlan = await held(firstPlan(), draft.declares);
  assert.deepEqual([inPlan.connections["web later"], inPlan.connections["web store"], inPlan.undeclared], ["unknown", "unknown", []]);
  const inState = await held(state(), draft.declares);
  assert.deepEqual([inState.connections["web later"], inState.connections["web store"], inState.undeclared], ["evidenced", "evidenced", []]);

  // One whose project the configuration gives is drafted, and where its address goes is said.
  const whole = firstPlan();
  rowIn(whole, `${DATA}.later`).values.project = ours;
  const more = drafted(whole);
  assert.deepEqual(reachedBy(more, "web").later, service("later", ours));
  assert.ok(more.notes.includes(`"web": env LATER_URL is not drafted: its value is taken from ${DATA}.later, and is known only after apply. Where it has the address of "later", cluster.toml has \${CLOISTER_CONNECTION_URL_later}`), more.notes.join("\n"));
  // And with less, each part that is not there is named.
  const less = firstPlan();
  const { values } = rowIn(less, `${DATA}.later`);
  values.location = "global";
  assert.ok(drafted(less).notes[0].endsWith(` is not drafted: these inputs do not give its region and project. ${byHand("later", { region: "<its region>", project: "<its project>" })}`), drafted(less).notes[0]);
  delete values.name;
  less.resource_changes.find((c) => c.address === `${DATA}.later`).change.after_unknown.name = true;
  assert.equal(drafted(less).notes[0],
    `web → a Cloud Run service whose name these inputs do not give ${by("LATER_URL")} is not drafted: these inputs do not give its name and region and project. ` +
      byHand("<a name>", { region: "<its region>", project: "<its project>" }).replace('name = "later"', () => 'name = "<its name>"'));
  // One that is made here, and whose name is not known either, is not taken for it.
  const [nameless] = drafted(less).notes;
  delete rowIn(less, "google_cloud_run_v2_service.store").values.name;
  less.resource_changes.find((c) => c.address === "google_cloud_run_v2_service.store").change.after_unknown.name = true;
  assert.ok(drafted(less).notes.includes(nameless), drafted(less).notes.join("\n"));
});

test("a connection goes by the service's name where its bundle has no other of that name", () => {
  const calling = (address) => {
    const doc = firstPlan();
    named(containerIn(doc, "web").env, "PRICES_URL").value = address;
    const configured = doc.configuration.root_module.resources.find((r) => r.address === "google_cloud_run_v2_service.web").expressions.template[0].containers[0].env;
    configured.find((row) => row.name.constant_value === "PRICES_URL").value = { constant_value: address };
    Object.assign(rowIn(doc, `${DATA}.store`).values, { project: ours });
    return drafted(doc);
  };
  const not = (called, address, cloudRun) => `web → the Cloud Run service "${called}" in ${address} is not drafted: "web" has a connection named "${called}". ` +
    `Write it by hand: a connection named "<a name>" with appProtocol = "art.http", whose target for env = "prod" has cloudRun = { name = "${called}", ${cloudRun} }, and \${CLOISTER_CONNECTION_URL_<a name>} where the program is given its address`;
  const { rates, ...others } = LOOKED_UP;
  // A connection to a bundle has the bundle's name, whatever else has it.
  const store = calling("https://store-444444444444.us-central1.run.app");
  assert.deepEqual(reachedBy(store, "web"), { ...LOOKED_UP, store: "store" });
  assert.ok(store.notes.includes(not("store", "us-central1 of the project whose number is 444444444444 (env PRICES_URL)", 'region = "us-central1", project = "444444444444"')), store.notes.join("\n"));
  // Of two services of one name, the one that is called first has it.
  const two = calling("https://rates-210987654321.europe-west1.run.app");
  assert.deepEqual(reachedBy(two, "web"), { ...others, rates: { ...rates, region: "europe-west1" }, store: "store" });
  assert.ok(two.notes.includes(not("rates", 'us-central1 of project "other-project" (env RATES_BY_NUMBER)', 'region = "us-central1", project = "other-project"')), two.notes.join("\n"));
  // The address of the other one stays where a text has it, and that is said.
  assert.deepEqual(bundleIn(two.declares, "web").external.args, ["--rates=rates-h4sh3dname-uc.a.run.app:443"]);
  assert.ok(two.notes.includes(`"web": in its args and env RATES_BY_NUMBER is the address of ${label("rates", "other-project")}, which it has no drafted connection to. It stays as "prod" has it, in every environment`), two.notes.join("\n"));
  assert.deepEqual(variablesOf(two, "web").PRICES_URL, url("rates"));
});

test("a connection to a service of a workload's name is not taken for one to that workload", () => {
  // Three workloads are called "server", so none of them is drafted, and a service that is in none of their projects is called so too.
  const { declares, notes } = drafted(fixture("google-addresses/plan"));
  assert.deepEqual(reachedBy({ declares }, "caller").server, service("server", "555555555555"));
  const { args } = bundleIn(declares, "caller").external;
  assert.match(args.join(" "), /server-123456789012\.us-central1\.run\.app/);
  assert.ok(notes.includes('"caller": in its args is the address of "server", which it has no drafted connection to. It stays as "prod" has it, in every environment'), notes.join("\n"));
});

test("with a second environment the draft says what takes the service's place there, and that is lowered", async () => {
  const draft = drafted(firstPlan(), { local: "kind" });
  const without = (name) => `"web": connection "${name}" has no target in "kind", since these inputs do not make the service it reaches. Declare what takes its place there as a bundle, and add a target for env = "kind" that names it and its port`;
  for (const name of ["books", "first", "prices", "quotes", "rates"]) assert.ok(draft.notes.includes(without(name)), draft.notes.join("\n"));
  const lower = async () => {
    const cluster = await parseTomlToCluster(stringify(draft.declares));
    const manifest = kubernetesWorkload(named(cluster.bundles, "nightly", "bundles"), { bundles: cluster.bundles, connections: cluster.connections, env: "kind", declared: cluster });
    return objectIn(objectsIn(manifest), "Job", "nightly").spec.template.spec.containers[0].env;
  };
  await assert.rejects(lower(), new Error('bundle "nightly" env "BOOKS_URL": connection "books" has no target for env "kind"'));
  draft.declares.bundles.push({
    name: "stand-in", kind: "external", tier: "cluster", external: { image: "example.com/stand-in:1" },
    ports: [{ name: "http", port: 8080, appProtocol: "art.http", expose: "cluster" }],
    placements: [{ env: "kind", kind: "kubernetes", manifest: "stand-in.yaml" }],
  });
  bundleIn(draft.declares, "stand-in").ports.push({ name: "other", port: 8081, appProtocol: "art.http", expose: "cluster" });
  for (const c of draft.declares.connections) if (c.from === "nightly") c.targets.push({ env: "kind", bundle: "stand-in", port: c.name === "books" ? "http" : "other" });
  const at = (port) => `http://stand-in.stand-in.svc.cluster.local:${port}`;
  assert.deepEqual(await lower(), [{ name: "BOOKS_URL", value: at(8080) }, { name: "RATES_URL", value: at(8081) }]);
});

test("a service that a program on Kubernetes calls is not drafted, and the note says why", () => {
  const doc = fixture("kubernetes-plan");
  const caller = rowIn(doc, "kubernetes_deployment_v1.caller").values;
  const [row] = caller.spec[0].template[0].spec[0].container[0].env;
  row.value = "https://rates-210987654321.us-central1.run.app";
  const { notes } = drafted(doc);
  const [{ name }] = caller.metadata;
  assert.ok(notes.includes(
    `${name} → the Cloud Run service "rates" in us-central1 of the project whose number is 210987654321 (env ${row.name}) is not drafted: ` +
      `only a bundle placed cloudRun may call a Cloud Run service cloister does not place, and "${name}" is placed kubernetes`,
  ), notes.join("\n"));
});
