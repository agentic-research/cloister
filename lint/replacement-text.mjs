#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:replacement-text — a replacement that is a value is passed as a
// function (cloister-ca2582).
//
// String.prototype.replace and replaceAll read a replacement given as text as
// a pattern: `$$` is one `$`, `$&` the match, `` $` `` and `$'` the text
// before and after it, `$1` to `$99` and `$<name>` its groups. Text written at
// the call shows what it means, and a "$1" there is meant. A value does not:
// the launcher expanded `~` with a HOME holding `$&` into the "~" it matched,
// and the facts report wrote a service account holding `$&` into a principal
// as the "{}" it replaced. A function's result is inserted as it is, so a
// value is passed as `() => value`.
//
// The rail reads every tracked script with TypeScript's parser, and refuses a
// call of a member named `replace` or `replaceAll` (`.replace`, `?.replace`,
// `["replace"]`) whose replacement, its second argument, is not one of:
//   - a function: an arrow function or a function expression;
//   - text with nothing computed in it: a string literal, or a template
//     literal with no substitution;
//   - a choice between those: a conditional expression, in parentheses or not.
// It refuses as well what hides a replacement from it: a spread argument, a
// replace method passed on through `.call`, `.apply` or `.bind`, and
// `Symbol.replace`. A replace method read into a variable is not followed.
//
// The parser does not know a receiver's type, so another object's method of
// either name is read the same way. None in this tree is; when one is, this
// rail needs a way to tell the two apart.
//
// Exit 0 clean, 1 on problems.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { trackedFiles } from "./lib/tracked-files.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NAMES = new Set(["replace", "replaceAll"]);
const PASSED_ON = new Set(["call", "apply", "bind"]);
const PATHSPECS = ["*.mjs", "*.cjs", "*.js", "*.jsx", "*.ts", "*.mts", "*.cts", "*.tsx"];

export const FIX = "pass it as a function, () => value, since replace reads `$&`, `$1`, `$$` and the like in replacement text";

/** Every tracked script the rail reads, relative to `root`. */
export function scripts(root = ROOT) {
  return trackedFiles(root, ...PATHSPECS);
}

function scriptKind(path) {
  if (path.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (/\.[cm]?ts$/.test(path)) return ts.ScriptKind.TS;
  if (path.endsWith(".jsx")) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

/** The member a property or element access names, or null. */
function memberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return null;
}

/** Whether a replacement is written at the call: a function, literal text, or a choice between them. */
export function writtenAtCall(node) {
  if (ts.isParenthesizedExpression(node)) return writtenAtCall(node.expression);
  if (ts.isConditionalExpression(node)) return writtenAtCall(node.whenTrue) && writtenAtCall(node.whenFalse);
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

/**
 * Each refusal in one script.
 *
 * @param {string} path  repository-relative; its extension says how it is parsed
 * @param {string} text
 * @returns {{line: number, column: number, text: string, reason: string}[]}
 */
export function refusedIn(path, text) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(path));
  const out = [];
  const refuse = (node, reason) => {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    out.push({ line: line + 1, column: character + 1, text: node.getText(source).replace(/\s+/g, " ").slice(0, 100), reason });
  };
  const visit = (node) => {
    const name = memberName(node);
    if (name !== null && PASSED_ON.has(name) && NAMES.has(memberName(node.expression))) {
      refuse(node, `a replace method passed on through .${name} hides its replacement: call it, and ${FIX}`);
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Symbol" && node.name.text === "replace") {
      refuse(node, `Symbol.replace hides a replacement: call replace, and ${FIX}`);
    }
    if (ts.isCallExpression(node) && NAMES.has(memberName(node.expression))) {
      const spread = node.arguments.findIndex((argument) => ts.isSpreadElement(argument));
      if (spread !== -1 && spread <= 1) {
        refuse(node.arguments[spread], `a spread argument hides the replacement: write it at the call, and ${FIX}`);
      } else if (node.arguments.length >= 2 && !writtenAtCall(node.arguments[1])) {
        refuse(node.arguments[1], `the replacement is a value: ${FIX}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** Every refusal across the tracked tree: [{file, line, column, text, reason}]. */
export function problems(root = ROOT) {
  const out = [];
  for (const file of scripts(root)) {
    let text;
    try {
      text = readFileSync(resolve(root, file), "utf8");
    } catch (error) {
      // A tracked path deleted in the working tree holds no call; anything
      // else is reported.
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const refusal of refusedIn(file, text)) out.push({ file, ...refusal });
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = problems();
  if (found.length > 0) {
    console.error(`lint-replacement-text: ${found.length} replacement(s) not written at the call:`);
    for (const p of found) console.error(`  ${p.file}:${p.line}:${p.column}: ${p.text}\n    ${p.reason}`);
    process.exit(1);
  }
  console.log(`lint-replacement-text: every replacement in ${scripts().length} tracked scripts is written at its call ✓`);
}
