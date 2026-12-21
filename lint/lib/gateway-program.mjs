// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The gateway's code as TypeScript reads it: the program the checkout's
// tsconfig.json makes, which the gate's tsc type-checks (src/ and vault/src/).
// A rail that reads the gateway's code reads this program, so each reads the
// files the type-check reads, with their syntax trees and the checker, and a
// process builds it once for each checkout.

import { resolve } from "node:path";

import ts from "typescript";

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
