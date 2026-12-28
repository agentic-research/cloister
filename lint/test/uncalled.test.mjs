// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The code that ships is code that runs (`uncalled`, lint/lib/uncalled.mjs): a
// name it declares is read by code that is no test, or stands in WAITS with
// what will read it.

import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { namedExits } from "../lib/citations.mjs";
import { uncalled } from "../lib/uncalled.mjs";
import { repository } from "./fixtures/repository.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Each name of the shipped code that no code reads, by its file, with why it
 * stays: the decision that asks for it, or the work that will read it.
 */
const WAITS = {
  "cli/lib/harness/confinement-lattice.mjs": {
    names: ["leq", "ratchet"],
    why: "ADR-0068 defines the lattice's order and a ratchet by them",
  },
  "cli/lib/runtime/json-schema-subset.mjs": {
    names: ["propertyPaths"],
    why: "ADR-0067's validator says which fields a schema has, for the rail that holds the confinement facet's to the spec's",
  },
  "src/memoize/glob-closure.ts": {
    names: ["GLOB_CLOSURE_CANON_VERSION", "GLOB_CLOSURE_DOMAIN_TAG", "GLOB_CLOSURE_SCHEME", "encodeGlobClosureParams"],
    why: "the event plane is to name a step's inputs by it (cloister-bc5640)",
  },
  "src/routes/bead-create-orchestrator.ts": {
    names: ["__resetBeadStoreDoWarnedForTest"],
    why: "a test of what is said once in an isolate begins anew by it (cloister-ca2582)",
  },
  "src/routes/bundle-auth.ts": {
    names: ["authenticateBundleRequest"],
    why: "the vault is to admit a bundle's token by it (cloister-2b98c0)",
  },
  "src/routes/pre-auth-budget.ts": {
    names: ["_preAuthBucketCount", "_resetPreAuthBuckets"],
    why: "a test of a budget an isolate keeps begins anew by them (cloister-ca2582)",
  },
  "src/routes/roots-state.ts": {
    names: ["resetRootsStateForTests"],
    why: "a test of the roots an isolate keeps begins anew by it (cloister-ca2582)",
  },
  "src/storage/ca-bundle-cache.ts": {
    names: ["_resetCache"],
    why: "a test of the authority's page an isolate keeps begins anew by it (cloister-ca2582)",
  },
  "src/storage/typed-cid.ts": {
    names: ["Codec", "asInterfaceRef", "cidEqual", "decodeCidHex", "digestTyped", "encodeCidHex", "interfaceRefMatches"],
    why: "an experiment, which cloister-df79a5 promotes or deletes",
  },
  "src/storage/workerd.ts": {
    names: ["WorkerdRefStore"],
    why: "ADR-0003's second layer, the refs that are to name a bead's later states",
  },
  "src/wire/compromise-notice.ts": {
    names: ["pubkeyFingerprint", "signCompromiseNotice", "verifyCompromiseNotice"],
    why: "RECEIPTS.md §2.7's notice, by which an actor says an epoch's key leaked (ADR-0007)",
  },
  "src/wire/manifest.ts": {
    names: ["MANIFEST_ENCODED_BYTES", "decodeManifest", "encodeManifest"],
    why: "ADR-0005 keeps the codec of leyline-net's published manifest, held to ley-line-open's vectors",
  },
  "src/wire/origin.ts": {
    names: ["deriveConfidence", "mayAttestFully", "parseOrigins"],
    why: "what a reader of a stored origin set is to derive (ADR-0065, cloister-16f81c)",
  },
  "src/wire/partition.ts": {
    names: ["partitionAddress"],
    why: "the event plane is to name a step by the address of its parts (cloister-bc5640)",
  },
};

test("each name the shipped code declares is read by code that runs, or says what it waits for", () => {
  const listed = Object.entries(WAITS).flatMap(([path, { names }]) => names.map((name) => `${path} ${name}`));
  const found = uncalled(ROOT);
  assert.deepEqual(found.filter((name) => !listed.includes(name)), [], "no code that runs reads it: remove it, or list it in WAITS with why it waits");
  assert.deepEqual(listed.filter((name) => !found.includes(name)), [], "it is read now, or gone: take it out of WAITS");
  for (const [path, { why }] of Object.entries(WAITS)) {
    assert.notDeepEqual(namedExits(why), [], `${path}: why it waits names a bead, an issue or an ADR`);
  }
});

test("a name is read through an import, a namespace, a module imported where it is needed, or a module that hands it on, and by no test and not by itself", (t) => {
  const root = repository(t, {
    "bin/tool.mjs": 'const { main } = await import("../cli/index.mjs");\nmain();\nconst spare = 1;\n',
    "cli/index.mjs": [
      'import { imported as other } from "./lib.mjs";',
      'import * as lib from "./lib.mjs";',
      'import { handedOn } from "./between.mjs";',
      'import { typed } from "./typed.mjs";',
      "export async function main() {",
      '  const { needed, renamed: tested } = await import("./lib.mjs");',
      '  const whole = await import("./lib.mjs");',
      "  return [other, lib.spaced, handedOn, typed, needed, tested, whole.member, { shorthand }];",
      "}",
      "const shorthand = 1;",
      "const nowhere = 2;",
    ].join("\n"),
    "cli/between.mjs": 'export { handedOn, handedOnOnly } from "./lib.mjs";\n',
    "cli/lib.mjs": [
      ...["imported", "spaced", "handedOn", "needed", "renamed", "member", "handedOnOnly", "tested"].map((name) => `export function ${name}() {}`),
      "export function itself(n) { return n > 0 ? itself(n - 1) : 0; }",
      "export const scripted = 1, unscripted = 2;",
      "export class Kept { static again() { return new Kept(); } }",
    ].join("\n"),
    "cli/typed.mjs": "export function typed() {}\nexport function untold() {}\n",
    "cli/typed.d.mts": "export function typed(): void;\n",
    "cli/test/lib.test.mjs": 'import { tested } from "../lib.mjs";\ntested();\n',
    "gen/script.mjs": 'import { scripted } from "../cli/lib.mjs";\nconsole.log(scripted);\nexport function notShipped() {}\n',
    "src/types.ts": "export interface Read { a: Inner }\ninterface Inner { b: string }\nexport type Unread = string;\nexport function takes(value: Read): string { return value.a.b; }\n",
    "src/index.ts": 'import { takes } from "./types.ts";\nexport default { fetch: () => takes({ a: { b: "" } }) };\n',
    "src/generated/made.ts": "export const made = 1;\n",
    "src/shapes.d.ts": "export interface Declared { a: string }\n",
    "vault/src/store.ts": "export enum Kept { Once }\n",
  });
  assert.deepEqual(uncalled(root), [
    "bin/tool.mjs spare",
    "cli/index.mjs nowhere",
    "cli/lib.mjs Kept",
    "cli/lib.mjs handedOnOnly",
    "cli/lib.mjs itself",
    "cli/lib.mjs tested",
    "cli/lib.mjs unscripted",
    "cli/typed.mjs untold",
    "src/types.ts Unread",
    "vault/src/store.ts Kept",
  ]);
});
