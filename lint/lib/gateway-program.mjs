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

/** `file` relative to the checkout at `root`, written with `/`. */
export function relativePath(root, file) {
  return relative(resolve(root), resolve(file)).split(sep).join("/");
}
