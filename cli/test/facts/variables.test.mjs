// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a plan or a state shows of a variable, held to cluster.toml (ADR-0074
// §4, amendment of 2027-01-01): which secret it is read from, whatever the
// configuration takes that name from, a text, which may be empty, and the port
// the platform sets.
//
// The documents are recorded, each in full and then trimmed to what the
// mappings read: a plan of the configuration beside them, made before any of
// it was, and the state once all of it is
// (test/fixtures/terraform/google-variables, kubernetes-variables.tf). One
// cluster.toml is held to both.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { GOOGLE_MAPPING, GOOGLE_SPEC, makeRegistry } from "../../lib/facts/cloudflare.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { projectsOf } from "../../lib/facts/google-projects.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { declaredReport } from "../../lib/facts/report-json.mjs";
import { buildReport, renderReport } from "../../lib/facts/report.mjs";
import { aliasesIn, sameSecret, secretCalled } from "../../lib/facts/secret-names.mjs";
import { validateMapping } from "../../lib/facts/validate.mjs";

const recorded = (name) => () => JSON.parse(readFileSync(new URL(`../../../test/fixtures/terraform/${name}.show.json`, import.meta.url), "utf8"));
const CLOUD_RUN = { plan: recorded("google-variables/plan"), state: recorded("google-variables/state") };
const KUBERNETES = { plan: recorded("kubernetes-variables-plan"), state: recorded("kubernetes-variables-state") };

const secret = (name, key) => ({ secret: name, ...(key === undefined ? {} : { secretKey: key }) });
const text = (value) => ({ value });

const SAME = ["evidenced", "the same secret, at the same key or version"];
const LATEST = ["evidenced", "the same secret, at the key or version a row that names none reads"];
const TEXT = ["evidenced", "the same text"];
const ANOTHER = ["contradicted", 'it reads another secret, and no [[bundles.placements.secrets]] row says its secret goes by another name in "prod"'];
const unknown = (why) => ["unknown", why];
const ELSEWHERE = unknown("its value is taken from something cloister does not read, such as a ConfigMap or a field of the pod");
const HIDDEN = unknown("its env list is marked sensitive, in whole or in part, and was not read");
const NO_ALIAS = "that it gives no secret a name of its own, in run.googleapis.com/secrets, is assumed, since the plan knows that only after apply";

/**
 * Each variable of a workload: what its bundle declares, what is found in the
 * plan, and what in the state, where that is something else.
 */
const ON_CLOUD_RUN = {
  orders: {
    LITERAL: [secret("literal-pin", "3"), SAME],
    // The configuration writes out its own project's secret by its full name.
    OWN_PROJECT: [secret("literal-pin"), LATEST],
    OTHER_PROJECT: [secret("projects/other-project/secrets/literal-pin"), LATEST],
    FROM_VAR: [secret("orders-db", "3"), SAME],
    FROM_LOCAL: [secret("rates-key"), LATEST],
    FROM_SECRET_ID: [secret("orders-db"), LATEST],
    // What Google gives a secret when it is made: its full name, and its name by the number of its project, which the state shows in each service's address.
    FROM_ID: [secret("orders-db"), unknown("it reads a secret whose name is taken from google_secret_manager_secret.db, and is known only after apply"), LATEST],
    FROM_NAME: [secret("orders-db"), unknown("it reads a secret whose name is taken from google_secret_manager_secret.db, and is known only after apply"), LATEST],
    MADE_VERSION: [secret("orders-db", "1"), unknown("it reads a secret at a key or version that is taken from google_secret_manager_secret_version.db, and is known only after apply"), SAME],
    NO_VERSION: [secret("literal-pin"), unknown("the workload names no key or version of its secret, and these inputs do not show which one it reads")],
    MODE: [text("full"), TEXT],
    EMPTY: [text(""), TEXT],
    EMPTY_VAR: [text(""), TEXT],
    NULL: [text(""), TEXT],
    ALONE: [text(""), TEXT],
  },
  // Rows that a `dynamic` block writes, and one whose source is such a block.
  each: { FIRST_KEY: [secret("first-key"), LATEST], SECOND_KEY: [secret("second-key", "2"), SAME], LEVEL: [text("info"), TEXT], NONE: [text(""), TEXT] },
  either: { PERHAPS: [secret("orders-db"), LATEST] },
  // One sensitive name marks every variable of its container.
  hidden: {
    HIDDEN_NAME: [secret("hidden-name"), unknown("it reads a secret whose name is taken from var.hidden_name, and these inputs do not show it"), HIDDEN],
    LEVEL: [text("info"), TEXT, HIDDEN],
  },
  // In a module, whose configuration is not read.
  app: { DB_PASSWORD: [secret("orders-db"), LATEST], LEVEL: [text("info"), TEXT], EMPTY: [text(""), TEXT] },
  // A service of the API's first version, which gives another project's secret a name of its own.
  first: {
    LITERAL: [secret("literal-pin"), LATEST],
    ALIASED: [secret("projects/other-project/secrets/literal-pin"), LATEST],
    FROM_VAR: [secret("orders-db", "3"), SAME],
    EMPTY: [text(""), TEXT],
    ALONE: [text(""), TEXT],
  },
  // One that gives none: its plan does not know the block where it would.
  plain: { LITERAL: [secret("literal-pin"), [LATEST[0], `${LATEST[1]}: ${NO_ALIAS}`], LATEST] },
  nightly: { FROM_VAR: [secret("orders-db", "3"), SAME], EMPTY: [text(""), TEXT] },
};
const ON_KUBERNETES = {
  orders: {
    LITERAL: [secret("orders-db", "password"), SAME],
    FROM_VAR: [secret("orders-db", "password"), SAME],
    FROM_RESOURCE: [secret("orders-db", "password"), SAME],
    FROM_CONFIG: [text(""), ELSEWHERE],
    POD_NAME: [text(""), ELSEWHERE],
    CPU_LIMIT: [text(""), ELSEWHERE],
    LEVEL: [text("info"), TEXT],
    EMPTY: [text(""), TEXT],
    ALONE: [text(""), TEXT],
  },
  each: { FIRST_KEY: [secret("orders-db", "first"), SAME] },
  // Objects held whole: one that takes from elsewhere, and one that does not.
  held: { LITERAL: [secret("orders-db", "password"), SAME], FROM_VAR: [secret("orders-db", "password"), SAME], FROM_CONFIG: [text(""), ELSEWHERE], LEVEL: [text("info"), TEXT], ALONE: [text(""), TEXT] },
  written: { LITERAL: [secret("orders-db", "password"), SAME], LEVEL: [text("info"), TEXT] },
};

const drafted = (doc) => draftCluster(importFacts(doc), { env: "prod", name: "variables" });
/** The cluster drafted from `doc`, each bundle declaring the variables `declares` gives it, read as cloister reads it. */
async function declaring(doc, declares) {
  const file = parseToml(drafted(doc).toml);
  for (const bundle of file.bundles) bundle.external.env = Object.entries(declares[bundle.name] ?? {}).map(([name, row]) => ({ name, ...row }));
  return parseTomlToCluster(stringifyToml(file));
}
const check = (doc, cluster) => buildReport(importFacts(doc), cluster, { env: "prod" });
/** What is found of each variable, by its bundle and its name: [kind, what matched or why]. */
function foundIn(report) {
  const found = {};
  for (const { kind, value, matched, reason } of report.findings) if (value?.field === "env") (found[value.bundle] ??= {})[value.name] = [kind, matched ?? reason];
  return found;
}
const each = (table, of) => Object.fromEntries(Object.entries(table).map(([bundle, rows]) => [bundle, Object.fromEntries(Object.entries(rows).map(([name, row]) => [name, of(row, name, bundle)]))]));
/** One bundle's one variable, declared as `row`, as it is found in `doc`. */
const one = async (doc, bundle, name, row) => foundIn(check(doc, await declaring(CLOUD_RUN.plan(), { [bundle]: { [name]: row } })))[bundle][name];

for (const [platform, documents, table] of [["Cloud Run", CLOUD_RUN, ON_CLOUD_RUN], ["Kubernetes", KUBERNETES, ON_KUBERNETES]]) {
  test(`on ${platform} a variable is held to what a plan shows of it, and a state, however its configuration gives it`, async () => {
    const cluster = await declaring(documents.plan(), each(table, ([declared]) => declared));
    assert.deepEqual(foundIn(check(documents.plan(), cluster)), each(table, ([, planned]) => planned));
    assert.deepEqual(foundIn(check(documents.state(), cluster)), each(table, ([, planned, made = planned]) => made));
  });

  test(`on ${platform} what cluster.toml declares otherwise is contradicted wherever it is known`, async () => {
    const unsaid = (what) => `, and no [[bundles.placements.secrets]] row says ${what} in "prod"`;
    for (const [change, reasons] of [
      // Another secret, or another text.
      [(row) => (row.secret ? { ...row, secret: "another" } : text("another")), { secret: `it reads another secret${unsaid("its secret goes by another name")}`, text: "its text differs" }],
      // Another version of it, or a secret where it is a text.
      [(row) => (row.secret ? { ...row, secretKey: "another" } : secret("another")), { secret: `it reads another key or version of its secret${unsaid("another is read")}`, text: "the bundle reads it from a secret, and the workload sets it as text" }],
      // A text where it is a secret.
      [() => text(""), { secret: `the bundle sets it as text, the workload reads it from a secret${unsaid("it is read from one")}` }],
    ]) {
      const cluster = await declaring(documents.plan(), each(table, ([declared]) => change(declared)));
      for (const [which, at] of [["plan", 1], ["state", 2]]) {
        const found = foundIn(check(documents[which](), cluster));
        for (const [bundle, rows] of Object.entries(table)) {
          for (const [name, row] of Object.entries(rows)) {
            const reason = reasons[row[0].secret ? "secret" : "text"];
            const [kind, matched] = row[at] ?? row[1];
            const rests = matched.endsWith(NO_ALIAS) && change(row[0]).secret ? `: ${NO_ALIAS}` : "";
            if (kind === "evidenced" && reason !== undefined) assert.deepEqual(found[bundle][name], ["contradicted", `${reason}${rests}`], `${which}: ${bundle} ${name}`);
          }
        }
      }
    }
  });
}

// ── a secret has two names, and a workload may give it a third ──────────────

test("a secret of the workload's own project is one, by its ID and by its full name", () => {
  const full = (project, id) => `projects/${project}/secrets/${id}`;
  const none = projectsOf([]);
  const shown = projectsOf([["shop", "123456789012"]]);
  for (const [a, b, own, same] of [
    ["pin", "pin", "shop", true],
    ["pin", "pin", "", true],
    ["pin", "other", "shop", false],
    ["pin", "other", "", false],
    [full("shop", "pin"), "pin", "shop", true],
    [full("shop", "pin"), "other", "shop", false],
    [full("bank", "pin"), "pin", "shop", false],
    [full("bank", "pin"), full("bank", "pin"), "shop", true],
    [full("bank", "pin"), full("shop", "pin"), "", false],
    [full("123456789012", "pin"), full("123456789012", "pin"), "", true],
    [full("123456789012", "pin"), full("210987654321", "pin"), "shop", false],
    [full("123456789012", "pin"), "other", "shop", false],
    // An ID may end in a number, and a project's number is nothing else.
    [full("bank-3", "pin"), "pin", "shop", false],
    // No form of a secret's name: it is compared as it is written.
    ["projects/shop/secrets/pin/versions/3", "pin", "shop", false],
    ["//secretmanager.googleapis.com/projects/shop/secrets/pin", "pin", "shop", false],
    ["projects//secrets/pin", "pin", "", false],
  ]) {
    for (const projects of [none, shown]) {
      assert.equal(sameSecret(a, b, own, projects), same, `${a} and ${b} of ${own}`);
      assert.equal(sameSecret(b, a, own, projects), same, `${b} and ${a} of ${own}`);
    }
  }
  // Where the names do not say, neither does cloister.
  const NO_PROJECT = "one of its two names here gives a project, and these inputs do not show which project the workload is in, so whether both are one secret's is not known";
  const A_NUMBER = "one of its two names here gives a project by its number, and these inputs do not show which project that is, so whether both are one secret's is not known";
  // By the number of a project: what is found where these inputs do not show whose it is, and where they show that it is "shop"'s.
  for (const [a, b, own, why, known] of [
    [full("shop", "pin"), "pin", "", NO_PROJECT, NO_PROJECT],
    [full("123456789012", "pin"), "pin", "", NO_PROJECT, NO_PROJECT],
    [full("123456789012", "pin"), "pin", "shop", A_NUMBER, true],
    [full("123456789012", "pin"), full("shop", "pin"), "shop", A_NUMBER, true],
    [full("123456789012", "pin"), full("shop", "pin"), "", A_NUMBER, true],
    [full("123456789012", "pin"), full("bank", "pin"), "", A_NUMBER, false],
    [full("210987654321", "pin"), "pin", "shop", A_NUMBER, false],
    [full("210987654321", "pin"), full("bank", "pin"), "shop", A_NUMBER, A_NUMBER],
  ]) {
    for (const [projects, said] of [[none, why], [shown, known]]) {
      assert.equal(sameSecret(a, b, own, projects), said, `${a} and ${b} of ${own}`);
      assert.equal(sameSecret(b, a, own, projects), said, `${b} and ${a} of ${own}`);
    }
  }

  for (const projects of [none, shown]) {
    assert.equal(secretCalled(full("shop", "pin"), "shop", projects), "pin");
    for (const name of ["pin", full("bank", "pin"), full("210987654321", "pin"), "projects/shop/secrets/pin/versions/3"]) assert.equal(secretCalled(name, "shop", projects), name);
    assert.equal(secretCalled(full("shop", "pin"), "", projects), full("shop", "pin"));
  }
  assert.deepEqual([none, shown].map((projects) => secretCalled(full("123456789012", "pin"), "shop", projects)), [full("123456789012", "pin"), "pin"]);
});

test("the names a workload gives secrets itself are read from its annotation, each to the secret it stands for", async () => {
  assert.deepEqual([...aliasesIn("pin: projects/bank/secrets/shared-pin , rates:projects/example.com:bank/secrets/rates,nothing")], [
    ["pin", "projects/bank/secrets/shared-pin"],
    ["rates", "projects/example.com:bank/secrets/rates"],
  ]);
  assert.deepEqual([...aliasesIn("")], []);

  // The name that the service gives it is no name of the secret's.
  for (const document of Object.values(CLOUD_RUN)) {
    assert.deepEqual(await one(document(), "first", "ALIASED", secret("shared-pin")), ANOTHER);
    assert.deepEqual(await one(document(), "first", "ALIASED", secret("literal-pin")), ANOTHER);
  }
  // Where the annotation is not read, any name may be one the service gives.
  const doc = CLOUD_RUN.state();
  serviceIn(doc, "first").sensitive_values.template[0].metadata = [{ annotations: true }];
  for (const [name, declared] of [["ALIASED", "projects/other-project/secrets/literal-pin"], ["LITERAL", "literal-pin"]]) {
    assert.deepEqual(await one(doc, "first", name, secret(declared)), unknown("what it calls secrets itself, in run.googleapis.com/secrets, is marked sensitive and was not read, so which secret it reads is not known"));
  }
  assert.deepEqual(await one(doc, "first", "EMPTY", text("")), TEXT);
  // So it is where the configuration takes the annotation from something that is not made yet.
  const plan = CLOUD_RUN.plan();
  delete serviceIn(plan, "first").values.template[0].metadata[0].annotations;
  plan.resource_changes.find((r) => r.address === "google_cloud_run_service.first").change.after_unknown.template[0].metadata[0].annotations = true;
  assert.deepEqual(await one(plan, "first", "LITERAL", secret("literal-pin")), unknown("what it calls secrets itself, in run.googleapis.com/secrets, is known only after apply and was not read, so which secret it reads is not known"));
});

test("a secret's full name is not held to its ID where a document does not show the workload's project", async () => {
  const doc = CLOUD_RUN.state();
  delete serviceIn(doc, "orders").values.project;
  assert.deepEqual(await one(doc, "orders", "OWN_PROJECT", secret("literal-pin")), unknown("one of its two names here gives a project, and these inputs do not show which project the workload is in, so whether both are one secret's is not known"));
  assert.deepEqual(await one(doc, "orders", "OWN_PROJECT", secret("projects/example-project/secrets/literal-pin")), LATEST);
  assert.deepEqual(await one(doc, "orders", "LITERAL", secret("literal-pin", "3")), SAME);
  // Each kind of workload says which project it is in.
  for (const [bundle, pod, field] of [["orders", ({ template }) => template[0], "secret"], ["nightly", ({ template }) => template[0].template[0], "secret"], ["first", ({ template }) => template[0].spec[0], "name"]]) {
    const state = CLOUD_RUN.state();
    const row = pod(serviceIn(state, bundle).values).containers[0].env.find(({ name }) => name === "FROM_VAR");
    (row.value_source ?? row.value_from)[0].secret_key_ref[0][field] = "projects/example-project/secrets/orders-db";
    assert.deepEqual(await one(state, bundle, "FROM_VAR", secret("orders-db", "3")), SAME, bundle);
  }
  // A Secret of Kubernetes has no project, and one name.
  const declares = { orders: { LITERAL: secret("projects/123456789012/secrets/orders-db", "password") } };
  assert.deepEqual(foundIn(check(KUBERNETES.plan(), await declaring(KUBERNETES.plan(), declares))).orders.LITERAL, ANOTHER);
});

// ── what a document marks is not read ──────────────────────────────────────

/** A workload as a document gives it, by its name. */
const serviceIn = (doc, name) => {
  const { root_module: root } = doc.planned_values ?? doc.values;
  return [root, ...(root.child_modules ?? [])].flatMap((module) => module.resources).find((r) => [r.values.name, r.values.metadata?.[0]?.name].includes(name));
};

/** What one variable of `orders` names of its secret, in the document's values, and in its configuration. */
const refIn = ({ template }, variable) => template[0].containers[0].env.find(({ name }) => (name.constant_value ?? name) === variable).value_source[0].secret_key_ref[0];
const writtenRef = (doc, variable) => refIn(doc.configuration.root_module.resources.find((r) => r.address === serviceIn(doc, "orders").address).expressions, variable);

/** A document in which `marks` are the markers of one variable of `orders`: sensitive, or known only after apply. */
function marked(doc, name, marks, as = "sensitive") {
  const service = serviceIn(doc, "orders");
  const at = service.values.template[0].containers[0].env.findIndex((row) => row.name === name);
  const markers = as === "sensitive" ? service.sensitive_values : doc.resource_changes.find((r) => r.address === service.address).change.after_unknown;
  markers.template[0].containers[0].env[at] = marks;
  return doc;
}

test("which secret a variable is read from is not known where a document withholds it, and what it says of an absent one withholds nothing", async () => {
  const { plan, state } = CLOUD_RUN;
  const asked = (doc, name, declared = secret("orders-db", "3")) => one(doc, "orders", name, declared);
  const part = (marks) => ({ value_source: [{ secret_key_ref: [marks] }] });
  // A marker that does not fit its value is not one that can be read, so it withholds it: an empty list beside a block that is there.
  for (const marks of [part({ secret: true }), { value_source: true }, { value_source: [] }]) {
    assert.deepEqual(await asked(marked(plan(), "FROM_VAR", marks), "FROM_VAR"), unknown("it reads a secret whose name is taken from var.db_secret, and is marked sensitive"), JSON.stringify(marks));
    assert.deepEqual(await asked(marked(state(), "FROM_VAR", marks), "FROM_VAR"), unknown("the secret it may read is marked sensitive and was not read"), JSON.stringify(marks));
  }
  assert.deepEqual(await asked(marked(plan(), "FROM_VAR", part({ version: true })), "FROM_VAR"), unknown("it reads a secret at a key or version that is taken from var.db_version, and is marked sensitive"));
  assert.deepEqual(await asked(marked(state(), "FROM_VAR", part({ version: true })), "FROM_VAR"), unknown("the key of the secret it reads is marked sensitive and was not read"));
  // Written out, it is read from the configuration, whatever the document withholds.
  assert.deepEqual(await asked(marked(plan(), "LITERAL", true), "LITERAL", secret("literal-pin", "3")), SAME);
  // A name that is written and empty is none.
  const unnamed = plan();
  writtenRef(unnamed, "LITERAL").secret.constant_value = "";
  refIn(serviceIn(unnamed, "orders").values, "LITERAL").secret = "";
  assert.deepEqual(await asked(unnamed, "LITERAL"), unknown("it reads a secret, and the configuration writes no name for it"));

  // A row with no such block has an empty list for its marker, as it has for its value.
  const empty = (doc, marks, as) => asked(marked(doc, "EMPTY_VAR", marks, as), "EMPTY_VAR", text(""));
  assert.deepEqual(await empty(state(), { value_source: [] }), TEXT);
  assert.deepEqual(await empty(state(), { value_source: true }), unknown("the secret it may read is marked sensitive and was not read"));
  assert.deepEqual(await empty(plan(), { value_source: true }, "after apply"), unknown("the secret it may read is known only after apply and was not read"));
  assert.deepEqual(await empty(state(), { value: true }), unknown("its value is marked sensitive and was not read"));
});

test("a row with no text is empty only where the mapping says what else gives a value, and nothing else does", async () => {
  // A mapping that does not say it: nothing is known of such a row.
  const mapping = structuredClone(GOOGLE_MAPPING);
  delete mapping.types.google_cloud_run_v2_service.report.bundle.env.from;
  const cluster = await declaring(CLOUD_RUN.plan(), { orders: { ALONE: text("") } });
  const found = (doc) => foundIn(buildReport(importFacts(doc, makeRegistry([mapping])), cluster, { env: "prod" })).orders.ALONE;
  assert.deepEqual(found(CLOUD_RUN.plan()), unknown("the configuration writes no value or secret for it, and the plan shows none"));
  assert.deepEqual(found(CLOUD_RUN.state()), unknown("these inputs do not show its value, or where it comes from"));

  // An object of Knative's is read as one of Kubernetes' is, and a block that is null is not there.
  for (const [row, expected] of [[{}, TEXT], [{ valueFrom: null }, TEXT], [{ valueFrom: { configMapKeyRef: { name: "site", key: "workers" } } }, ELSEWHERE]]) {
    const doc = recorded("kubernetes-manifest-plan")();
    const site = doc.planned_values.root_module.resources.find((r) => r.address === "kubernetes_manifest.site");
    site.values.manifest.spec.template.spec.containers[0].env = [{ name: "WORKERS", ...row }];
    assert.deepEqual(foundIn(check(doc, await declaring(doc, { site: { WORKERS: text("") } }))).site.WORKERS, expected, JSON.stringify(row));
  }
});

// ── the port the platform serves a workload on ─────────────────────────────

test("a declared PORT is held to the port the platform sets it to, where a document shows which one that is", async () => {
  const document = () => JSON.parse(readFileSync(new URL("../../../test/e2e/drafted-kind/plan.show.json", import.meta.url), "utf8"));
  const found = async (bundle, row, change = () => {}, name = "PORT") => {
    const doc = document();
    const { address, values, sensitive_values: sensitive } = serviceIn(doc, bundle);
    const later = doc.resource_changes.find((r) => r.address === address).change.after_unknown;
    if (bundle === "server-prod") change(...[values, sensitive, later].map(({ template }) => template[0].containers[0]));
    return foundIn(check(doc, await declaring(document(), { [bundle]: { [name]: row } })))[bundle][name];
  };
  const SET = "the platform sets it itself, to 8080";
  const SERVED = `${SET}, the port it serves the workload on`;
  assert.deepEqual(await found("server-prod", text("8080")), ["evidenced", `the same text: ${SERVED}`]);
  assert.deepEqual(await found("server-prod", text("3000")), ["contradicted", `its text differs: ${SERVED}`]);
  assert.deepEqual(await found("server-prod", secret("port")), ["contradicted", `the bundle reads it from a secret, and the workload sets it as text: ${SERVED}`]);
  // No port declared, so the provider's default.
  const ASSUMED = `${SET}, this provider's default, assumed because the workload declares no port`;
  const none = (container) => { container.ports = []; };
  assert.deepEqual(await found("server-prod", text("8080"), none), ["evidenced", `the same text: ${ASSUMED}`]);
  assert.deepEqual(await found("server-prod", text("3000"), none), ["contradicted", `its text differs: ${ASSUMED}`]);
  // A port that is not shown.
  const NOT_SHOWN = unknown("the platform sets it itself, so these inputs do not show it");
  assert.deepEqual(await found("server-prod", text("8080"), (_container, sensitive) => { sensitive.ports = true; }), NOT_SHOWN);
  // Of two, which one it is served on is not shown, nor where one of them is not read.
  const two = (container, ...markers) => { container.ports.push({ name: "h2c", container_port: 9090 }); for (const marks of markers) marks.ports.push({}); };
  assert.deepEqual(await found("server-prod", text("8080"), two), NOT_SHOWN);
  assert.deepEqual(await found("server-prod", text("8080"), (container, sensitive, later) => { two(container, sensitive, later); sensitive.ports[1] = { container_port: true }; }), NOT_SHOWN);
  // Where a row is not read, it may be the workload's own.
  assert.deepEqual(await found("server-prod", text("8080"), (_container, sensitive) => { sensitive.env = true; }), HIDDEN);
  // A service of the API's first version is given one too.
  for (const document of Object.values(CLOUD_RUN)) assert.deepEqual(await one(document(), "first", "PORT", text("8080")), ["evidenced", `the same text: ${ASSUMED}`]);
  // The others that the platform sets are in no document.
  assert.deepEqual(await found("server-prod", text("server"), undefined, "K_SERVICE"), NOT_SHOWN);
  // One the workload sets itself is its own.
  assert.deepEqual(await found("server-prod", text("3000"), (container, ...markers) => {
    container.env = [{ name: "PORT", value: "3000", value_source: [] }];
    for (const marks of markers) marks.env = [{ value_source: [] }];
  }), TEXT);
  // A job serves nothing, and is given none.
  assert.deepEqual(await found("probe-prod", text("8080")), ["contradicted", "the bundle sets it, and the workload does not"]);
});

// ── what a draft makes of them ─────────────────────────────────────────────

/** The variables a draft declares, by its bundles, and its notes on one bundle's. */
function draftOf(doc) {
  const { toml, notes } = drafted(doc);
  const env = Object.fromEntries(structuredClone(parseToml(toml)).bundles.map((b) => [b.name, Object.fromEntries((b.external.env ?? []).map(({ name, ...row }) => [name, row]))]));
  return { env, notes: (bundle) => notes.filter((note) => note.startsWith(`"${bundle}": env `)).map((note) => note.slice(bundle.length + 4)) };
}
/** The variables of a bundle that a draft's notes say are not drafted. */
const leftOut = (notes, bundle) => notes.flatMap((note) => note.match(new RegExp(`^"${bundle}": env (.+) (?:is|are) not drafted`))?.[1].split(/, and |, | and /) ?? []);
const HERE = 'Where another environment names it otherwise, a [[bundles.placements.secrets]] row on the placement there says how';
const COPIED = "these inputs show its value and not how it is written, so whether it is the same in every environment is not known";

test("a draft names the secret each variable is read from, and says of which one another environment may name another", () => {
  const plan = draftOf(CLOUD_RUN.plan());
  assert.deepEqual(plan.env.orders, {
    LITERAL: secret("literal-pin", "3"),
    OWN_PROJECT: secret("literal-pin", "latest"),
    OTHER_PROJECT: secret("projects/other-project/secrets/literal-pin", "latest"),
    FROM_VAR: secret("orders-db", "3"),
    FROM_LOCAL: secret("rates-key", "latest"),
    FROM_SECRET_ID: secret("orders-db", "latest"),
    NO_VERSION: secret("literal-pin"),
    EMPTY: text(""),
  });
  const notes = plan.notes("orders");
  assert.ok(notes.includes(`env FROM_VAR, FROM_LOCAL, and FROM_SECRET_ID are each drafted with the name and key its secret has in "prod". ${HERE}`), notes.join("\n"));
  for (const left of [
    "env FROM_ID and FROM_NAME are not drafted. Of each: it reads a secret whose name is taken from google_secret_manager_secret.db, and is known only after apply",
    "env EMPTY_VAR is not drafted: it is taken from var.empty, which may differ by environment",
    "env NULL and ALONE are not drafted. Of each: the configuration writes no value for it, and it is empty here, so whether it is the same in every environment is not known",
  ]) assert.ok(notes.includes(left), `${left}\n${notes.join("\n")}`);
  // A name that a service gives another project's secret stands for it, and is not the secret's, so which one it is may differ too.
  assert.deepEqual(plan.env.first.ALIASED, secret("projects/other-project/secrets/literal-pin", "latest"));
  assert.ok(plan.notes("first").includes(`env ALIASED and FROM_VAR are each drafted with the name and key its secret has in "prod". ${HERE}`), plan.notes("first").join("\n"));
  // So may a key or version, where the name is written out.
  const versioned = CLOUD_RUN.plan();
  writtenRef(versioned, "LITERAL").version = { references: ["var.db_version"] };
  assert.ok(draftOf(versioned).notes("orders").some((note) => note.startsWith("env LITERAL, FROM_VAR, FROM_LOCAL, and FROM_SECRET_ID are each drafted with")));
  assert.deepEqual(plan.notes("either"), [`env PERHAPS is drafted with the name and key its secret has in "prod". ${HERE}`]);
  assert.deepEqual([plan.env.app, plan.notes("app")], [{ DB_PASSWORD: secret("orders-db", "latest") }, [
    `env EMPTY and LEVEL are not drafted. Of each: ${COPIED}`,
    `env DB_PASSWORD is drafted with the name and key its secret has in "prod". ${HERE}`,
  ]]);

  // What the check assumes of a service, the draft does too, and both say so.
  const assumed = (doc) => drafted(doc).notes.filter((note) => note.endsWith(NO_ALIAS));
  assert.deepEqual([assumed(CLOUD_RUN.plan()), assumed(CLOUD_RUN.state())], [[`"plain": ${NO_ALIAS}`], []]);

  // A state shows no configuration, so nothing in it says that a name is written out.
  const state = draftOf(CLOUD_RUN.state());
  assert.deepEqual(state.env.orders, {
    FROM_ID: secret("orders-db", "latest"),
    FROM_LOCAL: secret("rates-key", "latest"),
    FROM_NAME: secret("orders-db", "latest"),
    FROM_SECRET_ID: secret("orders-db", "latest"),
    FROM_VAR: secret("orders-db", "3"),
    LITERAL: secret("literal-pin", "3"),
    MADE_VERSION: secret("orders-db", "1"),
    NO_VERSION: secret("literal-pin"),
    OTHER_PROJECT: secret("projects/other-project/secrets/literal-pin", "latest"),
    OWN_PROJECT: secret("literal-pin", "latest"),
  });
  assert.deepEqual(state.notes("nightly"), [`env EMPTY is not drafted: ${COPIED}`, `env FROM_VAR is drafted with the name and key its secret has in "prod". ${HERE}`]);

  const kubernetes = draftOf(KUBERNETES.plan());
  assert.deepEqual(kubernetes.env.orders, { LITERAL: secret("orders-db", "password"), FROM_VAR: secret("orders-db", "password"), FROM_RESOURCE: secret("orders-db", "password"), LEVEL: text("info"), EMPTY: text("") });
  // An object held whole is one expression: where it takes from elsewhere, which of its values did is not written.
  assert.deepEqual(kubernetes.env.held, { LITERAL: secret("orders-db", "password"), FROM_VAR: secret("orders-db", "password") });
  assert.deepEqual([kubernetes.env.written, kubernetes.notes("written")], [{ LITERAL: secret("orders-db", "password"), LEVEL: text("info") }, []]);
});

test("a draft checks clean against the document it came from: what it does not declare its notes name, and nothing is contradicted", async () => {
  for (const document of [...Object.values(CLOUD_RUN), ...Object.values(KUBERNETES)]) {
    const { toml, notes } = drafted(document());
    for (const { kind, value } of check(document(), await parseTomlToCluster(toml)).findings) {
      assert.notEqual(kind, "contradicted", JSON.stringify(value));
      if (kind === "undeclared") assert.ok(leftOut(notes, value.bundle).includes(value.name), `${value.bundle} ${value.name}`);
    }
  }
});

test("no secret's name is in a report, in its text or its JSON, nor in a draft's notes", async () => {
  const names = ["literal-pin", "orders-db", "rates-key", "first-key", "second-key", "hidden-name", "shared-pin", "other-project"];
  for (const [documents, table] of [[CLOUD_RUN, ON_CLOUD_RUN], [KUBERNETES, ON_KUBERNETES]]) {
    const right = await declaring(documents.plan(), each(table, ([declared]) => declared));
    const wrong = await declaring(documents.plan(), each(table, ([declared]) => (declared.secret ? text("") : secret("another"))));
    for (const document of Object.values(documents)) {
      const said = [...drafted(document()).notes, ...[right, wrong].flatMap((cluster) => {
        const report = check(document(), cluster);
        return [renderReport(report), JSON.stringify(declaredReport(report))];
      })].join("\n");
      for (const name of names) assert.ok(!said.includes(name), `"${name}" is said of ${documents === CLOUD_RUN ? "Cloud Run" : "Kubernetes"}`);
    }
  }
});

// ── a mapping says where each of these is ──────────────────────────────────

test("the mapping validator holds what says where a variable comes from to the rest of the entry", () => {
  const SERVICE = "google_cloud_run_v2_service";
  const FIRST = "google_cloud_run_service";
  const list = (entry) => entry.lists.find((one) => one.path.endsWith(".env"));
  for (const [change, message] of [
    [(m) => { m.types[SERVICE].report.bundle.env.from = "value_from"; }, /env from "value_from" is not in "present" of a list "env" the entry reads/],
    [(m) => { delete list(m.types[SERVICE]).present; }, /env from "value_source" is not in "present" of a list "env" the entry reads/],
    [(m) => { list(m.types[SERVICE]).present = "value_source"; }, /list "google_cloud_run_v2_service\.template\.containers\.env" present must be a list of attribute paths/],
    [(m) => { list(m.types[SERVICE]).present = ["value_sources"]; }, /unknown attribute "google_cloud_run_v2_service\.template\.containers\.env\.value_sources"/],
    [(m) => { const env = list(m.types[SERVICE]); env.read = env.read.filter((field) => !field.endsWith(".version")); }, /env has a "from", and list "env" does not read "value_source\.secret_key_ref\.version"/],
    [(m) => { m.types[SERVICE].report.bundle.env.port = "LISTEN"; }, /env "port" must be one of its "platform" variables, in a bundle that reads "ports"/],
    [(m) => { delete m.types[SERVICE].report.bundle.ports; }, /env "port" must be one of its "platform" variables, in a bundle that reads "ports"/],
    [(m) => { m.types[SERVICE].report.bundle.env.secretManager = "project"; }, /env secretManager must be a table, beside a "secret"/],
    [(m) => { delete m.types[SERVICE].report.bundle.env.secret; }, /env secretManager must be a table, beside a "secret"/],
    [(m) => { m.types[SERVICE].report.bundle.env.secretManager = { project: "projects" }; }, /env secretManager project "projects" is not in its "ids" list/],
    [(m) => { m.types[SERVICE].report.bundle.env.secretManager.number = "project"; }, /env secretManager has unknown key "number"/],
    [(m) => { m.types[FIRST].report.bundle.env.secretManager.aliases = null; }, /env secretManager aliases needs a "map" the entry reads and a "key" of it/],
    [(m) => { m.types[FIRST].report.bundle.env.secretManager.aliases.map = "metadata.labels"; }, /env secretManager aliases needs a "map" the entry reads and a "key" of it/],
    [(m) => { delete m.types[FIRST].report.bundle.env.secretManager.aliases.key; }, /env secretManager aliases needs a "map" the entry reads and a "key" of it/],
    [(m) => { m.types[FIRST].report.bundle.env.secretManager.aliases.of = "x"; }, /env secretManager aliases has unknown key "of"/],
  ]) {
    const mapping = structuredClone(GOOGLE_MAPPING);
    change(mapping);
    assert.throws(() => validateMapping(mapping, GOOGLE_SPEC), message);
  }
});
