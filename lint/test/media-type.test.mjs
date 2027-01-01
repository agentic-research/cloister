// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for lint/media-type.mjs. Each case is a file of a checkout the rail
// reads as it reads this one: the gateway's scripts through the gateway's
// program (lint/test/fixtures/gateway-checkout.mjs), with a `Headers` class
// declared as @cloudflare/workers-types declares it and the reader that takes
// one.
//
// Run with: node --test lint/test/media-type.test.mjs

import { after, test } from "node:test";
import { strict as assert } from "node:assert";

import { HEADERS_MEMBERS, READER, collectContentTypeReads, problems } from "../media-type.mjs";
import { gatewayCheckout, lines } from "./fixtures/gateway-checkout.mjs";

/** `Headers` as the platform declares it, with `extra` members and without `missing` ones. */
function headersDeclaration({ extra = [], missing = [] } = {}) {
  const members = {
    get: "  get(name: string): string | null;",
    getAll: "  getAll(name: string): string[];",
    getSetCookie: "  getSetCookie(): string[];",
    has: "  has(name: string): boolean;",
    set: "  set(name: string, value: string): void;",
    append: "  append(name: string, value: string): void;",
    delete: "  delete(name: string): void;",
    forEach: "  forEach(callback: (value: string, key: string) => void): void;",
    entries: "  entries(): IterableIterator<[string, string]>;",
    keys: "  keys(): IterableIterator<string>;",
    values: "  values(): IterableIterator<string>;",
    "[Symbol.iterator]": "  [Symbol.iterator](): IterableIterator<[string, string]>;",
  };
  const kept = Object.entries(members).filter(([name]) => !missing.includes(name)).map(([, line]) => line);
  return lines("declare class Headers {", "  constructor(init?: Record<string, string>);", ...kept, ...extra, "}");
}

const READER_FILE = lines(
  "export function contentType(headers: Headers): string | null {",
  '  return headers.get("content-type");',
  "}",
);

const root = gatewayCheckout(after, {
  files: {
    "src/platform-headers.d.ts": headersDeclaration(),
    [READER.file]: READER_FILE,
    "src/routes/reads.ts": lines(
      'export const lowercase = (headers: Headers) => headers.get("content-type");',
      'export const mixedCase = (headers: Headers) => headers.get("Content-Type");',
      'const NAME = "CONTENT-TYPE";',
      "export const constant = (headers: Headers) => headers.get(NAME);",
      'export const optional = (headers: Headers | undefined) => headers?.get("content-type");',
      'export const element = (headers: Headers) => headers["get"]("content-type");',
      'export const all = (headers: Headers) => headers.getAll("content-type");',
      'export const union = (headers: Headers, which: "content-type" | "accept") => headers.get(which);',
      'export const fromRequest = (request: { headers: Headers }) => request.headers.get("content-type");',
      'export const generic = <K extends "content-type">(headers: Headers, which: K) => headers.get(which);',
    ),
    "src/routes/as-value.ts": lines(
      "export const bound = (headers: Headers) => headers.get.bind(headers);",
      "export const destructured = (headers: Headers) => { const { get } = headers; return get; };",
      'export const keyed = (headers: Headers, key: "get" | "has") => headers[key];',
      "export const anyKey = (headers: Headers, key: string) => headers[key as keyof Headers];",
      'export const genericKey = <K extends "get" | "has">(headers: Headers, key: K) => headers[key];',
    ),
    "src/routes/not-refused.ts": lines(
      'export const other = (headers: Headers) => headers.get("accept");',
      'export const longer = (headers: Headers) => headers.get("content-type-options");',
      'export const present = (headers: Headers) => headers.has("content-type");',
      'export const written = (headers: Headers) => headers.set("Content-Type", "application/json");',
      "export const every = (headers: Headers) => [...headers.entries()];",
      "export const byName = (headers: Headers, name: string) => headers.get(name);",
      "export const iterated = (headers: Headers) => headers[Symbol.iterator]();",
      'export const genericOther = <K extends "has" | "keys">(headers: Headers, key: K) => headers[key];',
      'export const notHeaders = (map: Map<string, string>) => map.get("content-type");',
      'export const typedAny = (headers: Headers) => (headers as any).get("content-type");',
    ),
    "vault/src/__tests__/unit.test.ts": lines('export const unit = (headers: Headers) => headers.get("content-type");'),
    "src/routes/module.mts": lines('export const unread = (headers: Headers) => headers.get("content-type");'),
  },
});

const found = collectContentTypeReads(root);
const readsIn = (rel) => found.reads.filter((r) => r.rel === rel).map((r) => r.line);

test("every member the platform's Headers declares is classified, and the fixture's declaration is read as the platform's", () => {
  assert.deepEqual(found.problems, []);
});

test("refuses a read of the Content-Type by its name, in any case, through a constant, an optional call, an element, getAll, a union and a generic name", () => {
  assert.deepEqual(readsIn("src/routes/reads.ts"), [1, 2, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(
    found.reads.find((r) => r.rel === "src/routes/reads.ts").why,
    "reads the Content-Type with `Headers.get`: read it with `contentType` (src/wire/media-type.ts), which reads the MIME type it names",
  );
});

test("refuses a member that reads a header by its name read other than called, and an element read by a key that may name one", () => {
  assert.deepEqual(readsIn("src/routes/as-value.ts"), [1, 2, 3, 4, 5]);
});

test("another header, a longer name, presence, a write, every header, a name of no literal type, a symbol key, a generic key of other members, another type and `any` are not refused", () => {
  assert.deepEqual(readsIn("src/routes/not-refused.ts"), []);
});

test("the reader's own file reads the header", () => {
  assert.deepEqual(readsIn(READER.file), []);
});

test("a unit test beside the vault's code is not the gateway's code, and a script the program does not hold is named", () => {
  assert.deepEqual(readsIn("vault/src/__tests__/unit.test.ts"), []);
  assert.deepEqual(found.unread, ["src/routes/module.mts"]);
});

test("a member the table does not classify, and an entry the class no longer declares, keep the rail from passing", () => {
  const changed = gatewayCheckout(after, {
    files: {
      "src/platform-headers.d.ts": headersDeclaration({ extra: ["  getFirst(name: string): string;"], missing: ["getAll"] }),
      [READER.file]: READER_FILE,
    },
  });
  assert.deepEqual(problems(changed), [
    "`Headers` declares `getFirst`, which HEADERS_MEMBERS does not classify: " +
      "say whether it reads the header a name names, says whether one is present, writes one, or reads every header or the one its own name says",
    "HEADERS_MEMBERS classifies `getAll`, which `Headers` no longer declares",
  ]);
});

test("a checkout whose reader takes no Headers is refused, not passed reading nothing", () => {
  const bare = gatewayCheckout(after, { files: { [READER.file]: lines("export function contentType(value: string): string {", "  return value;", "}") } });
  assert.deepEqual(problems(bare), [
    `${READER.file}: the rail reads the platform's \`Headers\` class as the type of \`contentType\`'s first parameter, and found \`string\``,
  ]);
});

test("the shipped gateway reads a Content-Type only with the reader, and the table classifies the members workers-types declares", () => {
  assert.deepEqual(problems(), []);
  assert.deepEqual(Object.keys(HEADERS_MEMBERS).sort(), [
    "[Symbol.iterator]", "append", "delete", "entries", "forEach", "get", "getAll", "getSetCookie", "has", "keys", "set", "values",
  ]);
});
