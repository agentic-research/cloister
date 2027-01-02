// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a module makes, and what is made several times over, is read as the root
// module's own resources are (ADR-0073, amendment of 2027-01-02): what each
// value is taken from, through every module on the way, and where the
// configuration writes it out.
//
// The documents are recorded, and then trimmed to what the mappings read: a
// plan of test/fixtures/terraform/google-modules, made before any of it was,
// and the state once all of it is. The table below says of each variable of
// each program what that configuration gives it.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { configurationOf, partsOf } from "../../lib/facts/configuration.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { declaredReport } from "../../lib/facts/report-json.mjs";
import { buildReport, renderReport } from "../../lib/facts/report.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`../../../test/fixtures/terraform/${name}.show.json`, import.meta.url), "utf8"));
const recorded = (name) => fixture(`google-modules/${name}`);
const drafted = (doc, options) => draftCluster(importFacts(doc), { env: "prod", name: "shop", ...options });
const check = (doc, cluster) => buildReport(importFacts(doc), cluster, { env: "prod" });

const text = (value) => ({ value });
const secret = (name) => ({ secret: name, secretKey: "latest" });
const to = (connection, path) => ({ connection, ...(path ? { path } : {}) });
const urls = (...connections) => text(connections.map((name) => `\${CLOISTER_CONNECTION_URL_${name}}`).join(","));

/** Text that the configuration writes out where it is used. */
const WRITTEN = { written: true };
/** Text that it gives a module. Another environment may give its own. */
const GIVEN = { given: true };
/** An address: what one workload answers at, which is taken from that workload alone. */
const of = (address) => ({ workload: address });
/** Anything that may differ by environment, or that the configuration does not say which workload's it is. */
const from = (...names) => ({ names });

const SERVICE = "google_cloud_run_v2_service";
const SECRET = "google_secret_manager_secret";
const API = `module.app.${SERVICE}.api`;
const STORE = `module.app.module.store.${SERVICE}.this`;

const worker = (key) => ({
  LITERAL: [text("plain"), WRITTEN],
  // `each.key`, where the source writes out what there is one of each for.
  KEY: [text(key), WRITTEN],
  FIRST_URL: [to("first"), of(`${SERVICE}.first`)],
  PAIR_URL: [to(`pair-${key}`), from(`${SERVICE}.pair`)],
  PAIR_B_URL: [to("pair-b"), of(`${SERVICE}.pair["b"]`)],
  OWN_PIN: [secret(`pin-${key}`), from(`${SECRET}.each`)],
  PIN_A: [secret("pin-a"), from(`${SECRET}.each["a"]`)],
});
const batch = (index) => ({ LITERAL: [text("plain"), WRITTEN], INDEX: [text(index), WRITTEN], WORKER_URL: [to("worker-a"), of(`${SERVICE}.worker["a"]`)] });
/** The program of the module that is called from four places. */
const store = (mode, location) => ({ LITERAL: [text("plain"), WRITTEN], MODE: [text(mode), GIVEN], LOCATION: [text(location), GIVEN] });

/** Each variable of each program: what a bundle declares of it, and what the configuration takes it from. */
const PROGRAMS = {
  first: {},
  "pair-a": {},
  "pair-b": {},
  "worker-a": worker("a"),
  "worker-b": worker("b"),
  "batch-0": batch("0"),
  "batch-1": batch("1"),
  last: {
    // What a module puts out is followed to what it is: a program, another
    // module's, text that the module is given, or what its caller gave it.
    APP_URL: [to("shop-api"), of(API)],
    STORE_URL: [to("shop-store"), of(STORE)],
    APP_MODE: [text("plain"), GIVEN],
    APP_FIRST: [to("first"), of(`${SERVICE}.first`)],
    // Of an object that holds an address, which part is taken is not known.
    APP_OBJECT_URL: [to("shop-api"), from("module.app.all.url")],
    APP_OBJECT_NOTE: [text("a-note"), from("module.app.all.note")],
    // One call of a module that is called several times over, or all of them.
    EU_URL: [to("regional-europe-west1"), of(`module.regional["eu.1"].${SERVICE}.this`)],
    TWICE_URL: [to("twice-0"), of(`module.twice[0].${SERVICE}.this`)],
    REGIONAL_URLS: [urls("regional-europe-west1", "regional-us-central1"), from("module.regional")],
    WRAPPED_URL: [to("wrapped"), of(`module.wrapped.module.inner.${SERVICE}.this`)],
    // One of what is made several times over, or all of it.
    WORKER_URL: [to("worker-a"), of(`${SERVICE}.worker["a"]`)],
    WORKER_PATH: [to("worker-a", "/jobs"), of(`${SERVICE}.worker["a"]`)],
    WORKER_URLS: [urls("worker-a", "worker-b"), from(`${SERVICE}.worker`)],
    A_WORKER_URL: [to("worker-a"), from(`${SERVICE}.worker`)],
    BATCH_NAME: [text("batch-0"), from("google_cloud_run_v2_job.batch[0]")],
    BATCH_NAMES: [text("batch-0,batch-1"), from("google_cloud_run_v2_job.batch")],
    // An expression that names nothing is the source's own text.
    UPPER: [text("PLAIN"), WRITTEN],
    JSON: [text('{"mode":"plain"}'), WRITTEN],
    TEMPLATE: [text("a-b"), WRITTEN],
    CONDITIONAL: [text("b"), from("var.banner")],
    WORKSPACE: [text("default"), from("terraform.workspace")],
    PATH_HERE: [text("."), from("path.module")],
  },
  "shop-api": {
    LITERAL: [text("plain"), WRITTEN],
    GIVEN_LITERAL: [text("plain"), GIVEN],
    DEFAULT: [text("info"), GIVEN],
    GIVEN_ELEMENT: [text("plain"), GIVEN],
    COMPOSED: [text("plain-info"), GIVEN],
    STORE_MODE: [text("plain"), GIVEN],
    GIVEN_VARIABLE: [text("the-banner-of-the-root"), from("var.banner")],
    GIVEN_LOCAL: [text("a-text-of-a-local"), from("local.motd")],
    GIVEN_URL: [to("first"), of(`${SERVICE}.first`)],
    GIVEN_URL_PATH: [to("first", "/v1"), of(`${SERVICE}.first`)],
    GIVEN_PEER_URL: [to("first"), from('module.app.var.peers["first"]')],
    GIVEN_PEER_NOTE: [text("a-note"), from("module.app.var.peers.note")],
    STORE_URL: [to("shop-store"), of(STORE)],
    STORE_URL_PATH: [to("shop-store", "/v1"), from(STORE, "module.app.local.path")],
    PIN: [secret("shop-pin"), from(`module.app.${SECRET}.pin`)],
    PIN_C: [secret("pin-c"), from(`module.app.${SECRET}.several["c"]`)],
    GIVEN_PIN: [secret("shared-pin"), from(`${SECRET}.shared`)],
  },
  "shop-nightly": { API_URL: [to("shop-api"), of(API)] },
  "shop-store": store("plain", "us-central1"),
  "regional-europe-west1": store("steady", "europe-west1"),
  "regional-us-central1": store("steady", "us-central1"),
  "twice-0": store("given", "us-central1"),
  "twice-1": store("given", "us-central1"),
  wrapped: store("steady", "us-central1"),
};
/** Ones whose text or name the plan shows, though the configuration takes it from a resource, or does not show how it is written. */
const SHOWN = {
  "shop-api": {
    STORE_BY_NUMBER: to("shop-store"),
    PIN_BY_SECRET_ID: secret("shop-pin"),
    MORE_LITERAL: text("one"),
    MORE_BANNER: text("the-banner-of-the-root"),
  },
};
/** The program of which one value is sensitive, so that the provider marks each. */
const HIDDEN = {
  LITERAL: [text("plain"), WRITTEN],
  GIVEN_LITERAL: [text("plain"), from("module.app.var.mode")],
  PASSWORD: [text(""), from("var.password")],
  PHRASE: [text(""), from("module.app.var.phrase")],
  STORE_URL: [to("shop-store"), of(STORE)],
  PIN: [secret("shop-pin"), from(`module.app.${SECRET}.pin`)],
  PIN_BY_SECRET_ID: [secret("shop-pin"), from(`module.app.${SECRET}.pin`)],
};

const each = (table, make) => Object.fromEntries(Object.entries(table).map(([bundle, rows]) => [bundle, Object.fromEntries(Object.entries(rows).flatMap(([name, row]) => {
  const made = make(row, name, bundle);
  return made === undefined ? [] : [[name, made]];
}))]));
const TABLE = { ...PROGRAMS, "shop-hidden": HIDDEN };
const isShown = ({ value, secret: name }) => name === undefined && value !== undefined && !value.includes("${");
const KNOWN_LATER = "and is known only after apply";
const NOT_SHOWN = "and these inputs do not show it";
/** Why a variable's value is not read, where the plan does not show it. */
const notRead = (declared, { names, workload }, why) =>
  `${declared.secret === undefined ? "its value is" : "it reads a secret whose name is"} taken from ${(names ?? [workload]).join(", ")}, ${why}`;

test("a draft has each variable by what the configuration gives it, whatever module writes that", () => {
  const { toml, notes } = drafted(recorded("plan"));
  const env = Object.fromEntries(structuredClone(parseToml(toml)).bundles.map((b) => [b.name, Object.fromEntries((b.external.env ?? []).map(({ name, ...row }) => [name, row]))]));
  const declared = each(TABLE, ([row, { written, given, workload }], _name, bundle) => {
    if (bundle === "shop-hidden" && !written && !workload) return undefined;
    return written || given ? row : workload && to(row.connection);
  });
  Object.assign(declared["shop-api"], { STORE_BY_NUMBER: to("shop-store"), PIN_BY_SECRET_ID: secret("shop-pin") });
  assert.deepEqual(env, declared);
  assert.doesNotMatch(toml, /--with-values: /);

  // What its notes say of a variable: that it is the text it has here, or why it is not drafted.
  const HERE = 'drafted with the text it has in "prod"';
  const said = {};
  for (const note of notes) {
    const [, bundle, names, here, why] = /^"([^"]+)": env (.+?) (?:is|are(?: each)?) (?:(drafted with the text it has in "prod")|not drafted(?:\. Of each)?: (.+))/.exec(note) ?? [];
    for (const name of names?.split(/, and |, | and /) ?? []) (said[bundle] ??= {})[name] = here ?? why;
  }
  const COPIED = "these inputs show its value and not how it is written, so whether it is the same in every environment is not known";
  const expected = each(TABLE, ([row, source], _name, bundle) => {
    if (source.given) return HERE;
    if (!source.names) return undefined;
    if (bundle === "shop-hidden") return notRead(row, source, NOT_SHOWN);
    return isShown(row) ? `it is taken from ${source.names.join(", ")}, which may differ by environment` : notRead(row, source, KNOWN_LATER);
  });
  Object.assign(expected["shop-api"], { MORE_LITERAL: COPIED, MORE_BANNER: COPIED });
  assert.deepEqual(said, Object.fromEntries(Object.entries(expected).filter(([, rows]) => Object.keys(rows).length > 0)));
});

/** The cluster that declares what the table says, drafted from the plan, with each connection that a row of it is bound to or names. */
async function declaring() {
  const rows = { ...each(TABLE, ([row]) => row), "shop-api": { ...each(TABLE, ([row]) => row)["shop-api"], ...SHOWN["shop-api"] } };
  const file = parseToml(drafted(recorded("plan")).toml);
  file.connections = [];
  for (const bundle of file.bundles) {
    bundle.external.env = Object.entries(rows[bundle.name]).map(([name, row]) => ({ name, ...row }));
    const reached = bundle.external.env.flatMap(({ connection, value = "" }) => [...(connection ? [connection] : []), ...[...value.matchAll(/_URL_([^}]+)}/g)].map(([, name]) => name)]);
    for (const name of new Set(reached)) file.connections.push({ from: bundle.name, name, appProtocol: "art.http", targets: [{ env: "prod", bundle: name, port: "http1" }] });
  }
  return parseTomlToCluster(stringifyToml(file));
}
function foundIn({ findings }) {
  const found = { variables: {}, connections: {} };
  for (const { kind, value, connection, matched, reason } of findings) {
    if (value?.field === "env") (found.variables[value.bundle] ??= {})[value.name] = kind === "evidenced" ? [kind] : [kind, matched ?? reason];
    if (connection) found.connections[`${connection.from} → ${connection.name}`] = kind;
  }
  return found;
}

test("one cluster.toml is held to the plan and to the state, and to what either shows of each variable and each call", async () => {
  const cluster = await declaring();
  const EVIDENCED = ["evidenced"];
  const shown = each(SHOWN, () => EVIDENCED);
  const withRows = (found) => Object.fromEntries(Object.entries({ ...found, "shop-api": { ...found["shop-api"], ...shown["shop-api"] } }).filter(([, rows]) => Object.keys(rows).length > 0));

  for (const name of ["plan", "state"]) assert.deepEqual(check(recorded(name), cluster).findings.filter(({ kind }) => kind === "undeclared" || kind === "contradicted"), [], name);

  const plan = foundIn(check(recorded("plan"), cluster));
  assert.deepEqual(plan.variables, withRows(each(TABLE, ([row, source], _name, bundle) => {
    if (source.written) return EVIDENCED;
    if (bundle === "shop-hidden") return ["unknown", notRead(row, source, NOT_SHOWN)];
    return isShown(row) ? EVIDENCED : ["unknown", notRead(row, source, KNOWN_LATER)];
  })));
  // A call is found by what the configuration takes an address from, where it is one workload's.
  const calls = Object.fromEntries(cluster.connections.map(({ from: caller, name }) => {
    const rows = [...Object.values(TABLE[caller]), ...Object.values(SHOWN[caller] ?? {}).map((row) => [row, of(name)])];
    return [`${caller} → ${name}`, rows.some(([row, { workload }]) => workload !== undefined && row.connection === name) ? "evidenced" : "unknown"];
  }));
  assert.deepEqual(plan.connections, calls);
  assert.deepEqual(Object.keys(calls).filter((call) => calls[call] === "unknown").sort(), ["last → regional-us-central1", "last → worker-b", "worker-a → pair-a"]);

  // Once all of it is made, each address is known. What is sensitive is not read.
  const state = foundIn(check(recorded("state"), cluster));
  assert.deepEqual(state.variables, withRows(each(TABLE, (_row, _name, bundle) => (bundle === "shop-hidden"
    ? ["unknown", "its env list is marked sensitive, in whole or in part, and was not read"]
    : EVIDENCED))));
  assert.deepEqual(state.connections, Object.fromEntries(Object.keys(calls).map((call) => [call, call === "shop-hidden → shop-store" ? "unknown" : "evidenced"])));
});

test("what a module calls sensitive is in no draft and no report, though its caller writes it out", async () => {
  const cluster = await declaring();
  for (const doc of [recorded("plan"), recorded("state")]) {
    assert.match(JSON.stringify(doc), /FIXTURE-SENSITIVE-LITERAL/);
    const report = check(doc, cluster);
    for (const said of [drafted(doc), drafted(doc, { withValues: true }), renderReport(report), declaredReport(report)]) assert.doesNotMatch(JSON.stringify(said), /FIXTURE-SENSITIVE/);
  }
});

test("what a module is given is said to be this environment's, be it a secret's name or a whole object", () => {
  const notes = (doc, bundle) => drafted(doc).notes.filter((note) => note.startsWith(`"${bundle}": env`)).map((note) => note.slice(`"${bundle}": `.length));
  const SECRET_HERE = 'is drafted with the name and key its secret has in "prod". Where another environment names it otherwise, a [[bundles.placements.secrets]] row on the placement there says how';
  const LITERALS = {};

  // A secret's name, which the caller takes from a variable, and then writes out.
  const doc = fixture("google-variables/plan");
  const { app } = doc.configuration.root_module.module_calls;
  const { secret_key_ref: [reads] } = app.module.resources[0].expressions.template[0].containers[0].env.find(({ name }) => name.constant_value === "DB_PASSWORD").value_source[0];
  for (const given of [{ references: ["var.db_secret"] }, LITERALS]) {
    app.expressions.secret = given;
    assert.deepEqual(notes(doc, "app"), [`env DB_PASSWORD ${SECRET_HERE}`]);
  }
  // Where the module writes it out, every environment has it.
  reads.secret = LITERALS;
  assert.deepEqual(notes(doc, "app"), []);

  // A Kubernetes object that is written out whole, and then given to a module so.
  const held = fixture("kubernetes-variables-plan");
  assert.deepEqual(notes(held, "written"), []);
  const WHOLE = "kubernetes_manifest.written";
  for (const rows of [held.planned_values.root_module.resources, held.resource_changes]) rows.find((r) => r.address === WHOLE).address = `module.app.${WHOLE}`;
  const { root_module: root } = held.configuration;
  const written = root.resources.find((r) => r.address === WHOLE);
  root.module_calls = { app: { expressions: { manifest: written.expressions.manifest }, module: { resources: [{ ...written, expressions: { manifest: { references: ["var.manifest"] } } }] } } };
  root.resources = root.resources.filter((r) => r !== written);
  assert.deepEqual(notes(held, "written"), [
    'env LEVEL is drafted with the text it has in "prod". These inputs do not show that it is the same in every environment: check it',
    `env LITERAL ${SECRET_HERE}`,
  ]);
});

test("a value that is withheld is said to be taken from an expression that names nothing, where that is so", () => {
  const doc = recorded("plan");
  const hidden = doc.configuration.root_module.module_calls.app.module.resources.find((r) => r.address === `${SERVICE}.hidden`);
  hidden.expressions.template[0].containers[0].env.find(({ name }) => name.constant_value === "LITERAL").value = {};
  const said = drafted(doc).notes.filter((note) => note.startsWith('"shop-hidden": env LITERAL '));
  assert.deepEqual(said, ['"shop-hidden": env LITERAL is not drafted: its value is taken from an expression that names nothing, and these inputs do not show it']);
});

test("a grant that a module makes is joined to its service by what the configuration takes its name from", async () => {
  const cluster = await declaring();
  const granted = (doc) => {
    const { kind, principal, reason } = check(doc, cluster).findings.find(({ access }) => access?.from === "shop-api" && access.to === "shop-store");
    return [kind, principal ?? reason];
  };
  const CALLER = "serviceAccount:shop-api@example-project.iam.gserviceaccount.com";
  const doc = recorded("plan");
  assert.deepEqual(granted(doc), ["evidenced", CALLER]);
  // So it is where the service's name is known only after apply.
  const ROW = `module.app.${SERVICE}_iam_member.api_calls_store`;
  delete doc.planned_values.root_module.resources.find((r) => r.address === ROW).values.name;
  doc.resource_changes.find((r) => r.address === ROW).change.after_unknown.name = true;
  assert.deepEqual(granted(doc), ["evidenced", CALLER]);
  // That is what the configuration says, and nothing else here does.
  delete doc.configuration.root_module.module_calls.app.module.module_calls.store.module.outputs.name;
  assert.deepEqual(granted(doc), ["unknown", `no invoker row in these inputs names ${CALLER}; a row made elsewhere is not visible here`]);
});

// ── one expression at a time ────────────────────────────────────────────────

/** `names` as a tool writes them: each as it is named, and then each shorter form of it, down to the thing itself. Of a module's call, that has its key. */
const named = (...names) => ({ references: names.flatMap((name) => {
  const [itself] = name.match(/^(?:module\.[^.[]+(?:\[[^\]]+\])?|(?:(?:data|ephemeral)\.)?[^.[]+\.[^.[]+)/);
  const forms = [name];
  while (forms.at(-1) !== itself) forms.push(forms.at(-1).replace(/(?:\.[^.[]+|\[[^\]]+\])$/, ""));
  return forms;
}) });
const literal = (value) => ({ constant_value: value });

/**
 * What the value of `t.x` is taken from: the address of each resource, anything
 * else in parentheses, and in quotes what gives it the source's own text. It is
 * in the root module, or in `module.m`, where `module` is the rest of that
 * module and `call` how it is called.
 */
function takenFrom(value, { module, call, calls = {}, variables, ...resource } = {}) {
  const resources = [{ address: "t.x", expressions: { value }, ...resource }];
  const root = module === undefined ? { resources, variables, module_calls: calls } : { module_calls: { ...calls, m: { expressions: {}, ...call, module: { ...module, resources } } } };
  const { references, unresolved, given } = configurationOf({ root_module: root })(module === undefined ? "t.x" : "module.m.t.x").expressions.value;
  return [...references, ...unresolved.map((name) => `(${name})`), ...given.map((name) => `"${name}"`)];
}

test("in the root module a value is taken from what its expression names", () => {
  for (const [what, value, expected, more] of [
    ["a service", named("google_x.y.uri"), ["google_x.y"]],
    ["one of several, by its key", named('google_x.y["a.b"].uris[0]'), ['google_x.y["a.b"]']],
    ["one of them, and all of them", named("google_x.y[0].uri", "google_x.y"), ["google_x.y", "google_x.y[0]"]],
    ["a lookup", named("data.google_x.y.uri"), ["data.google_x.y"]],
    ["a variable, which may be given from outside, whatever its default", named("var.a"), ["(var.a)"], { variables: { a: { default: "text" } } }],
    ["a part of one", named("var.a.b[0]"), ["(var.a.b[0])"]],
    ["a local, whose expression a plan does not show", named("local.a"), ["(local.a)"]],
    ["the workspace, and where the module is", named("terraform.workspace", "path.module"), ["(path.module)", "(terraform.workspace)"]],
    ["a kind of thing that is not known here", named("ephemeral.google_x.y.data"), ["(ephemeral.google_x.y.data)"]],
    ["a module that is not there", named("module.a.b"), ["(module.a.b)"]],
    ["a name that every object has", named("module.constructor.name"), ["(module.constructor.name)"]],
    ["nothing", {}, []],
    ["nothing, by a list of no names", { references: [] }, []],
    ["what there is one of each for, where that is written out", named("each.value.a"), [], { for_each_expression: literal({ a: { a: "text" } }) }],
    ["the same, where no expression of it names anything", named("each.key"), []],
    ["the same, where it is taken from a variable", named("each.key"), ["(each.key)"], { for_each_expression: named("var.a") }],
    ["the same, where it is taken from what is made", named("each.value.uri"), ["(each.value.uri)"], { for_each_expression: named("google_x.y") }],
    ["which one of so many, where that is written out", named("count.index"), [], { count_expression: literal(2) }],
    ["the same, where a variable says how many", named("count.index"), ["(count.index)"], { count_expression: named("var.a") }],
  ]) assert.deepEqual(takenFrom(value, more), expected, what);
});

test("in a module it is taken from what its caller gives, and from what other modules put out", () => {
  const A = named("var.a");
  const given = (a) => ({ module: {}, call: { expressions: { a } } });
  const inner = (outputs, expressions = {}) => ({ expressions, module: { outputs: Object.fromEntries(Object.entries(outputs).map(([name, expression]) => [name, { expression }])), resources: [] } });
  for (const [what, value, more, expected] of [
    ["its own service", named("google_x.y.uri"), given({}), ["module.m.google_x.y"]],
    ["its own lookup", named("data.google_x.y[0].uri"), given({}), ["module.m.data.google_x.y[0]"]],
    ["its own local, and where it is itself", named("local.a", "path.module"), given({}), ["(module.m.local.a)", "(module.m.path.module)"]],
    ["the workspace, which is no module's", named("terraform.workspace"), given({}), ["(terraform.workspace)"]],
    ["text that its caller writes out", A, given(literal("text")), ['"module.m.var.a"']],
    ["text that its caller makes of text", A, given({}), ['"module.m.var.a"']],
    ["a variable of its caller's", A, given(named("var.b")), ["(var.b)"]],
    ["a service of its caller's", A, given(named("google_x.y.uri")), ["google_x.y"]],
    ["what it is given two things for", named("var.a", "var.b"), { module: { variables: { b: { default: "text" } } }, call: { expressions: { a: named("google_x.y.uri") } } }, ["google_x.y", '"module.m.var.b"']],
    ["a part of text that its caller writes out", named("var.a.b"), given(literal({ b: "text" })), ['"module.m.var.a"']],
    ["a part of a part of it", named('var.a["b"][0]'), given(literal({ b: ["text"] })), ['"module.m.var.a"']],
    ["a part of what holds a service's address", named('var.a["b"]'), given(named("google_x.y.uri")), ['(module.m.var.a["b"])']],
    ["what its caller leaves as the module has it", A, { module: { variables: { a: { default: null } } } }, ['"module.m.var.a"']],
    ["what its caller gives in place of that", A, { ...given(named("google_x.y.uri")), module: { variables: { a: { default: null } } } }, ["google_x.y"]],
    ["what nothing gives a value", A, { module: { variables: { a: {} } } }, ["(module.m.var.a)"]],
    ["what there is one call of each for, where that is written out", A, { ...given(named("each.value")), call: { expressions: { a: named("each.value") }, for_each_expression: literal({ b: "text" }) } }, ['"module.m.var.a"']],
    ["the same, where it is taken from a variable of the caller's", A, { ...given({}), call: { expressions: { a: named("each.value") }, for_each_expression: named("var.b") } }, ["(each.value)"]],
    ["what it is made of each of, which its caller writes out", named("each.value"), { ...given(literal(["text"])), for_each_expression: A }, ['"module.m.var.a"']],
    ["another module's service, which its caller gives it", A, { ...given(named("module.n.url")), calls: { n: inner({ url: named("google_x.y.uri") }) } }, ["module.n.google_x.y"]],
    ["one call of several of that module", A, { ...given(named('module.n["b"].url')), calls: { n: inner({ url: named("google_x.y.uri") }) } }, ['module.n["b"].google_x.y']],
    ["two of them", A, { ...given(named('module.n["b"].url', 'module.n["c"].url')), calls: { n: inner({ url: named("google_x.y.uri") }) } }, ['module.n["b"].google_x.y', 'module.n["c"].google_x.y']],
    ["one of them, and all of them", A, { ...given(named('module.n["b"].url', "module.n")), calls: { n: inner({ url: named("google_x.y.uri") }) } }, ['module.n["b"].google_x.y', "(module.n)"]],
    ["what that module is given for it", A, { ...given(named("module.n.url")), calls: { n: inner({ url: A }, { a: literal("text") }) } }, ['"module.n.var.a"']],
    ["text that it puts out", A, { ...given(named("module.n.url")), calls: { n: inner({ url: {} }) } }, ['"module.m.var.a"']],
    ["a part of what it puts out", A, { ...given(named("module.n.all.url")), calls: { n: inner({ all: named("google_x.y.uri") }) } }, ["(module.n.all.url)"]],
    ["one of several that it puts out", A, { ...given(named('module.n.all["url"]')), calls: { n: inner({ all: named("google_x.y.uri") }) } }, ['(module.n.all["url"])']],
    ["what it does not put out", A, { ...given(named("module.n.url")), calls: { n: inner({}) } }, ["(module.n.url)"]],
    ["a module of its own", named("module.n.url"), { module: { module_calls: { n: inner({ url: named("google_x.y.uri") }) } } }, ["module.m.module.n.google_x.y"]],
    ["what leads to itself, which no tool takes", A, { ...given(named("module.m.b")), module: { outputs: { b: { expression: A } } } }, ["(module.m.b)"]],
  ]) assert.deepEqual(takenFrom(value, more), expected, what);
});

test("an expression is read once in each module, however many ways lead to it", () => {
  let reads = 0;
  const counted = (expression) => Object.defineProperty({}, "references", { enumerable: true, get: () => { reads += 1; return expression.references; } });
  // Each module puts out what it is given twice, and is given what the one before it puts out.
  const LAST = 8;
  const calls = Object.fromEntries(Array.from({ length: LAST + 1 }, (_, n) => {
    const before = () => counted(named(n === 0 ? "google_x.y.uri" : `module.m${n - 1}.url`));
    return [`m${n}`, { expressions: { a: before(), b: before() }, module: { outputs: { url: { expression: counted(named("var.a", "var.b")) } }, resources: [] } }];
  }));
  const root = { resources: [{ address: "t.x", expressions: { value: counted(named(`module.m${LAST}.url`)) } }], module_calls: calls };
  const { value } = configurationOf({ root_module: root })("t.x").expressions;
  // What it comes to is there once as well, with what is named of it.
  assert.deepEqual(value, { references: ["google_x.y"], unresolved: [], given: [], named: [{ address: "google_x.y", named: ["uri"] }] });
  assert.ok(reads <= 3 * (1 + 3 * (LAST + 1)), `${reads} reads`);
});

test("each part of a resource's configuration is read, and what is no expression stays as it is", () => {
  const LIKE_ONE = { constant_value: { references: ["google_x.y"], empty: {} } };
  const service = { references: ["google_x.y"], unresolved: [], given: [], named: [{ address: "google_x.y", named: [] }] };
  const expressions = { attribute: named("google_x.y"), block: [{ inner: named("google_x.y") }], single: { inner: named("google_x.y") }, LIKE_ONE, odd: [null, "text"], none: null };
  const read = configurationOf({ root_module: { resources: [{ address: "t.x", expressions }] } })("t.x");
  assert.deepEqual(read.expressions, { ...expressions, attribute: service, block: [{ inner: service }], single: { inner: service } });
  assert.deepEqual(read.references, { attribute: ["google_x.y"], block: ["google_x.y"], single: ["google_x.y"] });
});

test("an address says which module makes a thing, what it is, and which one of several", () => {
  for (const [address, expected] of [
    ["google_x.y", { calls: [], written: "google_x.y", type: "google_x" }],
    ["google_x.y[10]", { calls: [], written: "google_x.y", type: "google_x" }],
    ["data.google_x.y", { calls: [], written: "data.google_x.y", type: "data.google_x" }],
    ["google_x.café-1", { calls: [], written: "google_x.café-1", type: "google_x" }],
    ["google_x._y", { calls: [], written: "google_x._y", type: "google_x" }],
    ['module.a["b.c"].module.d[0].google_x.y["]"]', { calls: [{ name: "a", key: '["b.c"]' }, { name: "d", key: "[0]" }], written: "google_x.y", type: "google_x" }],
    ['module.a["\\"]["].data.google_x.y', { calls: [{ name: "a", key: '["\\"]["]' }], written: "data.google_x.y", type: "data.google_x" }],
    ...["", "google_x", "google_x:y", "google_x.y.z", "google_x.y.", "google_x.1y", "google_x.y[a]", "module", "module.a", "module.a.b", "data.google_x", "var.a", "local.a", "each.key", "count.index", "path.module", "terraform.workspace"].map((none) => [none, undefined]),
  ]) assert.deepEqual(partsOf(address), expected, address);
});

test("of a configuration that does not show a resource, nothing is said of it", () => {
  for (const configuration of [{}, { root_module: null }, { root_module: {} }, { root_module: { resources: null } }, { root_module: { resources: {} } }, { root_module: { resources: [null, { address: "t.x" }] } }, { root_module: { module_calls: { m: {} } } }]) {
    for (const address of ["t.x", "module.m.t.x", "module.n.t.x", "nothing"]) assert.equal(configurationOf(configuration)(address), undefined, `${JSON.stringify(configuration)} ${address}`);
  }
  // Nor of one that another module has, by the same name.
  const of = (address) => ({ address, expressions: { value: named("google_x.y") } });
  const read = configurationOf({ root_module: { resources: [of("t.x")], module_calls: { m: { expressions: {}, module: { resources: [of("t.y")] } } } } });
  for (const address of ["t.y", "module.m.t.x", "module.n.t.x", "module.n.t.y", "module.m.module.m.t.y"]) assert.equal(read(address), undefined, address);
  // Each call of a module has things of its own.
  for (const call of ["module.m", "module.m[0]", 'module.m["a.b"]']) assert.deepEqual(read(`${call}.t.y`).references, { value: [`${call}.google_x.y`] });
});
