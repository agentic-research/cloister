// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The round trip keeps every value the parser reads. For each key the
// published cluster.toml schema offers, at each value it can take, a file
// that sets it is read the way the parser reads a file (readClusterShape),
// written back by clusterToToml, and read again, and the two Clusters are the
// same. `cloister cluster generate` writes a cluster.toml back in canonical
// form, so a value the writer leaves out is erased from the operator's file:
// `[gateway.policy] requireInterlock = true`, with no other policy field,
// read back as false, which turned the policy off.
//
// The cases are generated from the schema, so a field added to cluster.capnp
// is a case here once it is published, and a writer that leaves it out fails.
// No case is skipped: a file the schema accepts and the parser's read refuses
// is a disagreement between the two, and fails here too.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { isDeepStrictEqual } from "node:util";
import { stringify as stringifyToml } from "smol-toml";

import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { readClusterShape } from "../../lib/cluster/toml-to-cluster.mjs";
import { tomlSchema } from "../../lib/cluster/toml-schema.mjs";
import { isTable, resolve, resolveNamed, ROOT } from "../../lib/cluster/toml-shape.mjs";
import { validate } from "../../../gen/lib/json-schema-subset.mjs";

const SCHEMA = tomlSchema();

/** The name every generated row and keyed table is given. */
const NAME = "probe";

/** The least value a required field takes: a union's first word, a table's least, a name. */
function least(node) {
  const schema = resolve(node, SCHEMA);
  if (Array.isArray(schema.enum)) return schema.enum[0];
  if (schema.type === "object") return minimal(schema);
  if (schema.type === "string") return NAME;
  throw new Error(`a required field of type ${schema.type}: this test gives none a value yet`);
}

/**
 * The least table of `schema`: each field it requires, and a name where it
 * has one. Every row the parser reads is named, and the writer keys some
 * tables by the name (`[inputs.<name>]`).
 */
function minimal(schema) {
  const table = {};
  for (const key of schema.required ?? []) table[key] = least(schema.properties[key]);
  const name = schema.properties?.name;
  if (!Object.hasOwn(table, "name") && name !== undefined && resolve(name, SCHEMA).type === "string") table.name = NAME;
  return table;
}

/**
 * The word a union's table goes with: `[bundles.external]` is written beside
 * `kind = "external"`. The schema writes each member as a `oneOf` branch whose
 * tag field is a `const`, and the member's table is the field of that name.
 */
function wordFor(schema, key) {
  for (const branch of schema.oneOf ?? []) {
    for (const [tagKey, tag] of Object.entries(branch.properties ?? {})) {
      if (tag?.const === key) return [tagKey, key];
    }
  }
  return null;
}

/** Each case: a file that sets one key, and where. */
const cases = [];
/** Each `<definition>.<field>` a case sets. */
const covered = new Set();

/**
 * Add a case for each value `node` can hold. `place(value)` returns a file
 * with `value` where the node is; `path` names that place; `owner` is the
 * definition whose field the node is, and `chain` the definitions above it.
 */
function visit(node, place, path, owner, chain) {
  const { name, schema } = resolveNamed(node, SCHEMA);
  const self = name ?? owner;
  if (name !== null) {
    if (chain.includes(name)) throw new Error(`${path}: ${name} holds itself, and this test writes no recursive table`);
    chain = [...chain, name];
  }
  // A field written in more than one shape: each shape is a case.
  if (Array.isArray(schema.oneOf) && !schema.properties) {
    schema.oneOf.forEach((branch, i) => visit(branch, place, `${path}<${i}>`, self, chain));
    return;
  }
  if (Array.isArray(schema.enum)) {
    for (const word of schema.enum) cases.push({ path: `${path} = ${JSON.stringify(word)}`, doc: place(word) });
    return;
  }
  switch (schema.type) {
    case "string":
      cases.push({ path, doc: place("v1") });
      return;
    case "integer":
    case "number":
      cases.push({ path, doc: place(Math.max(7, schema.minimum ?? 0)) });
      return;
    case "boolean":
      cases.push({ path: `${path} = true`, doc: place(true) });
      cases.push({ path: `${path} = false`, doc: place(false) });
      return;
    case "array":
      visit(schema.items, (value) => place([value]), `${path}[0]`, self, chain);
      return;
    case "object": {
      const base = minimal(schema);
      cases.push({ path: `${path} {}`, doc: place(structuredClone(base)) });
      if (isTable(schema.additionalProperties)) {
        visit(schema.additionalProperties, (value) => place({ ...structuredClone(base), [NAME]: value }), `${path}.${NAME}`, self, chain);
      }
      for (const [key, field] of Object.entries(schema.properties ?? {})) {
        covered.add(`${self}.${key}`);
        const word = wordFor(schema, key);
        visit(field, (value) => {
          const table = structuredClone(base);
          table[key] = value;
          if (word) table[word[0]] = word[1];
          return place(table);
        }, path ? `${path}.${key}` : key, self, chain);
      }
      return;
    }
    default:
      throw new Error(`${path}: a field of type ${schema.type}, which this test gives no value yet`);
  }
}

visit(SCHEMA, (value) => value, "", ROOT, []);

/** Every definition the published schema reaches from its root. */
function definitionsReached() {
  const reached = new Set();
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isTable(node)) return;
    if (typeof node.$ref === "string") {
      const { name } = resolveNamed(node, SCHEMA);
      if (!reached.has(name)) {
        reached.add(name);
        walk(SCHEMA.$defs[name]);
      }
      return;
    }
    for (const [key, value] of Object.entries(node)) if (key !== "$defs") walk(value);
  };
  walk(SCHEMA);
  return reached;
}

/** Where two Clusters first differ, and how. */
function difference(read, back, path = "") {
  if (isDeepStrictEqual(read, back)) return null;
  if (isTable(read) && isTable(back)) {
    for (const key of new Set([...Object.keys(read), ...Object.keys(back)])) {
      const found = difference(read[key], back[key], `${path}.${key}`);
      if (found) return found;
    }
  }
  if (Array.isArray(read) && Array.isArray(back) && read.length === back.length) {
    for (let i = 0; i < read.length; i++) {
      const found = difference(read[i], back[i], `${path}[${i}]`);
      if (found) return found;
    }
  }
  return `${path || "the Cluster"}: read ${JSON.stringify(read)}, read back ${JSON.stringify(back)}`;
}

const firstLine = (error) => String(error?.message ?? error).split("\n")[0];

test("the cases set every field of every table the published schema offers, and no other", () => {
  const offered = new Set(Object.keys(SCHEMA.properties).map((key) => `${ROOT}.${key}`));
  for (const name of definitionsReached()) {
    for (const key of Object.keys(SCHEMA.$defs[name].properties ?? {})) offered.add(`${name}.${key}`);
  }
  assert.deepEqual([...offered].filter((field) => !covered.has(field)).sort(), [], "a field no case sets");
  assert.deepEqual([...covered].filter((field) => !offered.has(field)).sort(), [], "a case for a field the schema does not offer");
  // The fields this test was written for are among them.
  for (const field of ["InterlacePolicy.requireInterlock", "Connection.socketPath", "Connection.vaultSlice", "Connection.transport"]) {
    assert.ok(covered.has(field), field);
  }
});

test("every key the published schema offers, at each value it takes, survives the writer", async () => {
  const problems = [];
  for (const { path, doc } of cases) {
    const refused = validate(doc, SCHEMA);
    if (refused.length > 0) {
      problems.push(`${path}: the schema refuses the case: ${refused[0]}`);
      continue;
    }
    const text = stringifyToml(doc);
    let read;
    try {
      read = await readClusterShape(text);
    } catch (error) {
      problems.push(`${path}: the parser's read refuses a file the schema accepts: ${firstLine(error)}`);
      continue;
    }
    let written;
    try {
      written = clusterToToml(read);
    } catch (error) {
      problems.push(`${path}: the writer refuses it: ${firstLine(error)}`);
      continue;
    }
    const back = await readClusterShape(written);
    const lost = difference(read, back);
    if (lost !== null) {
      problems.push(`${path}: ${lost}`);
      continue;
    }
    // What the writer writes is its own canonical form: written again, it is
    // the same text, so the drift checks do not flap.
    if (clusterToToml(back) !== written) problems.push(`${path}: written twice, the text differs`);
  }
  assert.deepEqual(problems, []);
  assert.ok(cases.length > 200, `the walk generated ${cases.length} cases`);
});

test("the writer refuses an input that names none, as the parser does, rather than leave it out", async () => {
  const read = await readClusterShape(`[metadata]\nname = "p"\nversion = "1"\n\n[[inputs]]\nname = "kept"\nref = "x"\n`);
  const nameless = { ...read, inputs: [...read.inputs, { ...read.inputs[0], name: "" }] };
  assert.throws(() => clusterToToml(nameless), /^Error: clusterToToml: inputs row 1 names no input; \[inputs\.<name>\] is keyed by its name$/);
});
