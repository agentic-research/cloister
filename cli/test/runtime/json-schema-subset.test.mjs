// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The validator (cli/lib/runtime/json-schema-subset.mjs): what it reads of a
// value that JSON text, the execution contract's base64 and a document's own
// names make particular, and `propertyPaths`, the property paths a schema
// names, read as `validate` reads the schema. The validator's tests against
// the schemas it reads are dev/test/artifact-conformance.test.mjs,
// gen/test/cluster-toml-schema.test.mjs and the execution contract's,
// cli/test/runtime/llo-execution-*.test.mjs; what reads the paths is
// lint/test/confinement-fields.test.mjs.

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { propertyPaths, UnsupportedSchemaError, validate } from "../../lib/runtime/json-schema-subset.mjs";

test("base64 is RFC 4648 §4's: the standard alphabet, padded, with no bits left over", () => {
  const schema = { type: "string", contentEncoding: "base64" };
  for (const text of ["", "QQ==", "QUI=", "QUJD", "+/+/", "AAECAwQFBgcICQoLDA0ODw=="]) {
    assert.deepEqual(validate(text, schema), [], text);
  }
  for (const text of [
    "QQ", // the padding left out
    "-_-_", // the URL alphabet
    "QR==", // bits the padding leaves over that are not zero
    "QQ== ", // a space
    "QQ==\n", // a line end
    "QQ=!", // a character outside the alphabet
    "QQ==QQ==", // text after the padding
  ]) {
    assert.deepEqual(
      validate(text, schema, { path: "sig" }),
      ["sig: not base64 as RFC 4648 §4 writes it (the standard alphabet, padded)"],
      JSON.stringify(text),
    );
  }
  // A value of another type is the type's to refuse, not the encoding's.
  assert.deepEqual(validate(7, schema), ["$: expected string, got integer"]);
});

test("a contentEncoding other than base64 is refused, by validate and by propertyPaths", () => {
  const schema = { type: "object", properties: { blob: { type: "string", contentEncoding: "base32" } } };
  for (const read of [() => validate({ blob: "MZXW6===" }, schema), () => propertyPaths(schema)]) {
    assert.throws(read, (error) => error instanceof UnsupportedSchemaError && /contentEncoding "base32"; only "base64" is implemented/.test(error.message));
  }
});

test("a name an object inherits is no property and no definition", () => {
  const closed = { type: "object", properties: { name: { type: "string" } }, additionalProperties: false };
  // A document's names are its own: an inherited name is not a declared one.
  assert.deepEqual(validate(JSON.parse('{"constructor":1,"toString":2,"__proto__":3}'), closed), [
    '$: unexpected property "constructor"',
    '$: unexpected property "toString"',
    '$: unexpected property "__proto__"',
  ]);
  assert.deepEqual(validate({}, { type: "object", required: ["toString"] }), ['$: missing required property "toString"']);
  assert.throws(
    () => validate(1, { $ref: "#/$defs/constructor", $defs: {} }),
    (error) => error instanceof UnsupportedSchemaError && /resolves to nothing/.test(error.message),
  );
});

test("a non-finite number is a JSON number of neither type", () => {
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.deepEqual(validate(value, { type: "number" }), ["$: expected number, got non-finite number"], String(value));
    assert.deepEqual(validate(value, { type: "integer" }), ["$: expected integer, got non-finite number"], String(value));
  }
  assert.deepEqual(validate(1.5, { type: "number" }), []);
  assert.deepEqual(validate(1.5, { type: "integer" }), ["$: expected integer, got number"]);
  assert.deepEqual(validate(2, { type: "number" }), []);
});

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
