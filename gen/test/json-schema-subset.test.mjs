// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `propertyPaths` (gen/lib/json-schema-subset.mjs): the property paths a
// schema names, read as `validate` reads the schema. The validator's own
// tests are dev/test/artifact-conformance.test.mjs and
// gen/test/cluster-toml-schema.test.mjs; what reads the paths is
// lint/test/confinement-fields.test.mjs.

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { propertyPaths, UnsupportedSchemaError, validate } from "../lib/json-schema-subset.mjs";

test("a path is the names from the root; $ref, oneOf and items add none", () => {
  const schema = {
    type: "object",
    additionalProperties: false,
    properties: {
      fs: { $ref: "#/$defs/Fs" },
      port: { oneOf: [{ $ref: "#/$defs/Grant" }, { type: "array", items: { $ref: "#/$defs/Grant" } }] },
      credentialSource: { type: "string" },
    },
    $defs: {
      Fs: {
        type: "object",
        additionalProperties: false,
        properties: {
          allow: {
            type: "array",
            items: {
              oneOf: [
                { type: "string" },
                { type: "object", additionalProperties: false, properties: { path: { type: "string" }, mode: { type: "string" } } },
              ],
            },
          },
        },
      },
      Grant: { type: "object", additionalProperties: false, properties: { bind: { type: "integer" }, address: { type: "string" } } },
      Unused: { type: "object", properties: { never: { type: "string" } } },
    },
  };
  assert.deepEqual(propertyPaths(schema), [
    "credentialSource",
    "fs",
    "fs.allow",
    "fs.allow.mode",
    "fs.allow.path",
    "port",
    "port.address",
    "port.bind",
  ]);
});

test("a map's values are read beneath *", () => {
  const schema = {
    type: "object",
    properties: {
      inputs: { type: "object", additionalProperties: { type: "object", properties: { ref: { type: "string" } } } },
    },
  };
  assert.deepEqual(propertyPaths(schema), ["inputs", "inputs.*", "inputs.*.ref"]);
});

test("an object that admits names it does not list names no path for them", () => {
  for (const additionalProperties of [undefined, true, false]) {
    const schema = { type: "object", properties: { a: { type: "string" } }, additionalProperties };
    assert.deepEqual(propertyPaths(schema), ["a"], String(additionalProperties));
  }
});

test("what validate never reads names nothing", () => {
  // A name the schema forbids is no field, and validate holds a value to its
  // own type before it reads properties or items: under any other type they
  // are never read.
  assert.deepEqual(propertyPaths({ type: "object", properties: { gone: false, kept: true } }), ["kept"]);
  assert.deepEqual(propertyPaths({ type: "string", properties: { a: { type: "string" } } }), []);
  assert.deepEqual(propertyPaths({ type: "string", additionalProperties: { type: "string" } }), []);
  assert.deepEqual(
    propertyPaths({ type: "object", items: { type: "object", properties: { a: { type: "string" } } } }),
    [],
  );
  // validate reads nothing beside a $ref, so neither does this.
  const beside = { $ref: "#/$defs/A", properties: { beside: { type: "string" } }, $defs: { A: { properties: { a: true } } } };
  assert.deepEqual(propertyPaths(beside), ["a"]);
  assert.deepEqual(validate({ beside: 1 }, beside), [], "validate does not read what is beside a $ref");
});

test("a definition reached from two places is read at each", () => {
  const schema = {
    properties: { left: { $ref: "#/$defs/P" }, right: { items: { $ref: "#/$defs/P" } } },
    $defs: { P: { properties: { x: { type: "integer" } } } },
  };
  assert.deepEqual(propertyPaths(schema), ["left", "left.x", "right", "right.x"]);
});

test("a schema validate would refuse is refused, not read in part", () => {
  const refusals = [
    ["a keyword it does not implement", { properties: { a: { type: "array", maxItems: 1 } } }, /unimplemented keyword "maxItems"/],
    ["one inside a definition", { properties: { a: { $ref: "#/$defs/A" } }, $defs: { A: { patternProperties: {} } } }, /unimplemented keyword "patternProperties"/],
    ["one inside a branch", { oneOf: [{ type: "string" }, { if: {} }] }, /unimplemented keyword "if"/],
    ["a $ref it cannot resolve", { properties: { a: { $ref: "#/$defs/Missing" } } }, /resolves to nothing/],
    ["a $ref that is not local", { properties: { a: { $ref: "other.json#/x" } } }, /only local/],
    ["an additionalProperties that is no schema", { type: "object", additionalProperties: 3 }, /neither a boolean nor a schema/],
    ["a schema written as a list", { type: "array", items: [{ type: "string" }] }, /neither an object nor a boolean/],
  ];
  for (const [what, schema, message] of refusals) {
    assert.throws(() => propertyPaths(schema), (e) => e instanceof UnsupportedSchemaError && message.test(e.message), what);
  }
});

test("a $ref that reaches itself is refused: its paths have no end", () => {
  const schema = { properties: { node: { $ref: "#/$defs/Node" } }, $defs: { Node: { properties: { child: { $ref: "#/$defs/Node" } } } } };
  assert.throws(
    () => propertyPaths(schema),
    (e) => e instanceof UnsupportedSchemaError && /\$ref "#\/\$defs\/Node" at node\.child reaches itself/.test(e.message),
  );
});

test("a name a dotted path cannot write is refused", () => {
  for (const name of ["a.b", "*"]) {
    assert.throws(
      () => propertyPaths({ properties: { [name]: { type: "string" } } }),
      (e) => e instanceof UnsupportedSchemaError && /cannot be written as a segment of a dotted path/.test(e.message),
      name,
    );
  }
});
