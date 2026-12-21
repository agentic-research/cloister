// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:silent-swallow — cloister-bd7210 Phase 2 rail.
//
// A bare `catch {` (no error binding) that returns a silent default
// (null/false/undefined) *discards the error entirely* — you can't tell "notme
// is down" from "notme is misconfigured" from "the bytes were malformed". That
// exact pattern turned a two-line key mismatch into a P2 debugging nightmare
// (cloister-3ad090: notmeBundleFetcher's bare `catch { return null }`).
//
// But many silent returns are legitimate — a verify PREDICATE returning
// `false`/`null` on bad input IS its contract. So the gate is not "never return
// a default"; it is "never DISCARD the error silently WITHOUT saying why". Each
// such site must either surface the error (log it / return a typed error /
// rethrow) or carry an inline `lint-allow-silent: <reason>` justification.
//
// Scope: the trust/IO surface (lint/lib/trust-surface.mjs) — where losing the
// error has security or debuggability cost. The allowlist-by-annotation is
// edit-stable (unlike line numbers) and self-documenting: the reason lives
// next to the code. This is the repeatable half of the audit; the reasons
// collected here are also the raw material for the logging story (bd7e51).
//
// The rail reads the surface's code with TypeScript's parser and checker. A
// clause discards its error silently when it binds none, returns a silent
// default — nothing, or a value the checker types as `null`, `undefined`,
// `void` or `false` — and neither throws nor logs (a call of a console method
// or of `logEvent`). It counts what the clause runs itself: a function or a
// class written inside it runs elsewhere. A comment inside the clause that
// starts `lint-allow-silent:` and gives a reason exempts it.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { markersIn } from "./lib/markers.mjs";
import { isConsoleCall, isStructuredLog, lineOf, trustSurface, unwrapped } from "./lib/trust-surface.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** What a comment that exempts a clause starts with; its reason follows. */
export const ALLOW_MARKER = "lint-allow-silent:";

/** Calls `visit` on each node beneath `node` that `node` runs itself: none beneath a function or class written in it. */
function eachOwnNode(node, visit) {
  ts.forEachChild(node, (child) => {
    if (ts.isFunctionLike(child) || ts.isClassLike(child)) return;
    visit(child);
    eachOwnNode(child, visit);
  });
}

/** Whether `statement` returns a silent default: nothing, or what the checker types as null, undefined, void or false. */
function returnsSilentDefault(statement, checker) {
  if (statement.expression === undefined) return true;
  const type = checker.getTypeAtLocation(unwrapped(statement.expression));
  return [checker.getNullType(), checker.getUndefinedType(), checker.getVoidType(), checker.getFalseType()].includes(type);
}

/**
 * Each catch clause in one file of the surface that discards its error
 * silently and carries no marker, by the line its `catch` is on.
 *
 * @param {string} rel the file, relative to the checkout
 * @param {import("typescript").SourceFile} sourceFile
 * @param {import("typescript").TypeChecker} checker
 * @param {string} root the checkout
 * @returns {{ rel: string, line: number }[]}
 */
export function silentSwallows(rel, sourceFile, checker, root) {
  const markers = markersIn(sourceFile, ALLOW_MARKER).filter((marker) => marker.reason !== "");
  const out = [];
  const visit = (node) => {
    if (ts.isCatchClause(node) && node.variableDeclaration === undefined) {
      let silent = false;
      let surfaced = false;
      eachOwnNode(node.block, (inner) => {
        if (ts.isReturnStatement(inner) && returnsSilentDefault(inner, checker)) silent = true;
        if (ts.isThrowStatement(inner)) surfaced = true;
        if (ts.isCallExpression(inner) && (isConsoleCall(inner, checker) || isStructuredLog(inner, checker, root))) surfaced = true;
      });
      const from = node.block.getStart(sourceFile);
      const marked = markers.some((marker) => marker.pos >= from && marker.end <= node.block.end);
      if (silent && !surfaced && !marked) out.push({ rel, line: lineOf(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return out;
}

/**
 * The clauses on the trust/IO surface of the checkout at `root` that discard
 * their error silently, and each script on it the rail cannot read.
 *
 * @returns {{ violations: { rel: string, line: number }[], unread: string[] }}
 */
export function collectSilentSwallows(root = REPO_ROOT) {
  const { checker, files, unread } = trustSurface(root);
  return { violations: files.flatMap(({ rel, sourceFile }) => silentSwallows(rel, sourceFile, checker, root)), unread };
}

// ── CLI ──
if (startedAsScript(import.meta)) {
  const { violations, unread } = collectSilentSwallows();
  if (violations.length > 0 || unread.length > 0) {
    console.error("lint-silent-swallow: FAIL (cloister-bd7210):");
    for (const v of violations) console.error(`  ✘ ${v.rel}:${v.line}: a catch that binds no error returns a silent default and neither throws nor logs`);
    for (const rel of unread) console.error(`  ✘ ${rel}: on the trust/IO surface, and outside the gateway's program (tsconfig.json), so this rail cannot read it`);
    console.error("\n  Each must SURFACE the error — log it, return a typed error, or rethrow —");
    console.error("  or carry an inline `lint-allow-silent: <reason>` when the silent default is");
    console.error("  the contract (e.g. a verify predicate). A discarded error is the cloister-3ad090");
    console.error("  class: you lose the difference between down / misconfigured / malformed.");
    process.exit(1);
  }
  console.log("lint-silent-swallow: OK — no unjustified silent error-discards on the trust/IO surface.");
}
