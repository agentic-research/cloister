// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The trust/IO surface, read once for the rails that hold it: the gateway's
// storage, wire and routes, and the two trust Durable Objects, where a
// discarded error and an ad-hoc log line lose what the audit needs
// (lint:silent-swallow, cloister-bd7210; lint:log-shape, cloister-bd7e51).
//
// Each rail listed its files itself, by the ending `.ts`, and the two lists
// differed: log-shape read the two Durable Objects and silent-swallow did not.
// Both then matched the text, line by line. The files are now the gateway's
// program's (lint/lib/gateway-program.mjs), the ones the gate's tsc
// type-checks, each read as its syntax tree with the checker beside it. A
// tracked script on the surface that the program does not hold is named, so a
// rail refuses it rather than leave it unread.
//
// A log is written through one of two calls, which the checker resolves: a
// method of the platform's console, and the structured logger. What the
// checker cannot resolve, a value typed `any`, is outside what this reads.

import { relative, resolve, sep } from "node:path";

import ts from "typescript";

import { gatewayProgram } from "./gateway-program.mjs";
import { trackedScripts } from "./scripts.mjs";

/** The surface: each directory (ending `/`) and file, relative to the checkout. */
export const TRUST_SURFACE = Object.freeze(["src/storage/", "src/wire/", "src/routes/", "src/trust-store.ts", "src/vault-store.ts"]);

/** The structured logger, which writes a log line with its secret fields redacted (src/obs/log.ts). */
export const STRUCTURED_LOGGER = Object.freeze({ file: "src/obs/log.ts", name: "logEvent" });

/** Whether the checkout-relative path `rel` is on the surface. */
export function onTrustSurface(rel) {
  return TRUST_SURFACE.some((entry) => (entry.endsWith("/") ? rel.startsWith(entry) : rel === entry));
}

/**
 * The surface's code in the checkout at `root`: each source file of the
 * gateway's program on it, with the checker, and each tracked script on it
 * that the program does not hold.
 *
 * @param {string} root
 * @returns {{ root: string, checker: import("typescript").TypeChecker, files: { rel: string, sourceFile: import("typescript").SourceFile }[], unread: string[] }}
 */
export function trustSurface(root) {
  const { program, checker } = gatewayProgram(root);
  const all = program.getSourceFiles().map((sourceFile) => ({ rel: relativePath(root, sourceFile.fileName), sourceFile }));
  const held = new Set(all.map(({ rel }) => rel));
  return {
    root,
    checker,
    files: all.filter(({ rel, sourceFile }) => !sourceFile.isDeclarationFile && onTrustSurface(rel)),
    unread: trackedScripts(root).filter((rel) => onTrustSurface(rel) && !held.has(rel)),
  };
}

/** The platform's global value of each name, by checker. */
const globals = new WeakMap();

/** The platform's global value `name` (`console`, `JSON`), as the checker resolves it outside any module. */
function globalValue(checker, name) {
  if (!globals.has(checker)) globals.set(checker, new Map());
  const values = globals.get(checker);
  if (!values.has(name)) values.set(name, checker.resolveName(name, undefined, ts.SymbolFlags.Value, false));
  return values.get(name);
}

/**
 * Whether the identifier `node` names the platform's `console`, written as
 * itself or as a shorthand property (`{ console }`).
 *
 * @param {import("typescript").Identifier} node
 * @param {import("typescript").TypeChecker} checker
 */
export function namesConsole(node, checker) {
  const console = globalValue(checker, "console");
  if (console === undefined) return false;
  const symbol =
    ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
  return symbol === console;
}

/**
 * Whether `call` calls a method of the platform's console:
 * `console.method(…)` or `console["method"](…)`.
 *
 * @param {import("typescript").CallExpression} call
 * @param {import("typescript").TypeChecker} checker
 */
export function isConsoleCall(call, checker) {
  const callee = unwrapped(call.expression);
  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return false;
  const object = unwrapped(callee.expression);
  return ts.isIdentifier(object) && namesConsole(object, checker);
}

/**
 * Whether `call` is `JSON.stringify(…)`, the platform's.
 *
 * @param {import("typescript").CallExpression} call
 * @param {import("typescript").TypeChecker} checker
 */
export function isJsonStringify(call, checker) {
  const callee = unwrapped(call.expression);
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "stringify") return false;
  const object = unwrapped(callee.expression);
  const json = globalValue(checker, "JSON");
  return json !== undefined && ts.isIdentifier(object) && checker.getSymbolAtLocation(object) === json;
}

/**
 * Whether `call` calls the structured logger, by whatever name it was
 * imported under.
 *
 * @param {import("typescript").CallExpression} call
 * @param {import("typescript").TypeChecker} checker
 * @param {string} root the checkout, which STRUCTURED_LOGGER's file is relative to
 */
export function isStructuredLog(call, checker, root) {
  let symbol = checker.getSymbolAtLocation(unwrapped(call.expression));
  if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  return (symbol?.declarations ?? []).some(
    (declaration) =>
      ts.isFunctionDeclaration(declaration) &&
      declaration.name?.text === STRUCTURED_LOGGER.name &&
      relativePath(root, declaration.getSourceFile().fileName) === STRUCTURED_LOGGER.file,
  );
}

/**
 * Whether `node` wraps one expression and means it: parentheses, a type
 * assertion (`as`, `<T>`, `satisfies`) or a non-null assertion.
 */
export function isWrapper(node) {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  );
}

/** `expression` without the wrappers around it (`isWrapper`). */
export function unwrapped(expression) {
  let inner = expression;
  while (isWrapper(inner)) inner = inner.expression;
  return inner;
}

/** The 1-based line `node` starts on. */
export function lineOf(node) {
  const sourceFile = node.getSourceFile();
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

/** `file` relative to `root`, with `/` between its parts. */
function relativePath(root, file) {
  return relative(resolve(root), resolve(file)).split(sep).join("/");
}
