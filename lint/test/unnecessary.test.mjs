// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A script holds nothing it does nothing with (`unnecessary`,
// lint/lib/unnecessary.mjs): no name that nothing in it reads, no statement
// that nothing reaches.

import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { unnecessary } from "../lib/unnecessary.mjs";
import { repository } from "./fixtures/repository.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

test("no tracked script holds a name nothing in it reads, or a statement nothing reaches", () => {
  assert.deepEqual(unnecessary(ROOT), [], "remove it, or name a parameter that keeps the place of the ones after it with an underscore first");
});

test("each import, local, parameter, type and private member that nothing in its script reads is said, and each statement nothing reaches", (t) => {
  const root = repository(t, {
    "cli/a.mjs": [
      'import { read, unread } from "./b.mjs";',
      'import * as whole from "./b.mjs";',
      "const left = 1;",
      "let written = 0;",
      "function never() {}",
      "export function run(place, { a, b }) {",
      "  written = 2;",
      "  return read(b);",
      "  read(b);",
      "}",
    ].join("\n"),
    "src/c.ts": [
      'import type { Given } from "./d.ts";',
      "type Alone = string;",
      "export class Kept {",
      "  private spare = 1;",
      "  #hidden = 2;",
      "}",
      "over: for (const one of [1]) if (one) break;",
    ].join("\n"),
    "src/d.ts": "const alone = 1;\n",
  });
  assert.deepEqual(unnecessary(root), [
    "cli/a.mjs:1: 'unread' is declared but its value is never read.",
    "cli/a.mjs:2: 'whole' is declared but its value is never read.",
    "cli/a.mjs:3: 'left' is declared but its value is never read.",
    "cli/a.mjs:4: 'written' is declared but its value is never read.",
    "cli/a.mjs:5: 'never' is declared but its value is never read.",
    "cli/a.mjs:6: 'place' is declared but its value is never read.",
    "cli/a.mjs:6: 'a' is declared but its value is never read.",
    "cli/a.mjs:9: Unreachable code detected.",
    "src/c.ts:1: 'Given' is declared but its value is never read.",
    "src/c.ts:2: 'Alone' is declared but never used.",
    "src/c.ts:4: 'spare' is declared but its value is never read.",
    "src/c.ts:5: '#hidden' is declared but its value is never read.",
    "src/c.ts:7: Unused label.",
    "src/d.ts:1: 'alone' is declared but its value is never read.",
  ]);
});

test("what a script exports, reads as a type, or names with an underscore first is not said, nor anything of a script git does not track", (t) => {
  const root = repository(t, {
    "cli/a.mjs": [
      "/** @typedef {{ b: number }} Shape */",
      "/** @param {Shape} shape */",
      "export const run = (_place, shape) => shape.b;",
      "export function another() {}",
    ].join("\n"),
    "src/c.ts": 'import type { Read } from "./d.ts";\nexport const c = (value: unknown): Read => value as Read;\n',
    "cli/draft.mjs": "const left = 1;\n",
  }, { untracked: ["cli/draft.mjs"] });
  assert.deepEqual(unnecessary(root), []);
});

test("a name a script calls is read, though a declaration file beside it gives the name as a type alone", (t) => {
  const root = repository(t, {
    "cli/a.mjs": 'import { Server } from "node:http";\nexport const methods = Server.prototype;\n',
    "cli/shims.d.ts": 'declare module "node:http" {\n  export interface Server { listen(): void }\n}\n',
  });
  assert.deepEqual(unnecessary(root), []);
});
