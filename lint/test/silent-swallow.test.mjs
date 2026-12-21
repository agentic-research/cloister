// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for lint/silent-swallow.mjs — cloister-bd7210 Phase 2 rail. Each case
// is a file of a checkout the rail reads as it reads this one, through the
// gateway's program (lint/test/fixtures/gateway-checkout.mjs). No regex
// assertions per operator request.
//
// Run with: node --test lint/test/silent-swallow.test.mjs

import { after, test } from "node:test";
import { strict as assert } from "node:assert";

import { collectSilentSwallows } from "../silent-swallow.mjs";
import { gatewayCheckout, lines } from "./fixtures/gateway-checkout.mjs";

const root = gatewayCheckout(after, {
  files: {
    "src/storage/returns-null.ts": lines(
      "export function read(text: string): unknown {",
      "  try {",
      "    return JSON.parse(text);",
      "  } catch {",
      "    return null;",
      "  }",
      "}",
    ),
    "src/wire/same-line.ts": lines(
      "export function check(text: string): boolean {",
      "  try { JSON.parse(text); return true; } catch { return false; }",
      "}",
    ),
    "src/routes/defaults.ts": lines(
      "export function a(text: string): unknown {",
      "  try { return JSON.parse(text); } catch { return undefined; }",
      "}",
      "export function b(text: string): unknown {",
      "  try { return JSON.parse(text); } catch { return void 0; }",
      "}",
      "export function c(text: string): void {",
      "  try { JSON.parse(text); } catch { return; }",
      "}",
      "export function d(text: string): string {",
      "  try { return String(JSON.parse(text)); } catch { return null as unknown as string; }",
      "}",
    ),
    "src/trust-store.ts": lines(
      "export function read(text: string): unknown {",
      "  try { return JSON.parse(text); } catch { return null; }",
      "}",
    ),
    "src/vault-store.ts": lines(
      "export function read(text: string): unknown {",
      "  try {",
      "    return JSON.parse(text);",
      "  } catch {",
      "    // lint-allow-silent: parse guard — null = not JSON",
      "    return null;",
      "  }",
      "}",
    ),
    "src/routes/marked.ts": lines(
      "export function blank(text: string): unknown {",
      "  try {",
      "    return JSON.parse(text);",
      "  } catch {",
      "    // lint-allow-silent:",
      "    return null;",
      "  }",
      "}",
      "export function above(text: string): unknown {",
      "  // lint-allow-silent: a marker above the clause is not in it",
      "  try {",
      "    return JSON.parse(text);",
      "  } catch {",
      "    return null;",
      "  }",
      "}",
      "export function inline(text: string): unknown {",
      "  try { return JSON.parse(text); } catch { /* lint-allow-silent: parse guard */ return null; }",
      "}",
      "export function string(text: string): unknown {",
      "  try {",
      "    return JSON.parse(text);",
      "  } catch {",
      '    const note = "lint-allow-silent: a string is no comment";',
      "    return note === text ? null : null;",
      "  }",
      "}",
    ),
    "src/routes/surfaced.ts": lines(
      'import { logEvent as log } from "../obs/log.ts";',
      "export function warns(text: string): unknown {",
      "  try { return JSON.parse(text); } catch {",
      '    console.warn(JSON.stringify({ target: "x", op: "parse", outcome: "failed" }));',
      "    return null;",
      "  }",
      "}",
      "export function logs(text: string): unknown {",
      "  try { return JSON.parse(text); } catch {",
      '    log("warn", { target: "x", op: "parse", outcome: "failed" });',
      "    return null;",
      "  }",
      "}",
      "export function throws(text: string): unknown {",
      "  try { return JSON.parse(text); } catch {",
      '    if (text === "") throw new Error("empty");',
      "    return null;",
      "  }",
      "}",
    ),
    "src/routes/nested.ts": lines(
      "export function logsLater(text: string): unknown {",
      "  try { return JSON.parse(text); } catch {",
      '    const later = () => console.warn(JSON.stringify({ target: "x", op: "parse", outcome: "failed" }));',
      "    void later;",
      "    return null;",
      "  }",
      "}",
      "export function returnsLater(text: string): () => null {",
      "  try { JSON.parse(text); return () => null; } catch {",
      "    return function fallback() { return null; };",
      "  }",
      "}",
    ),
    "src/routes/bound.ts": lines(
      "export function read(text: string): unknown {",
      "  try { return JSON.parse(text); } catch (error) { void error; return null; }",
      "}",
    ),
    "src/routes/typed.ts": lines(
      "export function decode(text: string) {",
      '  try { return { kind: "ok", value: decodeURIComponent(text) } as const; } catch { return { kind: "bad_encoding" } as const; }',
      "}",
    ),
    "src/other/off-surface.ts": lines(
      "export function read(text: string): unknown {",
      "  try { return JSON.parse(text); } catch { return null; }",
      "}",
    ),
    "src/routes/module.mts": lines("export const unread = true;"),
  },
});

const found = collectSilentSwallows(root);
const linesIn = (rel) => found.violations.filter((v) => v.rel === rel).map((v) => v.line);

test("flags a catch that binds no error and returns null, at its `catch`", () => {
  assert.deepEqual(linesIn("src/storage/returns-null.ts"), [4]);
});

test("reads the clause, not its line: a `catch {` on the try's own line", () => {
  assert.deepEqual(linesIn("src/wire/same-line.ts"), [2]);
});

test("each silent default the checker types: undefined, void 0, a bare return, null asserted to another type", () => {
  assert.deepEqual(linesIn("src/routes/defaults.ts"), [2, 5, 8, 11]);
});

test("reads the two trust Durable Objects, which are on the surface", () => {
  assert.deepEqual(linesIn("src/trust-store.ts"), [2]);
  assert.deepEqual(linesIn("src/vault-store.ts"), [], "its marker exempts it");
});

test("a marker exempts the clause it is in, and gives a reason: none, one above the clause, and one in a string do not", () => {
  assert.deepEqual(linesIn("src/routes/marked.ts"), [4, 13, 23]);
});

test("a clause that logs or throws surfaces the error, whatever the logger is imported as", () => {
  assert.deepEqual(linesIn("src/routes/surfaced.ts"), []);
});

test("what a function written in the clause does is not what the clause does", () => {
  assert.deepEqual(linesIn("src/routes/nested.ts"), [2], "a log in a function it only makes surfaces nothing, and a function's own return null is not the clause's");
});

test("a clause that binds its error, or returns a typed error, is not a silent discard", () => {
  assert.deepEqual(linesIn("src/routes/bound.ts"), []);
  assert.deepEqual(linesIn("src/routes/typed.ts"), []);
});

test("a file off the trust/IO surface is not read", () => {
  assert.deepEqual(linesIn("src/other/off-surface.ts"), []);
});

test("a script on the surface that the gateway's program does not hold is named, not left unread", () => {
  assert.deepEqual(found.unread, ["src/routes/module.mts"]);
});

test("the shipped trust/IO surface has no unjustified silent-swallows", () => {
  // The live guard: after Phase 2, every bare-catch silent discard on the
  // trust/IO surface is either fixed (fetcher logs) or justified inline.
  assert.deepEqual(collectSilentSwallows(), { violations: [], unread: [] });
});
