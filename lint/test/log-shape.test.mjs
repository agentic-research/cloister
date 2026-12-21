// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for lint/log-shape.mjs — cloister-bd7e51 rail. Each case is a file of
// a checkout the rail reads as it reads this one, through the gateway's
// program (lint/test/fixtures/gateway-checkout.mjs). No regex assertions per
// operator request — structural checks only.
//
// Run with: node --test lint/test/log-shape.test.mjs

import { after, test } from "node:test";
import { strict as assert } from "node:assert";

import { ALLOW_LOOKBACK, collectStringLogs } from "../log-shape.mjs";
import { gatewayCheckout, lines } from "./fixtures/gateway-checkout.mjs";

const root = gatewayCheckout(after, {
  files: {
    "src/storage/string.ts": lines(
      "export function warn(): void {",
      '  console.warn("[cloister] getCABundle: unavailable");',
      "}",
    ),
    "src/storage/template.ts": lines(
      "export function warn(url: string): void {",
      "  console.warn(`fetch ${url} threw`);",
      "  console.error(`no substitution`);",
      "}",
    ),
    "src/storage/next-line.ts": lines(
      "export function warn(): void {",
      "  console.warn(",
      '    "[cloister] accepting UNVERIFIED bundle",',
      "  );",
      "}",
    ),
    "src/routes/structured.ts": lines(
      'import { logEvent } from "../obs/log.ts";',
      "interface Entry {",
      "  kind: string;",
      "}",
      "export function emit(entry: Entry, extra: { op: string }): void {",
      '  console.warn(JSON.stringify({ target: "vault", op: "x", outcome: "y" }));',
      "  console.log(JSON.stringify(entry));",
      '  console["error"](JSON.stringify({ ...entry, ...extra }));',
      "  console.info((JSON.stringify(entry, null, 2)));",
      '  logEvent("warn", { target: "ca_bundle", op: "get", outcome: "unavailable" });',
      "}",
    ),
    "src/routes/unstructured.ts": lines(
      "export function emit(line: string, error: Error, entry: { kind: string }): void {",
      "  console.error(line);",
      "  console.error(error);",
      "  console.log(JSON.stringify(line));",
      "  console.log(JSON.stringify([entry]));",
      "  console.log(JSON.stringify(entry), line);",
      "  console.log();",
      '  console["warn"]("bracketed");',
      "}",
    ),
    "src/routes/alias.ts": lines(
      "type Platform = typeof console;",
      "export function emit(): Platform {",
      "  const out = console;",
      '  out.log("through another name");',
      "  const sinks = { console };",
      "  void sinks;",
      "  return out;",
      "}",
    ),
    "src/routes/marked.ts": lines(
      "export function emit(): void {",
      '  console.warn("on its line"); // lint-allow-string-log: dev-only banner',
      "  // lint-allow-string-log: three lines above",
      "  //",
      "  //",
      '  console.warn("exempt");',
      "  // lint-allow-string-log: four lines above",
      "  //",
      "  //",
      "  //",
      '  console.warn("not exempt");',
      "  // lint-allow-string-log:",
      '  console.warn("no reason");',
      "}",
    ),
    "src/routes/shadowed.ts": lines(
      "const console = { log: (text: string) => text };",
      'export const logged = console.log("a local named console is not the platform\'s");',
    ),
    "src/vault-store.ts": lines(
      "export function warn(): void {",
      '  console.warn("a trust Durable Object is on the surface");',
      "}",
    ),
    "src/other/off-surface.ts": lines(
      "export function warn(): void {",
      '  console.warn("off the surface");',
      "}",
    ),
    "src/wire/module.mts": lines("export const unread = true;"),
  },
});

const found = collectStringLogs(root);
const linesIn = (rel) => found.violations.filter((v) => v.rel === rel).map((v) => v.line);

test("flags a console call with a string literal, at its line", () => {
  assert.deepEqual(linesIn("src/storage/string.ts"), [2]);
});

test("flags a template, with substitutions or none", () => {
  assert.deepEqual(linesIn("src/storage/template.ts"), [2, 3]);
});

test("flags a string written on the line after the call's, at the call's line", () => {
  assert.deepEqual(linesIn("src/storage/next-line.ts"), [2]);
});

test("passes console.X(JSON.stringify(<object>)), however written, and logEvent", () => {
  assert.deepEqual(linesIn("src/routes/structured.ts"), []);
});

test("flags anything but one JSON object: a value, an error, a JSON string or list, a second argument, none", () => {
  assert.deepEqual(linesIn("src/routes/unstructured.ts"), [2, 3, 4, 5, 6, 7, 8]);
});

test("flags the console used as a value, which would log through another name; a type query runs nothing", () => {
  assert.deepEqual(linesIn("src/routes/alias.ts"), [3, 5]);
});

test(`a marker with a reason exempts a use on its line or within ${ALLOW_LOOKBACK} lines below it`, () => {
  assert.deepEqual(linesIn("src/routes/marked.ts"), [11, 13]);
});

test("a local named console is not the platform's", () => {
  assert.deepEqual(linesIn("src/routes/shadowed.ts"), []);
});

test("reads the trust Durable Objects, and no file off the surface", () => {
  assert.deepEqual(linesIn("src/vault-store.ts"), [2]);
  assert.deepEqual(linesIn("src/other/off-surface.ts"), []);
});

test("a script on the surface that the gateway's program does not hold is named, not left unread", () => {
  assert.deepEqual(found.unread, ["src/wire/module.mts"]);
});

test("the shipped trust/IO surface has no ad-hoc logs", () => {
  // The live guard: after bd7e51, every operational log on the trust surface is
  // structured (logEvent / JSON.stringify) or carries an allow marker.
  assert.deepEqual(collectStringLogs(), { violations: [], unread: [] });
});
