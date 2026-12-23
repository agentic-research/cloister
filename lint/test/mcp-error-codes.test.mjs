// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for lint/mcp-error-codes.mjs. Each case is a file of a checkout the
// rail reads as it reads this one: the codes its vendored schema fixes, and
// the gateway's scripts through the gateway's program
// (lint/test/fixtures/gateway-checkout.mjs). The checkout's tsconfig reads
// JSON imports, as this one's does, so the program holds the schema the
// gateway imports.
//
// Run with: node --test lint/test/mcp-error-codes.test.mjs

import { after, test } from "node:test";
import { strict as assert } from "node:assert";

import { problems, collectWrittenCodes, schemaCodes } from "../mcp-error-codes.mjs";
import { gatewayCheckout, lines } from "./fixtures/gateway-checkout.mjs";

const TSCONFIG = {
  compilerOptions: {
    target: "ES2022",
    lib: ["ES2022"],
    module: "ES2022",
    moduleResolution: "Bundler",
    types: [],
    strict: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    verbatimModuleSyntax: true,
    resolveJsonModule: true,
  },
  include: ["src/**/*.ts", "vault/src/**/*.ts"],
};

// JSON-RPC's codes are fixed on an error object, MCP's own on a response's
// `error`, in an `allOf`; a `code` with no `const`, one whose `const` is no
// integer, and a `code` that is no property fix none.
const SCHEMA = {
  $defs: {
    Error: { properties: { code: { type: "integer" }, message: { type: "string" } }, type: "object" },
    ParseError: { properties: { code: { const: -32700, type: "integer" }, message: { type: "string" } }, type: "object" },
    UnsupportedProtocolVersionError: {
      properties: {
        error: { allOf: [{ $ref: "#/$defs/Error" }, { properties: { code: { const: -32022, type: "integer" } }, type: "object" }] },
        jsonrpc: { const: "2.0", type: "string" },
      },
      type: "object",
    },
    Named: { properties: { code: { const: "not a number", type: "string" } }, type: "object" },
    NotAProperty: { code: { const: -1 } },
  },
};

const root = gatewayCheckout(after, {
  files: {
    "tsconfig.json": `${JSON.stringify(TSCONFIG, null, 2)}\n`,
    "src/generated/mcp/protocol.json": `${JSON.stringify(SCHEMA, null, 2)}\n`,
    "src/routes/written.ts": lines(
      "export const value = -32700;",
      "export const error = { code: -32022 };",
      "export const parenthesized = -(32700);",
      "export const separated = -32_700;",
      "export const hex = -0x7fbc;",
      "export const exponent = -3.27e4;",
      "export type Code = -32022;",
    ),
    "src/routes/not-written.ts": lines(
      "// -32700 in a comment is no code",
      "export const positive = 32700;",
      "export const own = -32000;",
      'export const text = "-32700";',
      "export const template = `-32700`;",
      "export const sum = 0 - 32700;",
    ),
    "src/routes/imports-schema.ts": lines(
      'import schema from "../generated/mcp/protocol.json";',
      "export const definitions = schema.$defs;",
    ),
    "vault/src/__tests__/unit.test.ts": lines("export const code = -32700;"),
    "src/routes/module.mts": lines("export const unread = -32700;"),
  },
});

const found = collectWrittenCodes(root);
const writtenIn = (rel) => found.written.filter((w) => w.rel === rel).map((w) => [w.line, w.code]);

test("reads the codes the schema fixes, on an error object and on a response's error, and nothing else named code", () => {
  assert.deepEqual([...schemaCodes(root)], [
    [-32700, ["ParseError"]],
    [-32022, ["UnsupportedProtocolVersionError"]],
  ]);
});

test("refuses a code written as a number, in a value or a type, however the number is written", () => {
  assert.deepEqual(writtenIn("src/routes/written.ts"), [
    [1, -32700],
    [2, -32022],
    [3, -32700],
    [4, -32700],
    [5, -32700],
    [6, -32700],
    [7, -32022],
  ]);
});

test("a comment, a number not negated, a code the schema does not fix, text and a sum are no code written", () => {
  assert.deepEqual(writtenIn("src/routes/not-written.ts"), []);
});

test("the schema the gateway imports is data its program holds, not a script", () => {
  assert.ok(found.codes.size > 0);
  assert.deepEqual(writtenIn("src/generated/mcp/protocol.json"), []);
  assert.deepEqual(writtenIn("src/routes/imports-schema.ts"), []);
});

test("a unit test beside the vault's code is not the gateway's code", () => {
  assert.deepEqual(writtenIn("vault/src/__tests__/unit.test.ts"), []);
});

test("a script beneath the gateway's directories that its program does not hold is named, not left unread", () => {
  assert.deepEqual(found.unread, ["src/routes/module.mts"]);
});

test("a checkout whose schema fixes no code is refused, not passed reading nothing", () => {
  const bare = gatewayCheckout(after, { files: { "src/routes/clean.ts": lines("export const one = 1;") } });
  assert.deepEqual(problems(bare), ["src/generated/mcp: no tracked schema there fixes an error's code, so this rail reads none"]);
});

test("the shipped gateway reads every code MCP's schema fixes from the schema, and writes none as a number", () => {
  assert.deepEqual(problems(), []);
  assert.deepEqual(Object.fromEntries([...schemaCodes()].map(([code, names]) => [names.join(", "), code])), {
    HeaderMismatchError: -32020,
    InternalError: -32603,
    InvalidParamsError: -32602,
    InvalidRequestError: -32600,
    MethodNotFoundError: -32601,
    MissingRequiredClientCapabilityError: -32021,
    ParseError: -32700,
    UnsupportedProtocolVersionError: -32022,
  });
});
