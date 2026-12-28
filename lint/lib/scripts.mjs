// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The scripts a rail reads, and how it parses one.
//
// A script is a tracked file in a language TypeScript's parser reads:
// JavaScript or TypeScript, a module of either system, with JSX or without.
// Its ending says which, and the parser is told what it reads by the ending.
// A file of any other ending is refused, not read as JavaScript.
//
// Every rail that reads code lists and parses its scripts here, so each reads
// the same files, and reads each the same way.

import { extname } from "node:path";
import ts from "typescript";

import { trackedFiles } from "./tracked-files.mjs";

/**
 * Each ending a script is written with, as the pathspec git lists it by. It is
 * written as a list literal, not frozen: lint:structured-parse reads the names
 * a literal holds, and a list it cannot read may hold none, which would have
 * git list every file.
 */
export const SCRIPT_PATHSPECS = ["*.js", "*.mjs", "*.cjs", "*.jsx", "*.ts", "*.mts", "*.cts", "*.tsx"];

/** Every tracked script, relative to `root`. */
export function trackedScripts(root) {
  return trackedFiles(root, ...SCRIPT_PATHSPECS);
}

/** Whether the file at `path` is a script: its name ends as a pathspec names. */
export function isScript(path) {
  return SCRIPT_PATHSPECS.includes(`*${extname(path)}`);
}

/**
 * How the parser reads the script at `path`, by its ending: one the pathspecs
 * name, or it is refused.
 */
export function scriptKind(path) {
  if (!isScript(path)) {
    throw new Error(`${path} is not a script: a script's name ends in ${SCRIPT_PATHSPECS.map((spec) => spec.slice(1)).join(", ")}`);
  }
  switch (extname(path)) {
    case ".jsx":
      return ts.ScriptKind.JSX;
    case ".tsx":
      return ts.ScriptKind.TSX;
    case ".ts":
    case ".mts":
    case ".cts":
      return ts.ScriptKind.TS;
    default:
      return ts.ScriptKind.JS;
  }
}

/** The script at `path`, parsed as its ending says it is written, each node with its parent. */
export function parseScript(path, text) {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(path));
}

/** Where `node` starts in its script: its line and its column, each from 1. */
export function startOf(node) {
  const source = node.getSourceFile();
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
  return { line: line + 1, column: character + 1 };
}

/** The line `node` starts on, from 1. */
export function lineOf(node) {
  return startOf(node).line;
}

/** What `node` says, as a refusal quotes it: its text on one line, up to its first 100 characters. */
export function quotedText(node) {
  return node.getText().replace(/\s+/g, " ").slice(0, 100);
}

/** The member a property or element access names as text, `a.name` or `a["name"]`, or null. */
export function memberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return null;
}

/**
 * The text of the script `file`, each character that is no part of a token
 * blanked; a line ends where it ended, so line numbers hold.
 *
 * What is a token is the parser's to say, not a scan of the text's: the `//`
 * in `"https://api.anthropic.com"` is part of a string, and a scan that read
 * it as a comment let exactly the literal lint:harness-target-literals exists
 * for pass clean (cloister-742e19). The tokens are the leaves of the tree the
 * parser builds, and what lies between them is whitespace and comments. A
 * JSDoc comment the parser keeps as a node of its own is a comment all the
 * same. The CLI's boundary test reads the product's code through it too.
 *
 * @param {string} file
 * @param {string} text
 * @returns {string}
 */
export function codeText(file, text) {
  const source = parseScript(file, text);
  const kept = new Uint8Array(text.length);
  const visit = (node) => {
    if (ts.isJSDoc(node)) return;
    const children = node.getChildren(source);
    if (children.length === 0) {
      const start = node.getStart(source);
      if (start < node.end) kept.fill(1, start, node.end);
      return;
    }
    for (const child of children) visit(child);
  };
  visit(source);
  let code = "";
  for (let at = 0; at < text.length; at += 1) code += kept[at] === 1 || text[at] === "\n" ? text[at] : " ";
  return code;
}
