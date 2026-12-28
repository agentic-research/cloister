// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The gateway's code as TypeScript reads it: the program the checkout's
// tsconfig.json makes, which the gate's tsc type-checks (src/ and vault/src/).
// A rail that reads the gateway's code reads this program, so each reads the
// files the type-check reads, with their syntax trees and the checker, and a
// process builds it once for each checkout.
//
// The gateway's code is the program's files beneath src/ and vault/src/, less
// the unit tests vault/src keeps beside its code (`__tests__`), which run in
// Node and are not the gateway (`gatewayCode`). A tracked script there that
// the program does not hold is named, so a rail refuses it rather than leave
// it unread.

import { relative, resolve, sep } from "node:path";

import ts from "typescript";

import { trackedScripts } from "./scripts.mjs";

/** The directories whose files are the gateway's code: the Worker's and the vault's. */
export const GATEWAY_DIRS = Object.freeze(["src", "vault/src"]);

/** Whether the checkout-relative path `rel` is the gateway's code: beneath one of GATEWAY_DIRS, and no unit test. */
export function isGatewayPath(rel) {
  return GATEWAY_DIRS.some((dir) => rel.startsWith(`${dir}/`)) && !rel.split("/").includes("__tests__");
}

/** The program of each checkout, by its resolved path. */
const programs = new Map();

/**
 * @param {string} root the checkout, whose tsconfig.json makes the program
 * @returns {{ program: import("typescript").Program, checker: import("typescript").TypeChecker }}
 */
export function gatewayProgram(root) {
  const key = resolve(root);
  if (!programs.has(key)) {
    const configPath = resolve(key, "tsconfig.json");
    const config = ts.readConfigFile(configPath, ts.sys.readFile);
    if (config.error) throw new Error(`${configPath}: ${ts.flattenDiagnosticMessageText(config.error.messageText, "\n")}`);
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, key, undefined, configPath);
    const program = ts.createProgram({ rootNames: parsed.fileNames, options: { ...parsed.options, noEmit: true } });
    programs.set(key, { program, checker: program.getTypeChecker() });
  }
  return programs.get(key);
}

/**
 * The gateway's code in the checkout at `root`: each source file of its
 * program that is the gateway's code, with the checker, and each tracked
 * script there that the program does not hold.
 *
 * @param {string} root
 * @returns {{ checker: import("typescript").TypeChecker, files: { rel: string, sourceFile: import("typescript").SourceFile }[], unread: string[] }}
 */
export function gatewayCode(root) {
  const { program, checker } = gatewayProgram(root);
  const all = program.getSourceFiles().map((sourceFile) => ({ rel: relativePath(root, sourceFile.fileName), sourceFile }));
  const held = new Set(all.map(({ rel }) => rel));
  return {
    checker,
    files: all.filter(({ rel, sourceFile }) => !sourceFile.isDeclarationFile && isGatewayPath(rel)),
    unread: trackedScripts(root).filter((rel) => isGatewayPath(rel) && !held.has(rel)),
  };
}

/** The platform's global value of each name, by checker. */
const globals = new WeakMap();

/** The platform's global value `name` (`console`, `JSON`), as the checker resolves it outside any module. */
export function globalValue(checker, name) {
  if (!globals.has(checker)) globals.set(checker, new Map());
  const values = globals.get(checker);
  if (!values.has(name)) values.set(name, checker.resolveName(name, undefined, ts.SymbolFlags.Value, false));
  return values.get(name);
}

/**
 * Whether the identifier `node` names the platform's global value `name`,
 * written as itself or as a shorthand property (`{ console }`).
 *
 * @param {import("typescript").Identifier} node
 * @param {string} name
 * @param {import("typescript").TypeChecker} checker
 */
export function namesGlobal(node, name, checker) {
  const value = globalValue(checker, name);
  if (value === undefined) return false;
  const symbol =
    ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
  return symbol === value;
}

/** What a generic type admits: its constraint, or `undefined` for one that admits anything. */
export function constraintOf(type, checker) {
  const constraint = checker.getBaseConstraintOfType(type);
  return constraint === undefined || constraint === type ? undefined : constraint;
}

/**
 * The names a key of `type` may be: a string or number literal's value, each
 * member's of a union, and a generic key's constraint's. A symbol or a number
 * names no member a name does. `null` is any name: a key of any other type
 * (`string`, a template literal) may be.
 *
 * @param {import("typescript").Type} type
 * @param {import("typescript").TypeChecker} checker
 * @returns {string[] | null}
 */
export function keyNames(type, checker) {
  if (type.isUnion()) {
    const each = type.types.map((member) => keyNames(member, checker));
    return each.includes(null) ? null : each.flat();
  }
  if (type.isStringLiteral() || type.isNumberLiteral()) return [String(type.value)];
  if (type.flags & (ts.TypeFlags.ESSymbolLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.Never)) return [];
  if (type.flags & ts.TypeFlags.Instantiable) {
    const constraint = constraintOf(type, checker);
    return constraint === undefined ? null : keyNames(constraint, checker);
  }
  return null;
}

/** The names a property name gives: the one written, or a computed one's key names. */
export function propertyNames(name, checker) {
  return ts.isComputedPropertyName(name) ? keyNames(checker.getTypeAtLocation(name.expression), checker) : [name.text];
}

/** `file` relative to the checkout at `root`, written with `/`. */
export function relativePath(root, file) {
  return relative(resolve(root), resolve(file)).split(sep).join("/");
}
