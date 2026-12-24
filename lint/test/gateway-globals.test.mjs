// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The gateway's code names no global object (cloister-ca2582).
//
// What the platform provides is read by its own name (`fetch`, `crypto`),
// which the type-check holds to what workers-types declares. A property read
// off `globalThis`, or off `self`, the Worker scope's name for the same
// object, may be one that anything in the isolate set, so code that reads one
// may take a path no deployment declares. Two stores' writes failed for a
// test that way, on a path of the test's own. A test has a store's table
// refuse the row instead (test/helpers/refuse-rows.ts), and the store and its
// caller run what a deployment runs.
//
// Each file of the gateway's code is read through its program
// (lint/lib/gateway-program.mjs), and an identifier TypeScript's checker
// resolves to either name is refused, in a value or a type.
//
// Run with: node --test lint/test/gateway-globals.test.mjs

import { after, test } from "node:test";
import { strict as assert } from "node:assert";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { gatewayCode, namesGlobal } from "../lib/gateway-program.mjs";
import { lineOf } from "../lib/trust-surface.mjs";
import { gatewayCheckout, lines } from "./fixtures/gateway-checkout.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The names of a Worker's global object: ECMAScript's, and the scope's own. */
const GLOBAL_OBJECT = Object.freeze(["globalThis", "self"]);

/** Each place the gateway's code in the checkout at `root` names the global object, as `<file>:<line>`, and each script there its program does not hold. */
function globalObjectReads(root) {
  const { checker, files, unread } = gatewayCode(root);
  const reads = [];
  for (const { rel, sourceFile } of files) {
    const visit = (node) => {
      if (ts.isIdentifier(node) && GLOBAL_OBJECT.some((name) => namesGlobal(node, name, checker))) reads.push(`${rel}:${lineOf(node)}`);
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { reads, unread };
}

test("the tree passes: no script of the gateway's code names the global object", () => {
  assert.deepEqual(globalObjectReads(ROOT), { reads: [], unread: [] });
});

test("an identifier that names the global object is found, however it is written, and nothing else is", () => {
  const root = gatewayCheckout(after, {
    files: {
      "src/scope.d.ts": "declare const self: { readonly name: string };\n",
      "src/reads.ts": lines(
        "export const property = (globalThis as { hook?: unknown }).hook;",
        'export const element = (globalThis as Record<string, unknown>)["hook"];',
        "export const { hook } = globalThis as { hook?: unknown };",
        "export const scope = self.name;",
        "export const held = { self };",
        "export type Scope = typeof globalThis;",
      ),
      "src/reads-none.ts": lines(
        "// globalThis in a comment is no read",
        'export const text = "globalThis";',
        "export const members = { globalThis: 1, self: 2 };",
        "export const member = members.globalThis + members.self;",
        "export function own(self: { name: string }): string {",
        "  return self.name;",
        "}",
      ),
      "vault/src/reads.ts": lines("export const vault = Object.keys(globalThis);"),
      "vault/src/__tests__/unit.test.ts": lines("export const test = Object.keys(globalThis);"),
      "src/module.mts": lines("export const unread = Object.keys(globalThis);"),
    },
  });
  assert.deepEqual(globalObjectReads(root), {
    reads: [
      "src/reads.ts:1", "src/reads.ts:2", "src/reads.ts:3", "src/reads.ts:4", "src/reads.ts:5", "src/reads.ts:6",
      "vault/src/reads.ts:1",
    ],
    unread: ["src/module.mts"],
  });
});
