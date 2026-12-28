// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the code that ships declares and no code reads.
//
// The code that ships is each tracked script beneath SHIPPED that is no test's
// and that no generator wrote. What reads it is each tracked script that is no
// test's: the rest of what ships, and the scripts beside it (`gen/`, `lint/`,
// `dev/`). A test reads a name too, and that alone keeps nothing: code that
// only its tests call is run nowhere else, and says the program does what it
// does not.
//
// TypeScript's checker says what each name stands for, through imports and
// exports, a namespace, and a module imported where it is needed
// (`const { a } = await import("./b.mjs")`), as the CLI's commands import
// theirs. A declaration is one at the top of a module: a function, a class, a
// variable, an enum, an interface or a type. A method of a class or of an
// object is not one, and a module handed whole to a function is not followed.
// A module is read as itself, and never as the declaration file beside it
// (`a.d.mts` for `a.mjs`), which types it for another type-check.

import { resolve } from "node:path";

import ts from "typescript";

import { relativePath } from "./gateway-program.mjs";
import { trackedScripts } from "./scripts.mjs";
import { isTestFile } from "./tracked-files.mjs";

/** The directories whose scripts are the code that ships: the command's, the Worker's and the vault's. */
export const SHIPPED = Object.freeze(["bin/", "cli/", "src/", "vault/src/"]);

/** Whether the tracked script at `path` is code that ships, and written here. */
const ships = (path) => SHIPPED.some((dir) => path.startsWith(dir)) && !path.startsWith("src/generated/") && !ts.isDeclarationFileName(path);

/** The program the scripts at `paths` make, each beneath `root`. */
function programOf(root, paths) {
  const options = {
    allowJs: true,
    allowImportingTsExtensions: true,
    lib: ["lib.es2022.d.ts"],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    types: [],
  };
  const beside = new Set(paths.map((path) => resolve(root, path.replace(/\.([cm]?)js$/, ".d.$1ts"))));
  const host = ts.createCompilerHost(options);
  return ts.createProgram(paths.map((path) => resolve(root, path)), options, {
    ...host,
    fileExists: (path) => !(ts.isDeclarationFileName(path) && beside.has(resolve(path))) && host.fileExists(path),
  });
}

/** The declarations a module's own statements make, each with the name it gives. */
function declarations(sourceFile) {
  return sourceFile.statements.flatMap((statement) =>
    (ts.isVariableStatement(statement) ? statement.declarationList.declarations : [statement]).filter((node) => node.name !== undefined && ts.isIdentifier(node.name)));
}

/** The symbol the identifier `node` reads: a name taken from an object by a pattern is the object's member. */
function read(node, checker) {
  const { parent } = node;
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) return checker.getShorthandAssignmentValueSymbol(parent);
  if (ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent) && (parent.propertyName ?? parent.name) === node) {
    return checker.getTypeAtLocation(parent.parent).getProperty(node.text);
  }
  return checker.getSymbolAtLocation(node);
}

/** Whether the identifier `node` only hands a name on: it stands in an import's clause or an export's. */
const handsOn = (node) => ts.findAncestor(node, (at) => ts.isImportDeclaration(at) || ts.isExportDeclaration(at)) !== undefined;

/**
 * Each name the shipped code of the checkout at `root` declares that no code
 * reads outside the declaration itself, as `<path> <name>`, in order.
 *
 * @param {string} root
 * @returns {string[]}
 */
export function uncalled(root) {
  const scripts = trackedScripts(root).filter((path) => !isTestFile(path));
  const program = programOf(root, scripts);
  const checker = program.getTypeChecker();
  const sources = program.getSourceFiles().map((source) => ({ source, path: relativePath(root, source.fileName) }));
  const code = sources.filter(({ path }) => scripts.includes(path));

  /** Each declaration no read of has been found yet. */
  const unread = new Map(code.filter(({ path }) => ships(path)).flatMap(({ source, path }) => declarations(source).map((node) => [node, `${path} ${node.name.text}`])));
  const visit = (node) => {
    if (ts.isIdentifier(node) && !handsOn(node)) {
      const symbol = read(node, checker);
      const named = symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      const declared = named?.declarations ?? [];
      if (!declared.some((at) => at.getSourceFile() === node.getSourceFile() && at.pos <= node.pos && node.end <= at.end)) {
        for (const at of declared) unread.delete(at);
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const { source } of code) visit(source);
  return [...unread.values()].sort();
}
