// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the gateway tells a cache (cloister-ca2582).
//
// A cache asks whether its copy of an answer is current by the tag the answer
// came with, and a 304 tells it to go on serving the copy. So a tag is the
// digest of the content it names, which changes whenever the content does
// (`digestTag`, src/wire/entity-tag.ts), and each answer the gateway writes
// that a cache may keep is a page that carries one (`publishedPage`,
// src/routes/published-page.ts). An answer it relays says what its upstream
// wrote.
//
// Each file of the gateway's code is read through its program
// (lint/lib/gateway-program.mjs). Where one gives either header a value (a
// property of that name, the argument after it, or the second of a pair), the
// value is held by its type: an ETag is what `digestTag` returns, and outside
// the page's file a Cache-Control is the text `no-store`. No other file
// asserts a value to be such a tag. A header whose name the code computes is
// not followed.
//
// Run with: node --test lint/test/cached-answers.test.mjs

import { after, test } from "node:test";
import { strict as assert } from "node:assert";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { gatewayCode } from "../lib/gateway-program.mjs";
import { lineOf } from "../lib/trust-surface.mjs";
import { gatewayCheckout, lines } from "./fixtures/gateway-checkout.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Where a tag is made: its file, and the type its one maker returns. */
const TAG = Object.freeze({ file: "src/wire/entity-tag.ts", type: "EntityTag" });
/** The file that writes each answer a cache may keep. */
const PAGE_FILE = "src/routes/published-page.ts";

/** The headers held, by name in lowercase, as the Fetch Standard compares one. */
const HEADERS = Object.freeze(["etag", "cache-control"]);

/**
 * Each value the gateway's code in the checkout at `root` gives an ETag or a
 * Cache-Control that this file refuses, as `<file>:<line> <what>`, and each
 * script there its program does not hold.
 */
function refusedValues(root) {
  const { checker, files, unread } = gatewayCode(root);
  const alias = files.find(({ rel }) => rel === TAG.file)?.sourceFile.statements
    .find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === TAG.type);
  if (alias === undefined) throw new Error(`${TAG.file} declares no type ${TAG.type}`);
  const tagType = checker.getDeclaredTypeOfSymbol(checker.getSymbolAtLocation(alias.name));

  /** The text `node` is, when its type says one. */
  const textOf = (node) => {
    const type = checker.getTypeAtLocation(node);
    return type.isStringLiteral() ? type.value : undefined;
  };
  /** The held header a property is named by, or an argument or a pair names. */
  const held = (text) => HEADERS.find((header) => header === text?.toLowerCase());
  const propertyName = (name) => (ts.isComputedPropertyName(name) ? textOf(name.expression) : name.text);

  const refused = [];
  for (const { rel, sourceFile } of files) {
    const refuse = (node, what) => refused.push(`${rel}:${lineOf(node)} ${what}`);
    /** Holds `value`, what `node` gives the header `name`, to what the header may be. */
    const given = (node, name, value) => {
      const header = held(name);
      if (header === "etag" && checker.getTypeAtLocation(value) !== tagType) refuse(node, "etag");
      if (header === "cache-control" && rel !== PAGE_FILE && textOf(value) !== "no-store") refuse(node, "cache-control");
    };
    const visit = (node) => {
      if (ts.isPropertyAssignment(node)) given(node, propertyName(node.name), node.initializer);
      else if (ts.isShorthandPropertyAssignment(node)) given(node, node.name.text, node.name);
      else if (ts.isCallExpression(node)) {
        node.arguments.slice(0, -1).forEach((name, i) => given(name, textOf(name), node.arguments[i + 1]));
      } else if (ts.isArrayLiteralExpression(node) && node.elements.length === 2) {
        given(node, textOf(node.elements[0]), node.elements[1]);
      } else if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && rel !== TAG.file) {
        if (checker.getTypeFromTypeNode(node.type) === tagType) refuse(node, "asserted a tag");
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { refused, unread };
}

test("the tree passes: each ETag the gateway writes is its content's digest, and what a cache may keep is a page", () => {
  assert.deepEqual(refusedValues(ROOT), { refused: [], unread: [] });
});

test("a value given either header is found, however it is given, and nothing else is", () => {
  const root = gatewayCheckout(after, {
    files: {
      "src/wire/entity-tag.ts": lines(
        "export type EntityTag = string & { readonly __entityTag: unique symbol };",
        "export function digestTag(digest: string): EntityTag {",
        '  return `"sha256:${digest}"` as EntityTag;',
        "}",
      ),
      "src/routes/published-page.ts": lines(
        'import { digestTag } from "../wire/entity-tag.ts";',
        "export const page = (digest: string, seconds: number) => {",
        "  const etag = digestTag(digest);",
        '  return { "cache-control": `public, max-age=${seconds}`, etag };',
        "};",
        'export const own = { etag: "W/\\"1\\"" };',
      ),
      "src/refused.ts": lines(
        'import type { EntityTag } from "./wire/entity-tag.ts";',
        "declare const digest: string;",
        "declare const headers: { set(name: string, value: string): void };",
        'const NAME = "ETag";',
        'const etag = `"${digest}"`;',
        "export const property = { etag: `W/${digest}` };",
        "export const shorthand = { etag };",
        "export const computed = { [NAME]: digest };",
        'headers.set("ETag", digest);',
        'export const pair = [["etag", digest]];',
        "export const asserted = digest as EntityTag;",
        'export const kept = { "Cache-Control": "public, max-age=300" };',
        'export const either = { "cache-control": digest === "" ? "no-store" : "private" };',
        'headers.set("cache-control", digest);',
      ),
      "src/admitted.ts": lines(
        'import { digestTag, type EntityTag } from "./wire/entity-tag.ts";',
        "declare const digest: string;",
        "declare const answer: { headers: { get(name: string): string | null; set(name: string, value: string): void } };",
        'const NO_STORE = "no-store";',
        'export const tagged = { etag: digestTag(digest), "cache-control": "no-store" };',
        'answer.headers.set("etag", digestTag(digest));',
        'answer.headers.set("Cache-Control", NO_STORE);',
        'export const read = answer.headers.get("etag");',
        'export const COMMITTED = ["cache-control", "etag", "last-modified"];',
        "export interface Page { etag: string }",
        "export const same = (tag: EntityTag): EntityTag => tag;",
      ),
      "vault/src/refused.ts": lines('export const vault = { etag: "1" };'),
      "src/module.mts": lines('export const unread = { etag: "1" };'),
    },
  });
  assert.deepEqual(refusedValues(root), {
    refused: [
      "src/refused.ts:6 etag", "src/refused.ts:7 etag", "src/refused.ts:8 etag", "src/refused.ts:9 etag",
      "src/refused.ts:10 etag", "src/refused.ts:11 asserted a tag", "src/refused.ts:12 cache-control",
      "src/refused.ts:13 cache-control", "src/refused.ts:14 cache-control",
      "src/routes/published-page.ts:6 etag",
      "vault/src/refused.ts:1 etag",
    ],
    unread: ["src/module.mts"],
  });
});

test("a checkout whose tag type is not found is not passed", () => {
  const root = gatewayCheckout(after, { files: { "src/wire/entity-tag.ts": lines("export const digestTag = String;") } });
  assert.throws(() => refusedValues(root), { message: "src/wire/entity-tag.ts declares no type EntityTag" });
});
