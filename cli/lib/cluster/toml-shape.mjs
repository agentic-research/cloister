// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/toml-shape.mjs — how a cluster.toml's shape differs from
// the Cluster that manifest/cluster.capnp declares, stated once.
//
// LLO's schema-bridge writes cluster.capnp as a JSON Schema in the capnp shape
// (src/generated/cluster.schema.json), and as the zod schema the parser
// validates with (src/generated/cluster.zod.ts). A cluster.toml is not quite
// that shape, because TOML has no unions, and two programs read the
// difference: gen/cluster-toml-schema.mjs writes the published cluster.toml
// schema from the capnp one, and toml-to-cluster.mjs reads a cluster.toml into
// the capnp shape before it validates. Both take the rules from here, so the
// schema an editor holds a file to and the parser that reads it agree on what
// the file means. cluster.lock.toml is read by them too, as the ClusterLock
// it is (`lockProblems`, cli/lib/oci-artifact.mjs):
//
//   - A union. capnp writes `kind: { external: {...} }`. TOML writes the
//     member as a word, `kind = "external"`, and a member that carries a
//     struct as a table named by the word, `[bundles.external]` (ADR-0025).
//   - Sugar: a shape a cluster.toml may write that capnp does not have
//     (TOML_SUGAR).
//
// Every other value is carried as written. The schema validation refuses a
// value of the wrong type, by its field, and gives a field the file leaves out
// its default; toml-schema.mjs refuses a key the schema does not define. The
// parser used to rebuild each table from a list of its fields, and replaced a
// value of the wrong type with the default without a word: `perTenant = "yes"`
// read as false, and `transport = "UDS"` as no transport at all.

// Imported, not read from disk next to this file, so a bundler carries it
// (gen/bundle.mjs), as toml-schema.mjs does the published schema.
import CAPNP_SCHEMA from "../../../src/generated/cluster.schema.json" with { type: "json" };

/** The capnp-shaped JSON Schema of a Cluster, as schema-bridge writes it. */
export function capnpSchema() {
  return CAPNP_SCHEMA;
}

const REF_PREFIX = "#/$defs/";

/** The definition a cluster.toml is one of. */
export const ROOT = "Cluster";

/**
 * Definitions the published cluster.toml schema adds, by name: each a capnp
 * struct written without some of its fields. `[inputs.<name>]` is an
 * InputSpec whose name is the table's key, so its row holds no `name` of its
 * own (TOML_SUGAR reads the key back as the name). gen/cluster-toml-schema.mjs
 * writes each one, and toml-schema.mjs reads a key in one as a field of the
 * struct it comes from.
 */
export const TOML_DERIVED = Object.freeze({
  InputSpecByName: Object.freeze({ from: "InputSpec", without: Object.freeze(["name"]) }),
});

/**
 * Follow `$ref` to the definition it names, and say which one it is: null
 * for a node written in place. Only local definitions exist in these schemas.
 */
export function resolveNamed(schema, root) {
  let node = schema;
  let name = null;
  while (typeof node?.$ref === "string") {
    name = node.$ref.startsWith(REF_PREFIX) ? node.$ref.slice(REF_PREFIX.length) : null;
    if (name === null || !Object.hasOwn(root.$defs ?? {}, name)) {
      throw new Error(`the cluster schema refers to ${node.$ref}, which it does not define`);
    }
    node = root.$defs[name];
  }
  return { name, schema: node };
}

/** Follow `$ref` to the definition it names. */
export function resolve(schema, root) {
  return resolveNamed(schema, root).schema;
}

/** A TOML table, which smol-toml reads as a plain object (a date is an object too, and is no table). */
export const isTable = (v) => Object.prototype.toString.call(v) === "[object Object]";

/**
 * A capnp union as schema-bridge writes it, a `oneOf` of `{ <member>: payload }`
 * objects with one key each, as its members in the order written; null for
 * any other node.
 *
 * @returns {{ tag: string, payload: object }[] | null}
 */
export function taggedUnion(node) {
  if (!Array.isArray(node?.oneOf)) return null;
  const variants = [];
  for (const branch of node.oneOf) {
    const keys = Object.keys(branch?.properties ?? {});
    if (branch?.type !== "object" || keys.length !== 1 || branch.additionalProperties !== false) return null;
    variants.push({ tag: keys[0], payload: branch.properties[keys[0]] });
  }
  return variants;
}

/** True for a union member that carries nothing, capnp's Void. */
export const isVoid = (payload) => payload?.type === "null";

/**
 * Shapes a cluster.toml may write that the capnp schema does not have, as
 * `<Definition>.<field>` → how the parser reads it. Each takes a list field's
 * value as written and its path in the file, and returns the list's rows in
 * the capnp shape, each with its path, or null for a value of another shape,
 * which is read as written. gen/cluster-toml-schema.mjs writes each one into
 * the published schema, and refuses to build when its list and this one name
 * different fields.
 */
export const TOML_SUGAR = Object.freeze({
  // `[inputs.<name>]`: the list of inputs, written as a table keyed by each
  // row's name, so a row holds no `name` of its own. The list form, each row
  // with its `name`, is read as written.
  "Cluster.inputs": (written, at) =>
    isTable(written)
      ? Object.entries(written).map(([name, row]) => ({ value: isTable(row) ? { ...row, name } : row, at: `${at}.${name}` }))
      : null,
  // An fs.allow entry may be a bare path, which grants reading: "/srv/data"
  // is `{ path = "/srv/data" }`.
  "ConfinementFs.allow": (written, at) =>
    Array.isArray(written)
      ? written.map((entry, i) => ({ value: typeof entry === "string" ? { path: entry } : entry, at: `${at}[${i}]` }))
      : null,
});

const isStruct = (schema) => schema?.type === "object" && isTable(schema.properties);
// A `$Traits.map` field: a table keyed by name, whose values are each one
// definition. schema-bridge writes it with no properties of its own.
const isMap = (schema) =>
  schema?.type === "object" && !isTable(schema.properties) && isTable(schema.additionalProperties);
const words = (variants) => variants.map((v) => JSON.stringify(v.tag)).join(", ");
const kindOf = (v) => (Array.isArray(v) ? "a list" : isTable(v) ? "a table" : typeof v === "string" ? "a string" : `a ${typeof v}`);

/** The member of the union at `key` that `table` writes, by its word. */
function memberOf(table, key, variants, at) {
  const word = table[key];
  if (word === undefined) {
    // A union whose members carry nothing is a word the file may leave out,
    // and capnp reads one that is not set as its first member, as
    // cli/test/cluster/toml-shape.test.mjs holds against `capnp eval`. Any
    // other union's word is required: the published schema says so.
    if (variants.every((v) => isVoid(v.payload))) return variants[0];
    throw new Error(`${at} is not set: write ${key} = one of ${words(variants)}`);
  }
  if (typeof word !== "string") {
    throw new Error(`${at} is ${kindOf(word)}, and is written as a word: one of ${words(variants)} (ADR-0025)`);
  }
  const member = variants.find((v) => v.tag === word);
  if (member === undefined) {
    throw new Error(`${at} is ${JSON.stringify(word)}, which is none of ${words(variants)}`);
  }
  return member;
}

/**
 * A parsed TOML document in the capnp shape, for the schema validation to
 * read: a cluster.toml as a Cluster, or a document of another definition the
 * schema holds (cluster.lock.toml is a ClusterLock).
 *
 * Each union's word, and its member's table, become the member capnp writes;
 * a member's table the file leaves out is an empty one, and a table of a
 * member the union is not is refused. A struct the file
 * leaves out is an empty table too, so each of its fields takes its default,
 * as capnp reads a struct that is not set, unless the schema states the
 * field's default. Each value of a map (a `$Traits.map` field, a table keyed
 * by name) is read as the definition the map holds. Every other value is
 * carried as written, of whatever type, with any key the schema does not
 * define. Each key is one of the table's own, so a key that names a property
 * every object has, `__proto__`, is carried for the schema to refuse.
 *
 * @param {unknown} value a parsed TOML document
 * @param {string} [definition] the definition it is one of, a Cluster unless
 *   it says
 * @returns {unknown} the same document in the capnp shape
 * @throws {Error} when a union's word is left out, is not a word, or names no
 *   member, or a table of another member is written, naming its path in the
 *   file
 */
export function capnpShape(value, definition = ROOT) {
  const root = CAPNP_SCHEMA;
  const walk = (written, node, at) => {
    const { name, schema } = resolveNamed(node, root);
    const path = (key) => (at ? `${at}.${key}` : key);
    if (schema.type === "array") {
      return Array.isArray(written) ? written.map((item, i) => walk(item, schema.items, `${at}[${i}]`)) : written;
    }
    if (isMap(schema)) {
      if (!isTable(written)) return written;
      return Object.fromEntries(
        Object.entries(written).map(([key, v]) => [key, walk(v, schema.additionalProperties, path(key))]),
      );
    }
    if (!isStruct(schema) || !isTable(written)) return written;
    const out = [];
    const read = new Set();
    for (const [key, field] of Object.entries(schema.properties)) {
      const here = path(key);
      const fieldSchema = resolve(field, root);
      const variants = taggedUnion(fieldSchema);
      if (variants) {
        const member = memberOf(written, key, variants, here);
        for (const other of variants) {
          if (other !== member && !isVoid(other.payload) && Object.hasOwn(written, other.tag)) {
            throw new Error(
              `${path(other.tag)} is the table of ${key} = "${other.tag}", and ${here} is "${member.tag}": ` +
                `remove the table, or set ${key} = "${other.tag}"`,
            );
          }
        }
        read.add(key);
        if (isVoid(member.payload)) {
          out.push([key, { [member.tag]: null }]);
        } else {
          read.add(member.tag);
          const table = Object.hasOwn(written, member.tag) ? written[member.tag] : {};
          out.push([key, { [member.tag]: walk(table, member.payload, path(member.tag)) }]);
        }
        continue;
      }
      if (Object.hasOwn(written, key)) {
        read.add(key);
        const sugar = name !== null && Object.hasOwn(TOML_SUGAR, `${name}.${key}`) ? TOML_SUGAR[`${name}.${key}`] : null;
        const rows = sugar ? sugar(written[key], here) : null;
        out.push([key, rows ? rows.map((row) => walk(row.value, fieldSchema.items, row.at)) : walk(written[key], field, here)]);
      } else if (isStruct(fieldSchema) && !Object.hasOwn(field, "default")) {
        out.push([key, walk({}, field, here)]);
      }
    }
    for (const [key, v] of Object.entries(written)) if (!read.has(key)) out.push([key, v]);
    return Object.fromEntries(out);
  };
  return walk(value, { $ref: `${REF_PREFIX}${definition}` }, "");
}
