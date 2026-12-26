// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A Durable Object's alarm is kept set in one place (ADR-0012, amended
// 2026-12-26).
//
// The platform runs an alarm that keeps failing a few times and then no more,
// and an object that starts again finds none set. So work an object does by
// its alarm goes on only where a run that fails sets the next one itself, and
// src/storage/alarm.ts does that for every object: `runAlarm` is the whole of
// each `alarm` method, and no other file names a member of an object's storage
// that reads, sets or drops its alarm.
//
// Each file of the gateway's code is read through its program
// (lint/lib/gateway-program.mjs), and TypeScript's checker says which function
// a method calls. A member's name the code computes is not followed.
//
// Run with: node --test lint/test/object-alarms.test.mjs

import { after, test } from "node:test";
import { strict as assert } from "node:assert";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { gatewayCode, relativePath } from "../lib/gateway-program.mjs";
import { lineOf } from "../lib/trust-surface.mjs";
import { gatewayCheckout, lines } from "./fixtures/gateway-checkout.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The file every alarm is run and set in, and the function there that runs one. */
const ALARM_FILE = "src/storage/alarm.ts";
const RUN = "runAlarm";

/** The members of an object's storage that read, set and drop its alarm. */
const ALARM_MEMBERS = Object.freeze(["getAlarm", "setAlarm", "deleteAlarm"]);

/** Whether `callee` is the function RUN that ALARM_FILE declares, under whatever name the file imports it. */
function isRun(callee, checker, root) {
  const named = checker.getSymbolAtLocation(callee);
  const symbol = named !== undefined && (named.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(named) : named;
  return symbol?.declarations?.some((declared) =>
    ts.isFunctionDeclaration(declared) && declared.name?.text === RUN
    && relativePath(root, declared.getSourceFile().fileName) === ALARM_FILE) ?? false;
}

/** Whether `member` is named `alarm`, written as a name or as a text. */
function isAlarm({ name }) {
  return name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && name.text === "alarm";
}

/** Whether `member` is a method whose one statement returns a call of RUN. */
function runsByRun(member, checker, root) {
  if (!ts.isMethodDeclaration(member) || member.body?.statements.length !== 1) return false;
  const [only] = member.body.statements;
  return ts.isReturnStatement(only) && only.expression !== undefined && ts.isCallExpression(only.expression)
    && isRun(only.expression.expression, checker, root);
}

/**
 * The gateway's code in the checkout at `root`: each file with a class whose
 * alarm RUN runs, each place an alarm is run or set another way, as
 * `<file>:<line>` and the member it names, and each script its program does
 * not hold.
 */
function objectAlarms(root) {
  const { checker, files, unread } = gatewayCode(root);
  const run = [];
  const other = [];
  for (const { rel, sourceFile } of files) {
    const visit = (node) => {
      if (rel !== ALARM_FILE && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && ALARM_MEMBERS.includes(node.text)) {
        other.push(`${rel}:${lineOf(node)} ${node.text}`);
      }
      if (ts.isClassLike(node)) {
        for (const member of node.members.filter(isAlarm)) {
          if (runsByRun(member, checker, root)) run.push(rel);
          else other.push(`${rel}:${lineOf(member)} alarm`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { run: run.sort(), other, unread };
}

test("the tree passes: each object's alarm is run by runAlarm, and set beside it", () => {
  assert.deepEqual(objectAlarms(ROOT), {
    run: ["src/beads.ts", "src/blob-store.ts", "src/trust-store.ts"], other: [], unread: [],
  });
});

/** What every checkout here holds: an object's storage as the platform types it, and the file that sets its alarm. */
const OBJECT = {
  "src/storage.d.ts": lines(
    "interface ObjectStorage {",
    "  getAlarm(): Promise<number | null>;",
    "  setAlarm(at: number): Promise<void>;",
    "  deleteAlarm(): Promise<void>;",
    "}",
    "declare const storage: ObjectStorage;",
  ),
  [ALARM_FILE]: lines(
    "export async function runAlarm(storage: ObjectStorage, work: () => number): Promise<void> {",
    "  await storage.setAlarm(work());",
    "}",
  ),
};

test("an alarm read, set or dropped in another file is found, however it is written, and nothing else is", () => {
  const root = gatewayCheckout(after, {
    files: {
      ...OBJECT,
      "src/sets.ts": lines(
        "export const set = (at: number) => storage.setAlarm(at);",
        'export const read = () => storage["getAlarm"]();',
        "export const dropped = ({ deleteAlarm: drop }: ObjectStorage) => drop();",
      ),
      "src/sets-none.ts": lines(
        "// storage.setAlarm in a comment sets none",
        'export const text = "call setAlarm";',
        "export const alarm = { alarm: 1 };",
      ),
      "vault/src/sets.ts": lines("export const set = (at: number) => storage.setAlarm(at);"),
      "vault/src/__tests__/unit.test.ts": lines("export const set = (at: number) => storage.setAlarm(at);"),
      "src/module.mts": lines("export const set = (at: number) => storage.setAlarm(at);"),
    },
  });
  assert.deepEqual(objectAlarms(root), {
    run: [],
    other: ["src/sets.ts:1 setAlarm", "src/sets.ts:2 getAlarm", "src/sets.ts:3 deleteAlarm", "vault/src/sets.ts:1 setAlarm"],
    unread: ["src/module.mts"],
  });
});

test("an object's alarm that is anything but a call of runAlarm is found", () => {
  const root = gatewayCheckout(after, {
    files: {
      ...OBJECT,
      "src/own.ts": lines("export const runAlarm = (_: ObjectStorage, work: () => number) => work();"),
      "src/run.ts": lines(
        'import { runAlarm } from "./storage/alarm.ts";',
        "export class Named { alarm() { return runAlarm(storage, () => 1); } }",
      ),
      "src/run-renamed.ts": lines(
        'import { runAlarm as run } from "./storage/alarm.ts";',
        'export class Text { "alarm"() { return run(storage, () => 1); } }',
      ),
      "src/other.ts": lines(
        'import { runAlarm } from "./storage/alarm.ts";',
        'import { runAlarm as own } from "./own.ts";',
        "export class First { alarm() { own(storage, () => 1); return runAlarm(storage, () => 1); } }",
        "export class Own { alarm() { return own(storage, () => 1); } }",
        "export class Dropped { alarm() { runAlarm(storage, () => 1); } }",
        "export class Property { alarm = () => runAlarm(storage, () => 1); }",
        "export class None { alarm() {} }",
        "export const Expression = class { async alarm() { return 1; } };",
      ),
    },
  });
  assert.deepEqual(objectAlarms(root), {
    run: ["src/run-renamed.ts", "src/run.ts"],
    other: [3, 4, 5, 6, 7, 8].map((line) => `src/other.ts:${line} alarm`),
    unread: [],
  });
});
