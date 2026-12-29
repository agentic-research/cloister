// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:silent-swallow — cloister-bd7210 Phase 2 rail.
//
// A catch clause that does nothing with the error it catches loses what the
// error said: you can't tell "notme is down" from "notme is misconfigured"
// from "the bytes were malformed". That exact loss turned a two-line key
// mismatch into a P2 debugging nightmare (cloister-3ad090:
// notmeBundleFetcher's bare `catch { return null }`).
//
// What the clause does instead does not change that. A `null`, an empty list,
// a typed refusal, a flag set to false, a log line without the error and a
// fresh error without it as the cause each drop the one it caught. Some drops
// are right: a refusal that names the only failure the call can raise says
// all the error would. So the gate is not "always keep the error"; it is
// "never drop it WITHOUT saying why". On the trust/IO surface
// (lint/lib/trust-surface.mjs), where losing it has security or
// debuggability cost, a catch clause uses the error it catches, or carries a
// comment inside it that starts `lint-allow-silent:` and gives the reason.
// The reason lives next to the code, and moves with the clause.
//
// The rail reads the surface's code with TypeScript's parser and checker. A
// clause uses its error when it binds it and the program reads a value it
// binds (each name, for a destructuring pattern) and does something with
// it. The checker says which names are that binding, so a name that shadows
// it is not it, and a function written in the clause that reads it uses it.
// A write is no read: the target of `=` (a destructuring assignment's too)
// or the head of a for-in or for-of loop. Nor is a `typeof` in a type. And a
// read whose value the program drops does nothing with it: `void error`,
// `error;`, the left of a comma, a `for` loop's first or last clause, each
// reached through parentheses, an assertion, a conditional's branch, or the
// right of `&&`, `||`, `??` or a comma.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { exemptionsIn } from "./lib/markers.mjs";
import { lineOf } from "./lib/scripts.mjs";
import { isWrapper, trustSurface } from "./lib/trust-surface.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** What a comment that exempts a clause starts with; its reason follows. */
export const ALLOW_MARKER = "lint-allow-silent:";

/** The operators whose value is their right operand's when they reach it: `,`, `&&`, `||` and `??`. */
const GIVES_RIGHT = new Set([
  ts.SyntaxKind.CommaToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

/** The names a binding declares: the one name, or each a destructuring pattern holds. */
function boundNames(name) {
  if (ts.isIdentifier(name)) return [name];
  return name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : boundNames(element.name)));
}

/** The variable the identifier `node` refers to: for a shorthand property (`{ error }`), the one it reads. */
function referencedSymbol(node, checker) {
  return ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
    ? checker.getShorthandAssignmentValueSymbol(node.parent)
    : checker.getSymbolAtLocation(node);
}

/** Whether `reference` is only written: the target of `=`, a destructuring assignment's included, or a for-in or for-of loop's head. */
function writtenOnly(reference) {
  let node = reference;
  for (;;) {
    const parent = node.parent;
    if (ts.isBinaryExpression(parent)) return parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    if (ts.isForInStatement(parent) || ts.isForOfStatement(parent)) return parent.initializer === node;
    if (isWrapper(parent) || ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent)) node = parent;
    else if (
      ts.isSpreadAssignment(parent) ||
      (ts.isShorthandPropertyAssignment(parent) && parent.name === node) ||
      (ts.isPropertyAssignment(parent) && parent.initializer === node)
    )
      node = parent.parent;
    else return false;
  }
}

/** Whether the program drops the value `reference` reads: it reaches, through expressions that give it on unchanged, a place whose value is discarded. */
function dropped(reference) {
  let node = reference;
  for (;;) {
    const parent = node.parent;
    if (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent)) return true;
    if (ts.isForStatement(parent)) return parent.initializer === node || parent.incrementor === node;
    if (ts.isBinaryExpression(parent)) {
      const operator = parent.operatorToken.kind;
      if (operator === ts.SyntaxKind.CommaToken && parent.left === node) return true;
      if (parent.right !== node || !GIVES_RIGHT.has(operator)) return false;
      node = parent;
    } else if (isWrapper(parent) || (ts.isConditionalExpression(parent) && parent.condition !== node)) node = parent;
    else return false;
  }
}

/** Whether `clause` binds the error it catches, and the program reads a value it binds and does something with it. */
function usesError(clause, checker) {
  if (clause.variableDeclaration === undefined) return false;
  const bound = new Set(
    boundNames(clause.variableDeclaration.name)
      .map((name) => checker.getSymbolAtLocation(name))
      .filter((symbol) => symbol !== undefined),
  );
  let used = false;
  const visit = (node) => {
    if (used || ts.isTypeQueryNode(node)) return;
    if (ts.isIdentifier(node) && bound.has(referencedSymbol(node, checker)) && !writtenOnly(node) && !dropped(node)) {
      used = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(clause.block);
  return used;
}

/**
 * Each catch clause in one file of the surface that does nothing with the
 * error it catches and carries no marker, by the line its `catch` is on.
 *
 * @param {string} rel the file, relative to the checkout
 * @param {import("typescript").SourceFile} sourceFile
 * @param {import("typescript").TypeChecker} checker
 * @returns {{ rel: string, line: number }[]}
 */
export function silentSwallows(rel, sourceFile, checker) {
  const markers = exemptionsIn(sourceFile, ALLOW_MARKER);
  const out = [];
  const visit = (node) => {
    if (ts.isCatchClause(node) && !usesError(node, checker)) {
      const from = node.block.getStart(sourceFile);
      if (!markers.some((marker) => marker.pos >= from && marker.end <= node.block.end)) out.push({ rel, line: lineOf(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return out;
}

/**
 * The clauses on the trust/IO surface of the checkout at `root` that do
 * nothing with the error they catch and say not why, and each script on it
 * the rail cannot read.
 *
 * @returns {{ violations: { rel: string, line: number }[], unread: string[] }}
 */
export function collectSilentSwallows(root = REPO_ROOT) {
  const { checker, files, unread } = trustSurface(root);
  return { violations: files.flatMap(({ rel, sourceFile }) => silentSwallows(rel, sourceFile, checker)), unread };
}

// ── CLI ──
if (startedAsScript(import.meta)) {
  const { violations, unread } = collectSilentSwallows();
  if (violations.length > 0 || unread.length > 0) {
    console.error("lint-silent-swallow: FAIL (cloister-bd7210):");
    for (const v of violations) console.error(`  ✘ ${v.rel}:${v.line}: a catch clause that does nothing with the error it catches`);
    for (const rel of unread) console.error(`  ✘ ${rel}: on the trust/IO surface, and outside the gateway's program (tsconfig.json), so this rail cannot read it`);
    console.error("\n  Each must USE the error it catches — log it, rethrow it, give it as a new");
    console.error("  error's cause, or put it in what the clause returns — or carry an inline");
    console.error("  `lint-allow-silent: <reason>` saying why dropping it loses nothing (e.g. a");
    console.error("  refusal that names the only failure the call can raise). A dropped error is");
    console.error("  the cloister-3ad090 class: you lose the difference between down /");
    console.error("  misconfigured / malformed.");
    process.exit(1);
  }
  console.log("lint-silent-swallow: OK — every catch on the trust/IO surface uses its error or says why not.");
}
