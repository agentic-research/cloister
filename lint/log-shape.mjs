// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:log-shape — cloister-bd7e51 rail.
//
// On the trust/IO surface, an operational log MUST be structured — one JSON
// object emitted through `logEvent` (src/obs/log.ts) or `console.X(JSON.stringify(…))`.
// This rail forbids the opposite: an ad-hoc log, `console.warn("…")` /
// `console.error(`…`)` / `console.error(err)`, whose argument is a string or
// any value but one JSON object.
//
// Why: an ad-hoc log is the cloister-3ad090 class. An unstructured message
// (a) can't be queried on a stable schema (the "silence is evidence" audit,
// §13.2, has to re-parse prose), and (b) interpolates values into a string
// with no redaction seam, so a secret can leak the moment someone drops one
// into the template. `logEvent` gives both — a fixed {target,op,outcome}
// spine and secret-field redaction — so the fix is always "use logEvent".
//
// Structured emits are NOT flagged: the §13.4 denial-audit plane
// (`buildDenialAuditEntry`), the ReceiptEmitter/MetricEmitter `{kind:…}` contract,
// and the credential-isolation/v1 error schema each pass one argument,
// `JSON.stringify` of an object, and stay on their own schemas.
//
// The rail reads the surface's code with TypeScript's parser and checker
// (lint/lib/trust-surface.mjs), and holds every use of the platform's
// console there, not only a call written `console.X(`: each is a call of one
// of its methods with one argument, `JSON.stringify` of a value the checker
// types as an object (not an array, a function, or `any`). A use of
// `console` as a value, which would log through another name, is refused
// too.
//
// A genuine exception carries an inline `lint-allow-string-log: <reason>` on the
// line the use is on or within the three lines above it. Edit-stable,
// self-documenting — same annotation discipline as lint:silent-swallow.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { namesGlobal } from "./lib/gateway-program.mjs";
import { exemptionsIn } from "./lib/markers.mjs";
import { lineOf } from "./lib/scripts.mjs";
import { isJsonStringify, isWrapper, trustSurface, unwrapped } from "./lib/trust-surface.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** What a comment that exempts a use starts with; its reason follows. */
export const ALLOW_MARKER = "lint-allow-string-log:";

/** How many lines above a use its marker may be. */
export const ALLOW_LOOKBACK = 3;

/** Whether `node` is written in a type query (`typeof console`), which names a type and runs nothing. */
function inTypeQuery(node) {
  let up = node;
  while (ts.isQualifiedName(up.parent)) up = up.parent;
  return ts.isTypeQueryNode(up.parent);
}

/** The node that holds `node` and what wraps it (`isWrapper`). */
function holder(node) {
  let up = node;
  while (isWrapper(up.parent)) up = up.parent;
  return { node: up, parent: up.parent };
}

/** The call of a console method that the reference `console` is the object of, if it is one: `console.method(…)`. */
function consoleCallOf(reference) {
  const access = holder(reference);
  if (!(ts.isPropertyAccessExpression(access.parent) || ts.isElementAccessExpression(access.parent)) || access.parent.expression !== access.node) return undefined;
  const callee = holder(access.parent);
  return ts.isCallExpression(callee.parent) && callee.parent.expression === callee.node ? callee.parent : undefined;
}

/** Whether `type` is one JSON object's: an object, not an array, a tuple, a function or `any`. */
function isObjectType(type, checker) {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
  if (type.isUnion()) return type.types.every((member) => isObjectType(member, checker));
  return (
    checker.isTypeAssignableTo(type, checker.getNonPrimitiveType()) &&
    !checker.isArrayType(type) &&
    !checker.isTupleType(type) &&
    type.getCallSignatures().length === 0
  );
}

/** Whether `call`, a call of a console method, logs one JSON object: its one argument is `JSON.stringify` of an object. */
function isStructured(call, checker) {
  if (call.arguments.length !== 1) return false;
  const argument = unwrapped(call.arguments[0]);
  if (!ts.isCallExpression(argument) || !isJsonStringify(argument, checker) || argument.arguments.length === 0) return false;
  return isObjectType(checker.getTypeAtLocation(argument.arguments[0]), checker);
}

/**
 * Each use of the platform's console in one file of the surface that is not
 * a structured log and carries no marker, by its line.
 *
 * @param {string} rel the file, relative to the checkout
 * @param {import("typescript").SourceFile} sourceFile
 * @param {import("typescript").TypeChecker} checker
 * @returns {{ rel: string, line: number }[]}
 */
export function unstructuredLogs(rel, sourceFile, checker) {
  const markers = exemptionsIn(sourceFile, ALLOW_MARKER);
  const out = [];
  const visit = (node) => {
    if (ts.isIdentifier(node) && !inTypeQuery(node) && namesGlobal(node, "console", checker)) {
      const call = consoleCallOf(node);
      const line = lineOf(node);
      const marked = markers.some((marker) => marker.line <= line && line - marker.line <= ALLOW_LOOKBACK);
      if ((call === undefined || !isStructured(call, checker)) && !marked) out.push({ rel, line });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return out;
}

/**
 * The uses of the console on the trust/IO surface of the checkout at `root`
 * that are not structured logs, and each script on it the rail cannot read.
 *
 * @returns {{ violations: { rel: string, line: number }[], unread: string[] }}
 */
export function collectStringLogs(root = REPO_ROOT) {
  const { checker, files, unread } = trustSurface(root);
  return { violations: files.flatMap(({ rel, sourceFile }) => unstructuredLogs(rel, sourceFile, checker)), unread };
}

// ── CLI ──
if (startedAsScript(import.meta)) {
  const { violations, unread } = collectStringLogs();
  if (violations.length > 0 || unread.length > 0) {
    console.error("lint-log-shape: FAIL — unstructured logging on the trust/IO surface (cloister-bd7e51):");
    for (const v of violations) console.error(`  ✘ ${v.rel}:${v.line}: the console, used for something other than console.X(JSON.stringify(<object>))`);
    for (const rel of unread) console.error(`  ✘ ${rel}: on the trust/IO surface, and outside the gateway's program (tsconfig.json), so this rail cannot read it`);
    console.error("\n  An operational log here must be STRUCTURED — use `logEvent` from src/obs/log.ts");
    console.error("  ({target, op, outcome, …} with secret-field redaction), not an ad-hoc string.");
    console.error("  An ad-hoc log can't be queried on a stable schema and has no redaction seam —");
    console.error("  the cloister-3ad090 class. Justify a real exception with an inline");
    console.error("  `lint-allow-string-log: <reason>` on or just above the call.");
    process.exit(1);
  }
  console.log("lint-log-shape: OK — no ad-hoc logging on the trust/IO surface.");
}
