// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What gen/trim-plan-fixture.mjs keeps of a plan or a state (ADR-0073), held
// to each document in the tree that OpenTofu rendered.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { SHIPPED } from "../../cli/lib/facts/cloudflare.mjs";
import { importFacts } from "../../cli/lib/facts/import.mjs";
import { trimmed } from "../trim-plan-fixture.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
// Written by hand, each for what its own tests read.
const BY_HAND = ["test/fixtures/terraform/cloudflare-state.show.json", "test/fixtures/terraform/google-state.show.json"];
const RENDERED = execFileSync("git", ["-C", ROOT, "ls-files", "--", "*.show.json"], { encoding: "utf8" })
  .split("\n")
  .filter((file) => file && !BY_HAND.includes(file));
const textOf = (file) => readFileSync(`${ROOT}${file}`, "utf8");
const google = () => JSON.parse(textOf("test/fixtures/terraform/google-plan.show.json"));
const trim = (doc) => `${JSON.stringify(trimmed(doc), null, 2)}\n`;

test("every recorded document is what the trimmer makes of it, so each can be made again from a fresh render", () => {
  assert.ok(RENDERED.length >= 6, `found ${RENDERED.length} documents`);
  for (const file of RENDERED) assert.equal(trim(JSON.parse(textOf(file))), textOf(file), file);
});

const CONSTANT = { constant_value: "x" };
const REFERENCE = { references: ["var.unread"] };
// The keys of the maps the mappings read: a map is kept whole, and the rest of a document block by block.
const MAPS = new Set(SHIPPED.mappedEntries().flatMap(([, { maps = [], lists = [] }]) => [...maps, ...lists.flatMap((list) => list.maps ?? [])]).map((path) => path.split(".").at(-1)));

/** `node` with what no mapping reads put into each of its blocks: a block, and attributes named almost as the ones that are there. */
function withUnread(node, value, key) {
  if (Array.isArray(node)) return node.map((item) => withUnread(item, value, key));
  if (node === null || typeof node !== "object" || Object.hasOwn(node, "references") || Object.hasOwn(node, "constant_value") || MAPS.has(key)) return node;
  const names = Object.keys(node).flatMap((k) => [k.slice(0, -1), `${k}_unread`]).filter((k) => !Object.hasOwn(node, k));
  return {
    ...Object.fromEntries(names.map((k) => [k, value])),
    ...Object.fromEntries(Object.entries(node).map(([k, v]) => [k, withUnread(v, value, k)])),
    unread: [{ of: value }],
  };
}

// Where an expression itself is read, and not only that it is written.
const READ_THERE = new Set(SHIPPED.mappedEntries().flatMap(([, { configLists = [] }]) => configLists.flatMap(({ path, fields }) => fields.map((field) => `${path}.${field}`))));
/** `expression` as a render has it, where the trimmer keeps of a text only that it is there. */
const asText = (expression) => (Object.keys(expression).length === 0 ? CONSTANT : expression);
const eachOf = (object, of) => Object.fromEntries(Object.entries(object ?? {}).map(([key, value]) => [key, of(value)]));

/** A block of a resource's configuration as a render has it. Of an expression that is read, `{}` says that it names nothing. */
const wholeBlock = (block, at = "") => Object.fromEntries(Object.entries(block).map(([key, value]) => {
  const path = at ? `${at}.${key}` : key;
  if (Array.isArray(value)) return [key, value.map((inner) => wholeBlock(inner, path))];
  return [key, READ_THERE.has(path) ? value : asText(value)];
}));

/** A resource's configuration with what is not read: a constant where the trimmer keeps only that an attribute is written, and what no mapping names. */
function wholeExpressions(expressions) {
  const constants = wholeBlock(expressions);
  return { ...Object.fromEntries(Object.keys(constants).map((k) => [`${k}_named`, REFERENCE])), ...withUnread(constants, CONSTANT) };
}

/** What there is one of each for, of a resource or a module's call, where the trimmer keeps it. */
const wholeEach = ({ for_each_expression: each, count_expression: count }) => ({ ...(each ? { for_each_expression: asText(each) } : {}), ...(count ? { count_expression: asText(count) } : {}) });

/** A module's configuration with what is not read: in each resource, beside each variable, output and argument, and another module, of which nothing is made. `more` is what else it has of resources. */
function wholeModule({ resources = [], variables, outputs, module_calls: calls }, more = []) {
  const whole = resources.map((r) => ({ ...r, ...wholeEach(r), mode: "managed", schema_version: 1, expressions: wholeExpressions(r.expressions) }));
  const unread = whole.length > 0 ? notRead(whole) : [];
  return {
    resources: [...whole, ...unread, ...more],
    variables: { ...eachOf(variables, (variable) => ({ ...variable, ...(variable.default === null ? { default: "x" } : {}), description: "x" })), unread: { default: "x" } },
    outputs: { ...eachOf(outputs, (output) => ({ ...output, description: "x" })), unread: { expression: REFERENCE, sensitive: true } },
    module_calls: {
      ...eachOf(calls, (call) => ({ ...call, ...wholeEach(call), source: "./x", expressions: { ...eachOf(call.expressions, asText), unread: CONSTANT, named: REFERENCE }, module: wholeModule(call.module) })),
      unread: { source: "./unread", expressions: { unread: REFERENCE }, module: { resources: [...whole, ...unread], outputs: { unread: { expression: REFERENCE } } } },
    },
  };
}

/** Two rows that are not read: one of a type no mapping reads, and a data source of a type that is read of a resource alone. */
function notRead(rows) {
  const row = rows.find(({ mode }) => mode === "managed");
  return [
    { ...structuredClone(row), address: "google_storage_bucket.assets", type: "google_storage_bucket", name: "assets" },
    { ...structuredClone(row), address: "data.google_cloud_run_v2_job.assets", mode: "data", type: "google_cloud_run_v2_job", name: "assets" },
  ];
}

test("of a whole document the trimmer leaves the recorded one, which reads the same", () => {
  for (const file of RENDERED) {
    const doc = JSON.parse(textOf(file));
    const { resources } = (doc.planned_values ?? doc.values).root_module;
    const looked = doc.prior_state?.values.root_module.resources ?? [];
    const [made, waiting] = ["managed", "data"].map((mode) => resources.filter((r) => r.mode === mode));
    for (const r of [...resources, ...looked]) Object.assign(r, { schema_version: 1, values: withUnread(r.values, "x"), sensitive_values: withUnread(r.sensitive_values, true) });
    // What a plan had before it: what the configuration looked up, and each resource that is there already.
    if (doc.planned_values) doc.prior_state = { format_version: "1.0", values: { outputs: {}, root_module: { resources: [...looked, ...structuredClone(made), ...notRead(resources)] } } };
    resources.push(...notRead(resources));
    doc.terraform_version = "1.10.7";
    if (doc.planned_values) {
      const changes = doc.resource_changes;
      for (const c of changes) c.change = { actions: ["create"], before: null, after_unknown: withUnread(c.change.after_unknown, true) };
      changes.push(...notRead(changes), { ...structuredClone(changes[0]), deposed: "0bd3a1f4" });
      const lookups = [...looked, ...waiting].map(({ address, mode, type, name }) => ({ address, mode, type, name, expressions: { project_id: CONSTANT } }));
      doc.configuration = { provider_config: { google: { name: "google", expressions: { project: CONSTANT } } }, root_module: wholeModule(doc.configuration.root_module, lookups) };
      doc.variables = { unread: { value: "x" } };
    }
    // As it is read from a file: no part of it is another one too.
    const rendered = JSON.parse(JSON.stringify(doc));
    assert.equal(trim(rendered), textOf(file), file);
    assert.deepEqual(importFacts(rendered).facts, importFacts(JSON.parse(textOf(file))).facts, file);
  }
});

test("of an expression its references or its constant are kept where they are read, and that it is written where a value is", () => {
  const doc = google();
  const at = (rows) => rows.find((r) => r.address === "google_cloud_run_v2_service.reconciler");
  const { expressions } = at(doc.configuration.root_module.resources);
  const image = { references: ["google_artifact_registry_repository.images.name", "google_artifact_registry_repository.images"] };
  Object.assign(expressions, { description: REFERENCE, location: REFERENCE });
  Object.assign(expressions.template[0].containers[0], { image, name: { constant_value: "app" }, working_dir: CONSTANT });
  const kept = trimmed(doc);
  const { description, location, template } = at(kept.configuration.root_module.resources).expressions;
  assert.deepEqual({ description, location, template }, {
    description: undefined,
    location: {},
    template: [{ containers: [{ image, name: { constant_value: "app" }, ports: [{ container_port: {}, name: { constant_value: "h2c" } }] }] }],
  });
  // What is known only after apply is kept in the blocks it is in.
  assert.deepEqual(at(kept.resource_changes).change, {
    after_unknown: { id: true, template: [{ containers: [{ env: [], ports: [{}], resources: true }], service_account: true, volumes: [], vpc_access: [] }], uri: true, urls: true },
  });
});

test("what a plan says of itself is kept: that it failed, or whether it is complete", () => {
  for (const itself of [{ errored: true, complete: false }, { errored: false, complete: true }]) {
    assert.deepEqual(trimmed({ ...google(), ...itself, applyable: true }), { ...google(), ...itself });
  }
});

test("what the configuration of a module looked up is kept as what the root module did", () => {
  for (const [name, rootOf] of [["plan", (doc) => doc.prior_state.values], ["state", (doc) => doc.values]]) {
    const doc = JSON.parse(textOf(`test/fixtures/terraform/google-addresses/${name}.show.json`));
    const inModule = structuredClone(doc);
    const { resources } = rootOf(doc).root_module;
    const looked = resources.filter(({ mode }) => mode === "data");
    assert.equal(looked.length, 3, name);
    for (const r of looked) r.address = `module.app.${r.address}`;
    rootOf(inModule).root_module = { resources: resources.filter(({ mode }) => mode !== "data"), child_modules: [{ address: "module.app", resources: looked }] };
    rootOf(doc).root_module.resources = [...resources.filter(({ mode }) => mode !== "data"), ...looked];
    const kept = trimmed(inModule);
    assert.deepEqual(kept, doc, name);
    assert.deepEqual(importFacts(kept).facts, importFacts(inModule).facts, name);
  }
});

test("a resource in a module is kept as one of the root module is, and its configuration in the module that has it", () => {
  const doc = google();
  const { resources } = doc.planned_values.root_module;
  for (const r of [...resources, ...doc.resource_changes]) r.address = `module.app.${r.address}`;
  const inModule = {
    ...doc,
    planned_values: { root_module: { child_modules: [{ address: "module.app", resources }] } },
    configuration: { root_module: { module_calls: { app: { source: "./app", module: { resources: doc.configuration.root_module.resources } } } } },
  };
  const kept = trimmed(inModule);
  assert.deepEqual(kept, { ...doc, configuration: { root_module: { resources: [], module_calls: { app: { expressions: {}, module: doc.configuration.root_module } } } } });
  assert.deepEqual(importFacts(kept).facts, importFacts(inModule).facts);
});
