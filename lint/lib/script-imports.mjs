// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a script loads, read with TypeScript's parser: each specifier it
// writes, and each way it runs code by a value it computes.
//
// A rail that holds what a module may load reads it here, so each reads a
// module the same way: lint:runtime-processes (ADR-0063),
// cli/test/cli-boundary.test.mjs and cli/test/generated-typescript.test.mjs.
// A pattern over the text reads an import in a comment or a string as one,
// and cannot tell a computed specifier from a written one.

import { isBuiltin } from "node:module";
import { extname } from "node:path";
import ts from "typescript";

/**
 * `process`'s functions that load code by a name or a path given at run time,
 * read wherever the name appears: no other API uses them. Its `binding`, a
 * name other values use too, is read where it is `process`'s.
 */
const LOADER_NAMES = new Set(["getBuiltinModule", "_linkedBinding", "dlopen"]);

/** `process`, as a module reads it without importing it. */
function isProcess(node) {
  if (ts.isIdentifier(node)) return node.text === "process";
  return ts.isPropertyAccessExpression(node) && node.name.text === "process" &&
    ts.isIdentifier(node.expression) && node.expression.text === "globalThis";
}

/**
 * What `text` imports, by TypeScript's parser, and each way it runs code by a
 * value it computes, as a phrase with its line. A type-only import loads
 * nothing, so it is not read.
 *
 * @returns {{specifiers: string[], loaders: string[]}}
 */
export function readImports(file, text) {
  const kind = [".ts", ".mts", ".cts"].includes(extname(file)) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const specifiers = [];
  const loaders = [];
  const at = (node) => `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!node.importClause?.isTypeOnly) specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!node.isTypeOnly) specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const { expression } = node.moduleReference;
      if (node.isTypeOnly) {
        // erased
      } else if (ts.isStringLiteralLike(expression)) specifiers.push(expression.text);
      else loaders.push(`require() of a computed specifier (${at(node)})`);
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = node.expression;
      const [argument] = node.arguments ?? [];
      const loads = callee.kind === ts.SyntaxKind.ImportKeyword ? "import()"
        : ts.isIdentifier(callee) && callee.text === "require" ? "require()"
          : null;
      if (loads !== null && argument && ts.isStringLiteralLike(argument)) specifiers.push(argument.text);
      else if (loads !== null) loaders.push(`${loads} of a computed specifier (${at(node)})`);
      if (ts.isIdentifier(callee) && callee.text === "Function") loaders.push(`the Function constructor (${at(node)})`);
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === "binding" && isProcess(node.expression)) {
      loaders.push(`process.binding (${at(node)})`);
    } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      const name = node.argumentExpression.text;
      if (LOADER_NAMES.has(name) || (name === "binding" && isProcess(node.expression))) {
        loaders.push(`process.${name} (${at(node)})`);
      }
    } else if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && isProcess(node.initializer)) {
      for (const element of node.name.elements) {
        if ((element.propertyName ?? element.name).getText(source) === "binding") loaders.push(`process.binding (${at(element)})`);
      }
    } else if (ts.isIdentifier(node) && node.text === "eval") {
      loaders.push(`eval (${at(node)})`);
    } else if (ts.isIdentifier(node) && LOADER_NAMES.has(node.text)) {
      loaders.push(`process.${node.text} (${at(node)})`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { specifiers, loaders };
}

/** The builtin (`node:fs`) or package (`yaml`, `@scope/name`) a bare specifier names, or null for a URL or a path. */
export function moduleName(spec) {
  if (isBuiltin(spec)) return `node:${spec.replace(/^node:/, "")}`;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(spec) || spec.startsWith("/")) return null;
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}
