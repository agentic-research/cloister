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
