// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A number another repository's TypeScript declares, read by its syntax.
//
// A rail that holds cloister to another repository's constant reads that
// repository's file as data and never runs it: a checkout holds whatever is
// there. So the file is parsed with TypeScript's parser, and the constant's
// initializer is evaluated only where it is arithmetic on numerals: a numeric
// literal (TypeScript writes its value out, separators and radix included),
// parentheses, a sign, and + - * /. Anything else is refused, never guessed
// at. timing-invariants.mjs reads notme's BUNDLE_MAX_AGE_MS so.

import ts from "typescript";

/** A file that declares no number this reader can read under the name asked for. */
export class ConstantReadError extends Error {}

const OPERATORS = new Map([
  [ts.SyntaxKind.PlusToken, (a, b) => a + b],
  [ts.SyntaxKind.MinusToken, (a, b) => a - b],
  [ts.SyntaxKind.AsteriskToken, (a, b) => a * b],
  [ts.SyntaxKind.SlashToken, (a, b) => a / b],
]);

/** `file:line` of `node` in `source`. */
function where(source, node) {
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
  return `${source.fileName}:${line + 1}`;
}

/** The value of `node`, which must be arithmetic on numerals. */
function evaluate(source, node) {
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isParenthesizedExpression(node)) return evaluate(source, node.expression);
  if (ts.isPrefixUnaryExpression(node)) {
    if (node.operator === ts.SyntaxKind.MinusToken) return -evaluate(source, node.operand);
    if (node.operator === ts.SyntaxKind.PlusToken) return evaluate(source, node.operand);
  }
  if (ts.isBinaryExpression(node)) {
    const apply = OPERATORS.get(node.operatorToken.kind);
    if (apply !== undefined) return apply(evaluate(source, node.left), evaluate(source, node.right));
  }
  throw new ConstantReadError(`${where(source, node)}: ${node.getText(source)} is not arithmetic on numerals`);
}

/**
 * The value of the one top-level `const` named `name` in the TypeScript
 * `text`, exported or not. A file that declares none, or more than one, or
 * whose initializer is not arithmetic on numerals or comes to no finite
 * number, is refused with a ConstantReadError that says where.
 *
 * @param {string} text
 * @param {{ name: string, fileName: string }} options `fileName` names the file in what is refused
 * @returns {number}
 */
export function numericConstant(text, { name, fileName }) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declarations = source.statements
    .filter((statement) => ts.isVariableStatement(statement))
    .filter((statement) => (statement.declarationList.flags & ts.NodeFlags.Const) !== 0)
    .flatMap((statement) => statement.declarationList.declarations)
    .filter((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name);
  if (declarations.length !== 1) {
    const count = declarations.length === 0 ? "no" : String(declarations.length);
    throw new ConstantReadError(`${fileName} declares ${count} top-level const ${name}`);
  }
  const [declaration] = declarations;
  if (declaration.initializer === undefined) {
    throw new ConstantReadError(`${where(source, declaration)}: ${name} has no initializer`);
  }
  const value = evaluate(source, declaration.initializer);
  if (!Number.isFinite(value)) {
    throw new ConstantReadError(`${where(source, declaration.initializer)}: ${name} comes to ${value}, which is no finite number`);
  }
  return value;
}
