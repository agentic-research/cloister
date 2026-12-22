#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:stop-listeners — a stop signal is heard in one place (cloister-ca2582,
// ADR-0071, amended 2026-12-22).
//
// A command a stop signal stopped ends by that signal: the CLI's root and
// each launcher end through `endWith` (cli/lib/child-processes.mjs), which
// raises the first stop signal `listenForStop` heard (`stopSignalHeard`). A
// signal heard anywhere else is recorded nowhere, so a command it stops ends
// with 128 plus the signal's number, which bash runs on past and systemd
// counts as a failure; and while a listener holds a signal, Node does not end
// the process by it.
//
// The rail reads every tracked script but a test's (a stand-in for another
// program listens as that program does) with TypeScript's parser. On
// `process` (the global, `globalThis.process`, or what a default or namespace
// import of `node:process` binds), it refuses:
//   - a listener added for a stop signal (`STOP_SIGNALS`,
//     cli/lib/stop-signals.mjs) with `on`, `once`, `addListener`,
//     `prependListener` or `prependOnceListener`, called as a member (`.on`,
//     `?.on`, `["on"]`), or with `node:events`' `on` or `once`
//     (`once(process, "SIGINT")`);
//   - one whose event is not written at the call as text: a string literal, a
//     template with nothing computed in it, or a choice between those;
//   - `removeAllListeners` with no event, a computed one or a stop signal,
//     which would remove the listener `listenForStop` added;
//   - what hides a listener from it: a listener method read as a value (passed
//     on, bound, destructured, or imported by name from `node:process`), and a
//     spread argument where the event is.
// `process` read into another name is not followed: `listenForStop` takes the
// source of signals it listens on as a parameter, which is how its tests
// stand one in, and its module adds the one listener for each stop signal.
//
// Exit 0 clean, 1 on problems.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { parseScript, trackedScripts } from "./lib/scripts.mjs";
import { isTestFile } from "./lib/tracked-files.mjs";
import { STOP_SIGNALS } from "../cli/lib/stop-signals.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ADDS = new Set(["on", "once", "addListener", "prependListener", "prependOnceListener"]);
const REMOVES_ALL = "removeAllListeners";
const METHODS = new Set([...ADDS, REMOVES_ALL]);
const EVENTS_HELPERS = new Set(["on", "once"]);
const PROCESS_MODULES = new Set(["node:process", "process"]);

export const FIX = "hear a stop signal through listenForStop (cli/lib/child-processes.mjs), which records it, so the command ends by it (endWith)";

/** The member a property or element access names, or null. */
function memberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return null;
}

/** The expression a value is written as, without the parentheses and type syntax around it. */
function bare(node) {
  while (
    ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)
  ) node = node.expression;
  return node;
}

/** The names a default or namespace import of node:process binds in `source`, and `process`. */
function processNames(source) {
  const names = new Set(["process"]);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!PROCESS_MODULES.has(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause?.name) names.add(clause.name.text);
    if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) names.add(clause.namedBindings.name.text);
  }
  return names;
}

/**
 * Each refusal in one script.
 *
 * @param {string} path  repository-relative; its extension says how it is parsed
 * @param {string} text
 * @returns {{line: number, column: number, text: string, reason: string}[]}
 */
export function refusedIn(path, text) {
  const source = parseScript(path, text);
  const names = processNames(source);
  const out = [];
  const refuse = (node, reason) => {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    out.push({ line: line + 1, column: character + 1, text: node.getText(source).replace(/\s+/g, " ").slice(0, 100), reason });
  };
  const isProcess = (node) => {
    node = bare(node);
    if (ts.isIdentifier(node)) return names.has(node.text);
    return memberName(node) === "process" && ts.isIdentifier(bare(node.expression)) && bare(node.expression).text === "globalThis";
  };
  // A method of process that adds or removes listeners, read: process.on.
  const methodOfProcess = (node) => {
    const name = memberName(node);
    return name !== null && METHODS.has(name) && isProcess(node.expression) ? name : null;
  };
  // An event, as the call writes it: text that names no stop signal passes.
  const checkEvent = (event, at, method) => {
    if (event === undefined) {
      if (method === REMOVES_ALL) refuse(at, `removeAllListeners with no event removes the listener listenForStop added: name the event, and ${FIX}`);
      return;
    }
    if (ts.isSpreadElement(event)) {
      refuse(event, `a spread argument hides the event: write it at the call, and ${FIX}`);
      return;
    }
    event = bare(event);
    if (ts.isConditionalExpression(event)) {
      checkEvent(event.whenTrue, at, method);
      checkEvent(event.whenFalse, at, method);
      return;
    }
    if (ts.isStringLiteral(event) || ts.isNoSubstitutionTemplateLiteral(event)) {
      if (STOP_SIGNALS.includes(event.text)) refuse(event, `${event.text} is a stop signal: ${FIX}`);
      return;
    }
    refuse(event, `the event is computed: write it at the call as text, and ${FIX}`);
  };
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = bare(node.expression);
      const method = methodOfProcess(callee);
      const helper = ts.isIdentifier(callee) ? callee.text : memberName(callee);
      if (method !== null) {
        checkEvent(node.arguments[0], node, method);
      } else if (EVENTS_HELPERS.has(helper) && node.arguments.length > 0 && isProcess(node.arguments[0])) {
        checkEvent(node.arguments[1], node, helper);
      }
    }
    // A method read as anything but the callee of a call hides the calls made with it.
    if (methodOfProcess(node) !== null) {
      let parent = node.parent;
      let child = node;
      while (ts.isParenthesizedExpression(parent)) [child, parent] = [parent, parent.parent];
      if (!(ts.isCallExpression(parent) && parent.expression === child)) {
        refuse(node, `a listener method of process read as a value hides its event: call it on process, and ${FIX}`);
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isObjectBindingPattern(node.name) && isProcess(node.initializer)) {
      for (const element of node.name.elements) {
        const name = (element.propertyName ?? element.name);
        if (ts.isIdentifier(name) && METHODS.has(name.text)) {
          refuse(element, `a listener method of process read as a value hides its event: call it on process, and ${FIX}`);
        }
      }
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && PROCESS_MODULES.has(node.moduleSpecifier.text)) {
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (METHODS.has((element.propertyName ?? element.name).text)) {
            refuse(element, `a listener method of process imported by name hides its event: call it on process, and ${FIX}`);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** The scripts the rail reads: every tracked script but a test's. */
export function readScripts(root = ROOT) {
  return trackedScripts(root).filter((file) => !isTestFile(file));
}

/** Every refusal across the tracked tree: [{file, line, column, text, reason}]. */
export function problems(root = ROOT) {
  const out = [];
  for (const file of readScripts(root)) {
    let text;
    try {
      text = readFileSync(resolve(root, file), "utf8");
    } catch (error) {
      // A tracked path deleted in the working tree holds no listener;
      // anything else is reported.
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const refusal of refusedIn(file, text)) out.push({ file, ...refusal });
  }
  return out;
}

if (startedAsScript(import.meta)) {
  const found = problems();
  if (found.length > 0) {
    console.error(`lint-stop-listeners: ${found.length} stop signal listener(s) outside listenForStop:`);
    for (const p of found) console.error(`  ${p.file}:${p.line}:${p.column}: ${p.text}\n    ${p.reason}`);
    process.exit(1);
  }
  console.log(`lint-stop-listeners: ${readScripts(ROOT).length} tracked scripts hear a stop signal only through listenForStop ✓`);
}
