// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The validator (cli/lib/runtime/json-schema-subset.mjs): what it reads of a
// value that JSON text, the execution contract's base64 and a document's own
// names make particular, and which schemas it refuses to read. Its tests
// against the schemas it reads are dev/test/artifact-conformance.test.mjs,
// gen/test/cluster-toml-schema.test.mjs and the execution contract's,
// cli/test/runtime/llo-execution-*.test.mjs.

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { UnsupportedSchemaError, validate } from "../../lib/runtime/json-schema-subset.mjs";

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

test("a contentEncoding other than base64 is refused", () => {
  const schema = { type: "object", properties: { blob: { type: "string", contentEncoding: "base32" } } };
  assert.throws(
    () => validate({ blob: "MZXW6===" }, schema),
    (error) => error instanceof UnsupportedSchemaError && /^UnsupportedSchemaError: .*contentEncoding "base32"; only "base64" is implemented/.test(String(error)),
  );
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

test("nothing beside a $ref is read", () => {
  const beside = { $ref: "#/$defs/A", properties: { beside: { type: "string" } }, $defs: { A: { properties: { a: { type: "string" } } } } };
  assert.deepEqual(validate({ beside: 1, a: 1 }, beside), ["$.a: expected string, got integer"]);
});

test("a schema it does not read whole is refused where a value reaches the part it does not", () => {
  const refusals = [
    ["a keyword it does not implement", { properties: { a: { type: "array", maxItems: 1 } } }, { a: [] }, /at \$\.a uses unimplemented keyword "maxItems"/],
    ["one inside a definition", { properties: { a: { $ref: "#/$defs/A" } }, $defs: { A: { patternProperties: {} } } }, { a: {} }, /at \$\.a uses unimplemented keyword "patternProperties"/],
    ["one inside a branch", { oneOf: [{ type: "string" }, { if: {} }] }, "x", /unimplemented keyword "if"/],
    ["a $ref it cannot resolve", { properties: { a: { $ref: "#/$defs/Missing" } } }, { a: 1 }, /resolves to nothing/],
    ["a $ref that is not local", { properties: { a: { $ref: "other.json#/x" } } }, { a: 1 }, /only local/],
    ["an additionalProperties that is no schema", { type: "object", additionalProperties: 3 }, { a: 1 }, /neither a boolean nor a schema/],
    ["a schema written as a list", { type: "array", items: [{ type: "string" }] }, ["x"], /neither an object nor a boolean/],
  ];
  for (const [what, schema, value, message] of refusals) {
    assert.throws(() => validate(value, schema), (e) => e instanceof UnsupportedSchemaError && message.test(e.message), what);
  }
});
