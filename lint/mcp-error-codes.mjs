#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:mcp-error-codes — a code MCP's schema fixes is read from the schema,
// never written as a number (cloister-ca2582).
//
// MCP's schema, vendored at src/generated/mcp/, fixes the code of each error
// it defines: JSON-RPC's (`ParseError`, -32700, and -32600 to -32603) and
// MCP's own (`HeaderMismatchError`, -32020, to
// `UnsupportedProtocolVersionError`, -32022). The gateway reads each one it
// writes from there (`schemaCode`, src/backends.ts). Codes written by hand
// drifted from it: the edge answered a protocol version it does not support
// with -32600, JSON-RPC's code for a request that is not one, where MCP has
// -32022, and a `_meta` protocol version that disagreed with the header with
// -32600, where MCP has -32020 for a header that disagrees with the body.
//
// The rail reads every code the schema fixes by the rule the gateway reads
// one by (`fixedCodes`, src/mcp-error-codes.ts), and each script of the
// gateway's code through its program (lint/lib/gateway-program.mjs), which
// holds the schema too, as data no script writes, and refuses a negated
// numeric literal whose value is one of those codes: in a value or a type,
// in parentheses or not, however the number is written (TypeScript's parser
// gives its value, whatever separator, base or exponent it has). A comment
// is no code, so it is not read. A code made otherwise, a variable negated
// or a sum, is not followed. A script beneath the gateway's directories that
// the program does not hold is refused, since the rail cannot read it.
//
// Exit 0 clean, 1 on problems.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { fixedCodes } from "../src/mcp-error-codes.ts";
import { gatewayCode } from "./lib/gateway-program.mjs";
import { isScript } from "./lib/scripts.mjs";
import { trackedFiles } from "./lib/tracked-files.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Where MCP's schema is vendored, one JSON file for each revision. */
export const SCHEMA_DIR = "src/generated/mcp";

export const FIX = "read it from MCP's schema, as the constants in src/backends.ts do (`schemaCode`)";

/**
 * Every code a schema vendored in the checkout fixes, with the names of the
 * definitions that fix it, in the order the schemas write them.
 *
 * @param {string} root
 * @returns {Map<number, string[]>}
 */
export function schemaCodes(root = ROOT) {
  const codes = new Map();
  for (const rel of trackedFiles(root, `${SCHEMA_DIR}/*.json`)) {
    const schema = JSON.parse(readFileSync(resolve(root, rel), "utf8"));
    for (const [name, definition] of Object.entries(schema.$defs ?? {})) {
      for (const code of fixedCodes(definition)) codes.set(code, [...(codes.get(code) ?? []), name]);
    }
  }
  return codes;
}

/** The value `node` writes when it is a negated numeric literal, in parentheses or not; else null. */
function negatedLiteral(node) {
  if (!ts.isPrefixUnaryExpression(node) || node.operator !== ts.SyntaxKind.MinusToken) return null;
  let operand = node.operand;
  while (ts.isParenthesizedExpression(operand)) operand = operand.expression;
  return ts.isNumericLiteral(operand) ? -Number(operand.text) : null;
}

/**
 * Each code of `codes` that one script of the gateway's code writes as a number.
 *
 * @param {string} rel
 * @param {import("typescript").SourceFile} sourceFile
 * @param {Map<number, string[]>} codes
 * @returns {{ rel: string, line: number, column: number, code: number, names: string[] }[]}
 */
export function writtenCodes(rel, sourceFile, codes) {
  const out = [];
  const visit = (node) => {
    const value = negatedLiteral(node);
    if (value !== null && codes.has(value)) {
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      out.push({ rel, line: line + 1, column: character + 1, code: value, names: codes.get(value) });
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return out;
}

/**
 * What the rail refuses in the checkout at `root`: each code the gateway's
 * code writes as a number, each script there that its program does not hold,
 * and a checkout whose schema fixes no code, which the rail would pass
 * reading nothing.
 *
 * @param {string} root
 * @returns {{ codes: Map<number, string[]>, written: ReturnType<typeof writtenCodes>, unread: string[] }}
 */
export function collectWrittenCodes(root = ROOT) {
  const codes = schemaCodes(root);
  const { files, unread } = gatewayCode(root);
  const scripts = files.filter(({ rel }) => isScript(rel));
  return { codes, written: scripts.flatMap(({ rel, sourceFile }) => writtenCodes(rel, sourceFile, codes)), unread };
}

/**
 * The rail's refusals in the checkout at `root`, each a line to print.
 *
 * @param {string} root
 * @returns {string[]}
 */
export function problems(root = ROOT) {
  const { codes, written, unread } = collectWrittenCodes(root);
  return [
    ...(codes.size === 0 ? [`${SCHEMA_DIR}: no tracked schema there fixes an error's code, so this rail reads none`] : []),
    ...written.map((w) => `${w.rel}:${w.line}:${w.column}: ${w.code} is the code MCP's schema fixes for ${w.names.join(", ")}: ${FIX}`),
    ...unread.map((rel) => `${rel}: the gateway's code, and outside the gateway's program (tsconfig.json), so this rail cannot read it`),
  ];
}

if (startedAsScript(import.meta)) {
  const found = problems();
  if (found.length > 0) {
    console.error(`lint-mcp-error-codes: ${found.length} problem(s):`);
    for (const line of found) console.error(`  ✘ ${line}`);
    process.exit(1);
  }
  console.log(`lint-mcp-error-codes: the gateway writes none of the ${schemaCodes(ROOT).size} codes MCP's schema fixes as a number ✓`);
}
