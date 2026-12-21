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
    "src/routes/instead.ts": lines(
      "export function list(text: string): unknown[] {",
      "  try { return [JSON.parse(text)]; } catch { return []; }",
      "}",
      "export function refusal(text: string) {",
      '  try { return { kind: "ok", value: decodeURIComponent(text) } as const; } catch { return { kind: "bad_encoding" } as const; }',
      "}",
      "export function flag(text: string): boolean {",
      "  let ok = true;",
      "  try { JSON.parse(text); } catch { ok = false; }",
      "  return ok;",
      "}",
      "export function nothing(text: string): void {",
      "  try { JSON.parse(text); } catch {}",
      "}",
    ),
    "src/routes/without.ts": lines(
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
      '    throw new Error("not JSON");',
      "  }",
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
    "src/routes/uses.ts": lines(
      'import { logEvent as log } from "../obs/log.ts";',
      "export function logs(text: string): unknown {",
      "  try { return JSON.parse(text); } catch (error) {",
      '    log("warn", { target: "x", op: "parse", outcome: "failed", err: String(error) });',
      "    return null;",
      "  }",
      "}",
      "export function causes(text: string): unknown {",
      '  try { return JSON.parse(text); } catch (error) { throw new Error("not JSON", { cause: error }); }',
      "}",
      "export function rethrows(text: string): unknown {",
      "  try { return JSON.parse(text); } catch (error) { throw error; }",
      "}",
      "export function returns(text: string) {",
      "  try { return { ok: true, value: JSON.parse(text) as unknown }; } catch (error) { return { ok: false, error }; }",
      "}",
      "export function later(text: string, defer: (run: () => void) => void): unknown {",
      "  try { return JSON.parse(text); } catch (error) {",
      "    defer(() => console.warn(JSON.stringify({ err: String(error) })));",
      "    return null;",
      "  }",
      "}",
      "export function pattern(text: string): unknown {",
      "  try { return JSON.parse(text); } catch ({ message }: any) { return { failed: String(message) }; }",
      "}",
      "export function branch(text: string, ok: boolean): unknown {",
      "  try { return JSON.parse(text); } catch (error) { return ok ? error : null; }",
      "}",
    ),
    "src/routes/drops.ts": lines(
      "export function unread(text: string): unknown {",
      "  try { return JSON.parse(text); } catch (error) { return null; }",
      "}",
      "export function voided(text: string): unknown {",
      "  try { return JSON.parse(text); } catch (error) { void error; return null; }",
      "}",
      "export function statement(text: string): unknown {",
      "  try { return JSON.parse(text); } catch (error) { error; return null; }",
      "}",
      "export function comma(text: string): unknown {",
      "  try { return JSON.parse(text); } catch (error) { return (error, null); }",
      "}",
      "export function loop(text: string): unknown {",
      "  try { return JSON.parse(text); } catch (error) { for (error; false; error) { /* never runs */ } return null; }",
      "}",
      "export function branch(text: string, ok: boolean): unknown {",
      "  try { return JSON.parse(text); } catch (error) { ok ? (error as Error) : null; return null; }",
      "}",
      "export function right(text: string, ok: boolean): unknown {",
      "  try { return JSON.parse(text); } catch (error) { ok && error; return null; }",
      "}",
    ),
    "src/routes/writes.ts": lines(
      "export function assigned(text: string): unknown {",
      "  try { return JSON.parse(text); } catch (error) { error = undefined; return null; }",
      "}",
      "export function destructured(text: string): unknown {",
      "  try { return JSON.parse(text); } catch (error) { [error] = [undefined]; return null; }",
      "}",
      "export function looped(text: string): unknown {",
      "  try { return JSON.parse(text); } catch (error) { for (error of [undefined]) { /* never read */ } return null; }",
      "}",
    ),
    "src/routes/names.ts": lines(
      "export function shadowed(text: string): unknown {",
      "  try { return JSON.parse(text); } catch (error) {",
      "    const describe = (error: unknown) => String(error);",
      "    return describe(null);",
      "  }",
      "}",
      "export function typed(text: string): unknown {",
      "  try { return JSON.parse(text); } catch (error) { const shape: typeof error = null; return shape; }",
      "}",
      "export function pattern(text: string): unknown {",
      "  try { return JSON.parse(text); } catch ({ message }: any) { return null; }",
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

test("flags a catch that binds no error, at its `catch`", () => {
  assert.deepEqual(linesIn("src/storage/returns-null.ts"), [4]);
});

test("reads the clause, not its line: a `catch {` on the try's own line", () => {
  assert.deepEqual(linesIn("src/wire/same-line.ts"), [2]);
});

test("what a clause does instead drops the error all the same: an empty list, a typed refusal, a flag, nothing", () => {
  assert.deepEqual(linesIn("src/routes/instead.ts"), [2, 5, 9, 13]);
});

test("a log or a throw that leaves the error out drops it, whatever the logger is imported as", () => {
  assert.deepEqual(linesIn("src/routes/without.ts"), [3, 9, 15]);
});

test("reads the two trust Durable Objects, which are on the surface", () => {
  assert.deepEqual(linesIn("src/trust-store.ts"), [2]);
  assert.deepEqual(linesIn("src/vault-store.ts"), [], "its marker exempts it");
});

test("a marker exempts the clause it is in, and gives a reason: none, one above the clause, and one in a string do not", () => {
  assert.deepEqual(linesIn("src/routes/marked.ts"), [4, 13, 23]);
});

test("a clause that does something with its error uses it: logs it, gives it as a cause, rethrows it, returns it, reads it in a function it makes, reads a name its pattern binds, returns it from a branch", () => {
  assert.deepEqual(linesIn("src/routes/uses.ts"), []);
});

test("a read whose value the program drops does nothing with it: void, a statement, the left of a comma, a for loop's clauses, a conditional's branch through an assertion, the right of &&", () => {
  assert.deepEqual(linesIn("src/routes/drops.ts"), [2, 5, 8, 11, 14, 17, 20]);
});

test("a write is no read: the target of =, of a destructuring assignment, and a for-of loop's head", () => {
  assert.deepEqual(linesIn("src/routes/writes.ts"), [2, 5, 8]);
});

test("the binding is the checker's: a name that shadows it is not it, a `typeof` in a type reads nothing, and a pattern binds its names", () => {
  assert.deepEqual(linesIn("src/routes/names.ts"), [2, 8, 11]);
});

test("a file off the trust/IO surface is not read", () => {
  assert.deepEqual(linesIn("src/other/off-surface.ts"), []);
});

test("a script on the surface that the gateway's program does not hold is named, not left unread", () => {
  assert.deepEqual(found.unread, ["src/routes/module.mts"]);
});

test("the shipped trust/IO surface uses every error it catches, or says why not", () => {
  assert.deepEqual(collectSilentSwallows(), { violations: [], unread: [] });
});
