// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a script holds and does nothing with: an import, a local, a parameter
// or a private member that nothing in it reads, a statement that nothing
// reaches.
//
// TypeScript's checker marks each (`reportsUnnecessary`, the mark an editor
// greys code out by), and it is asked here of every tracked script: the
// program's, the tests', the rails' and the generated ones. A type check would
// say it of the scripts it reads, and none reads most of the CLI's, the rails'
// and the generators'.
//
// Each script is read in a program of its own. No import is followed and no
// library is loaded, since what reads a script's local is in the script, and a
// declaration file (`declare module "node:http"`) is not read beside it: one
// that gives a name as a type alone has the checker take a call of it for no
// read. What a module exports is read elsewhere, and `uncalled` (uncalled.mjs)
// says of what ships whether it is.
//
// A parameter that only keeps the place of the ones after it is named with an
// underscore first, which the checker takes as meant.

import { resolve } from "node:path";

import ts from "typescript";

import { trackedScripts } from "./scripts.mjs";

/** How a script is read, in either language: as a module, whose names are its own. */
const OPTIONS = Object.freeze({
  allowJs: true,
  allowUnreachableCode: false,
  allowUnusedLabels: false,
  checkJs: true,
  module: ts.ModuleKind.ESNext,
  moduleDetection: ts.ModuleDetectionKind.Force,
  noLib: true,
  noResolve: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  target: ts.ScriptTarget.ESNext,
  types: [],
});

/**
 * What each tracked script of the checkout at `root` does nothing with, as
 * `<path>:<line>: <what the checker says>`, in the scripts' order.
 *
 * @param {string} root
 * @returns {string[]}
 */
export function unnecessary(root) {
  const host = ts.createCompilerHost(OPTIONS);
  return trackedScripts(root).flatMap((path) => {
    const file = resolve(root, path);
    const program = ts.createProgram([file], OPTIONS, host);
    const source = program.getSourceFile(file);
    return program
      .getSemanticDiagnostics(source)
      .filter((diagnostic) => diagnostic.reportsUnnecessary)
      .map(({ start, messageText }) => `${path}:${source.getLineAndCharacterOfPosition(start).line + 1}: ${ts.flattenDiagnosticMessageText(messageText, " ")}`);
  });
}
