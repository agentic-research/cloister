// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a set of scripts does with the files it reads: each read, what the
// program says of the name of the file it reads, each place the text it read
// is matched, and each place it is parsed. lint/structured-parse.mjs decides
// which matches a parser should read instead, and which parses belong to a
// file's one reader.
//
// TypeScript's parser reads every script, and the scripts are read as one
// program, the way a taint analysis reads one (Semgrep's taint mode, CodeQL's
// data flow): a value is followed from where it is made to where it is used,
// through whatever carries it.
//
// ── Values ────────────────────────────────────────────────────────────────
//
// A value is asked for at an access path: the value itself, or a part of it,
// written as steps: `.name` for a property, `[]` for an element of a list, a
// set, a map's entries or an object's values, `[0]`, `[1]`, … for the element
// at that place, which a destructuring pattern reads, `{}` for an object's
// keys, and `\n` for an entry of a listing (a line `git ls-files` prints). So
// a list or an object is followed as far as the program builds it: a property
// of what a function returns, an element a loop pushes, a field of each
// element a callback is given. A place is told apart where a list is written
// out and where a pattern destructures one, and in the pairs `Object.entries`
// gives and `Object.fromEntries` reads, whose key is at `[0]` and value at
// `[1]`. A call may reorder a list in place, so a place in what a variable or
// a call holds, a `Map`'s pairs among them, is read as any element.
//
// It is asked for in one of two domains:
//
//   - A name: the endings a file's name may have, the parameters it may come
//     from, and whether it may be a name the program does not say (`open`). A
//     name ends as its last part does: `node:path`'s `resolve`, `join` and
//     their kin by their last argument, a template or a sum by its last part,
//     a URL by its pathname. A condition narrows it where it holds: its
//     ending tested (`endsWith`, `===`, `extname`, a list's `includes`, a
//     `case`), or a pattern it matches (`test`, `exec`, `match`), whose
//     ending lib/name-patterns.mjs reads. A list of files is named by what
//     lists them: `git ls-files` by its pathspecs, `globSync` by its pattern.
//     A number names a file descriptor, whose file is not named.
//   - A text: the reads it may hold, each with what is known of its file's
//     name, and the parameters it may come from. It is carried by the string
//     methods that return it changed (CARRIES), a template or a sum it is part
//     of, `join`, `String()`, `Buffer.from` and a decoder's `decode`. A read is
//     a call of `node:fs`'s `readFileSync` or `readFile` (or a member of either
//     name), or `git show` and `git cat-file`, which print a file's text. A
//     module of Node's, and each of its functions, is known however a script
//     reaches it: an import, a load (`import(…)`, `require(…)`), a property
//     of either, and a `const`, or a `let` nothing writes again, that holds
//     or destructures one.
//
// Either is carried by a variable: its initializer, each value assigned to
// it, each property written to it and each element added to it, a `for … of`
// loop, a destructuring pattern and its defaults; by a choice, `||`, `??`, an
// object or a list literal and their spreads, `Object`'s `values`, `keys`,
// `entries` and `fromEntries`, a `Map`'s `get`, and the array methods that
// keep, pick or map elements; and by a function, out of what it returns, with
// each parameter given by the call. A value made in a way the rail does not
// follow is unknown: a name it is open, and a text it holds no read.
//
// ── Functions ─────────────────────────────────────────────────────────────
//
// A parameter is given by each call of its function: by name, in its file or
// in one that imports it (statically, or by destructuring a dynamic import),
// as the callback of an array method, of a promise's `then` or of a read, and
// as a function a tracked function is given and calls. A function whose value
// goes anywhere else (into an object, to a call the rail does not follow) has
// callers the rail cannot list, so a name its parameter gives is open. The
// program is the scripts the rail is given, every tracked one, so a function
// none of them calls is given nothing.
//
// The rail does not follow a method of a class or an object, a property
// written through a second name for the object, a module held by a binding
// written again, or a value carried by a call it does not model. A text
// handed to such a call is no longer followed, which is what handing it to a
// parser does: a call of a parser (PARSER_MODULES' functions, and `JSON.parse`)
// is where a text's reading ends, and is reported as such.

import { posix } from "node:path";
import ts from "typescript";

import { captureEndings, globEndings, pathspecEndings, regexEndings } from "./name-patterns.mjs";
import { lineOf, memberName, parseScript, quotedText, startOf } from "./scripts.mjs";

/** The functions that read a file, as `node:fs` and `node:fs/promises` name them. */
const READS = new Set(["readFileSync", "readFile"]);
const FS_MODULES = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);
const URL_MODULES = new Set(["url", "node:url"]);
const CHILD_PROCESS_MODULES = new Set(["child_process", "node:child_process"]);

/** The packages that parse a format this tree reads, and the functions of theirs that parse a text. */
const PARSER_MODULES = new Set(["smol-toml", "yaml"]);
const PARSER_FUNCTIONS = new Set(["parse", "parseAllDocuments", "parseDocument"]);

/** `node:path`, by each name it is imported by. */
const PATH_MODULES = new Set(["path", "node:path", "path/posix", "node:path/posix", "path/win32", "node:path/win32"]);

/** `node:path` functions whose last argument names the file of the path they return. */
const LAST_NAMES = new Set(["resolve", "join", "normalize", "relative", "toNamespacedPath"]);

/** Calls whose one argument is the name a condition tests, and string methods that keep its ending. */
const NAME_PARTS = new Set(["extname", "basename"]);
const CASE_CHANGES = new Set(["toLowerCase", "toUpperCase", "toLocaleLowerCase", "toLocaleUpperCase"]);
/** String methods that, given where to start and no more, return their receiver's tail, which ends as it does. */
const TAILS = new Set(["slice", "substring", "substr"]);

/** String methods that return their receiver's text, changed. */
const CARRIES = new Set([
  "trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "toLocaleLowerCase", "toLocaleUpperCase",
  "normalize", "toString", "valueOf", "concat", "padStart", "padEnd", "toWellFormed",
]);

/** String methods that keep the ending of the name they are called on, and those that trim it. */
const ENDING_KEPT = new Set([...CASE_CHANGES, "normalize", "toString", "valueOf", "padStart", "toWellFormed", "trimStart"]);
const ENDING_TRIMMED = new Set(["trim", "trimEnd"]);

/** String methods that keep the entries of a listing they are called on. */
const LISTING_KEPT = new Set(["trim", "trimStart", "trimEnd", "toString", "valueOf", "normalize", "toWellFormed"]);

/** String methods that search or cut their receiver's text. */
export const SURGERY = new Set([
  "match", "matchAll", "split", "search", "replace", "replaceAll", "indexOf", "lastIndexOf", "includes",
  "startsWith", "endsWith", "slice", "substring", "substr", "at", "charAt", "charCodeAt", "codePointAt",
]);

/** A pattern's methods, which match the text they are given. */
const PATTERN_METHODS = new Set(["test", "exec"]);

/** Assertions that match the text they are given first (`node:assert`'s). */
const ASSERTIONS = new Set(["match", "doesNotMatch"]);

/** Array methods that call their callback with each element first, its index, then the array. */
const EACH = new Set(["map", "flatMap", "filter", "forEach", "find", "findLast", "findIndex", "findLastIndex", "some", "every"]);

/** Array methods that call their callback with an accumulator, each element, its index, then the array. */
const FOLDS = new Set(["reduce", "reduceRight"]);

/** Array methods that call their callback with two elements. */
const SORTS = new Set(["sort", "toSorted"]);

/** Array methods that return their receiver's elements, or some of them, or more. */
const KEEPS = new Set(["filter", "sort", "reverse", "slice", "toSorted", "toReversed", "concat"]);

/** Array methods that return one of their receiver's elements. */
const PICKS = new Set(["find", "findLast", "at", "pop", "shift"]);

/** Methods that add to an array, a set or a map, and those that may empty an array. */
const ADDS = new Set(["push", "unshift", "add", "set", "splice", "fill"]);
const SHRINKS = new Set(["pop", "shift", "splice"]);

/** git's options before its subcommand: those that take the next word, and those that take none. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);
const GIT_FLAG_OPTIONS = new Set(["--no-pager", "--no-optional-locks", "--no-replace-objects", "--icase-pathspecs", "--glob-pathspecs", "--bare", "-P"]);

/**
 * `git ls-files` options that take no value and list files the pathspecs
 * match, each on an entry that ends with the file's path.
 */
const LS_FILES_FLAGS = new Set([
  "-z", "-c", "--cached", "-d", "--deleted", "-o", "--others", "-i", "--ignored", "-s", "--stage", "-u", "--unmerged",
  "-k", "--killed", "-m", "--modified", "--directory", "--no-empty-directory", "--eol", "--error-unmatch", "--full-name",
  "--recurse-submodules", "--exclude-standard", "-t", "-v", "-f", "--deduplicate", "--sparse", "--resolve-undo",
]);

/** The longest access path followed; a longer one is unknown. */
const MAX_STEPS = 8;

/**
 * The longest path into a parameter a value is said to come from; a longer
 * one is unknown. A function that walks a value by calling itself on its
 * parts (a schema's properties, a tree's children) makes a longer path at
 * each call, so paths are bounded as access-path analyses bound them
 * (FlowDroid's k-limiting).
 */
const PARAM_STEPS = 4;

/** How many times a value that refers to itself is computed again before the rail says it does not settle. */
const MAX_ROUNDS = 64;

const SEP = "\u0001";

/** Whether a step is a place in a list, `[0]`, `[1]`, …, and which. */
const isPlace = (step) => step !== undefined && /^\[\d+\]$/.test(step);
const placeOf = (step) => Number(step.slice(1, -1));
/** Whether a step is an element of a list: any (`[]`), or one at a place. */
const isElement = (step) => step === "[]" || isPlace(step);

/** The expression a parenthesis, a type assertion or `await` wraps. */
function unwrap(node) {
  while (
    ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node) || ts.isAwaitExpression(node)
  ) node = node.expression;
  return node;
}

/** A call's member, `receiver.name(…)` or `receiver["name"](…)`, or null. */
function memberOf(callee) {
  const name = memberName(callee);
  return name === null ? null : { receiver: callee.expression, name };
}

function hasBody(node) {
  return (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)) && node.body !== undefined;
}

/** A function the rail follows into: a declaration, an expression or an arrow, with a body. */
function isFunction(node) {
  return (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) && node.body !== undefined;
}

/**
 * What `read` says of a node, asked of it once: a node of a parsed file does
 * not change, and following a value asks the same of a function each time it
 * comes through one.
 */
function once(read) {
  const said = new WeakMap();
  return (node) => {
    let value = said.get(node);
    if (value === undefined) said.set(node, (value = read(node)));
    return value;
  };
}

/** The expressions a function returns. */
const returnsOf = once((fn) => {
  if (!ts.isBlock(fn.body)) return [fn.body];
  const out = [];
  const visit = (node) => {
    if (ts.isReturnStatement(node)) {
      if (node.expression) out.push(node.expression);
    } else if (!hasBody(node) && !ts.isClassLike(node)) {
      ts.forEachChild(node, visit);
    }
  };
  ts.forEachChild(fn.body, visit);
  return out;
});

/** The `yield` expressions of a generator. */
const yieldsOf = once((fn) => {
  const out = [];
  const visit = (node) => {
    if (ts.isYieldExpression(node)) out.push(node);
    if (!hasBody(node) && !ts.isClassLike(node)) ts.forEachChild(node, visit);
  };
  ts.forEachChild(fn.body, visit);
  return out;
});

/** Whether a statement always leaves the list of statements it is in. */
function exits(statement) {
  if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement) || ts.isContinueStatement(statement) || ts.isBreakStatement(statement)) {
    return true;
  }
  if (ts.isBlock(statement)) return statement.statements.length > 0 && exits(statement.statements[statement.statements.length - 1]);
  if (ts.isIfStatement(statement)) return statement.elseStatement !== undefined && exits(statement.thenStatement) && exits(statement.elseStatement);
  if (ts.isExpressionStatement(statement)) {
    const call = unwrap(statement.expression);
    const member = ts.isCallExpression(call) ? memberOf(unwrap(call.expression)) : null;
    const receiver = member ? unwrap(member.receiver) : null;
    return member?.name === "exit" && ts.isIdentifier(receiver) && receiver.text === "process";
  }
  return false;
}

function statementsOf(node) {
  return ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)
    ? node.statements
    : null;
}

function isExported(statement) {
  const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : [];
  return modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

function isDefaultExport(statement) {
  const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : [];
  return isExported(statement) && modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
}

/** A literal property name's text, or null for a computed one. */
function propertyName(name) {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(unwrap(name.expression))) return unwrap(name.expression).text;
  return null;
}

/** Whether an identifier is a use of a name, not a declaration of one, a property's key, or a type. */
function isReference(id) {
  const parent = id.parent;
  if (!parent || ts.isTypeNode(parent) || ts.isQualifiedName(parent)) return false;
  if (parent.name === id && !ts.isShorthandPropertyAssignment(parent)) return false;
  if ((ts.isBindingElement(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && parent.propertyName === id) return false;
  if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent) || ts.isMetaProperty(parent)) return false;
  return true;
}

// ── Endings ──────────────────────────────────────────────────────────────
//
// What is known of a name is the endings it may have. A file's format is told
// by its ending, which a file system may compare without case, so endings are
// compared as lower case.

const lower = (s) => s.toLowerCase();

/** The endings a name has when it has one ending of `a` and one of `b`. */
export function conjoin(a, b) {
  const out = new Set();
  for (const x of a) {
    for (const y of b) {
      if (lower(x).endsWith(lower(y))) out.add(x);
      else if (lower(y).endsWith(lower(x))) out.add(y);
    }
  }
  return [...out];
}

function joinGuards(into, facts) {
  for (const [key, guard] of facts) into.set(key, into.has(key) ? conjoin(into.get(key), guard) : guard);
  return into;
}

/** What a name ends with once `node:path`'s `resolve` has made it absolute: its trailing slashes go. */
function resolvedEnding(name) {
  const trimmed = name.replace(/\/+$/, "");
  return trimmed === "" || trimmed === "." || trimmed === ".." || trimmed.endsWith("/.") || trimmed.endsWith("/..") ? null : [trimmed];
}

/** What a name ends with once its trailing white space is trimmed. */
function trimmedEnding(name) {
  const trimmed = name.trimEnd();
  return trimmed === "" ? null : [trimmed];
}

/** What a URL's pathname ends with, given what its text ends with: its query and fragment go. */
function urlEnding(name) {
  const cut = name.search(/[?#]/);
  return cut === -1 ? [name] : cut === 0 ? null : [name.slice(0, cut)];
}

/** The functions that say what a name ends with, given one it is made from. */
const RENAMES = { pathspec: pathspecEndings, glob: globEndings, resolved: resolvedEnding, trimmed: trimmedEnding, url: urlEnding };

const EMPTY_GUARDS = new Map();

/**
 * What a set of scripts does with the files it reads.
 *
 * @param {Map<string, string>} files  repository-relative path → text; a path's
 *   extension says how it is parsed, and an import is followed into a file of the set
 * @returns {{
 *   matches: {sinkFile: string, sinkLine: number, sinkColumn: number, sinkText: string, op: string,
 *     readFile: string, readLine: number, names: string[], open: boolean}[],
 *   parses: {sinkFile: string, sinkLine: number, sinkColumn: number, sinkText: string, op: string,
 *     readFile: string, readLine: number, names: string[], open: boolean}[],
 *   reads: {file: string, line: number, names: string[], params: number, open: boolean}[],
 *   sources: Map<string, ts.SourceFile>,
 * }} each match of a read's text and each parse of it, with the endings its file's name may have
 *   and whether it may be a name the program does not say; and each read, with what its file's
 *   name is known to be
 */
export function readFlow(files) {
  const modules = new Map();
  const moduleOfSource = new Map();
  const sources = new Map();
  for (const [path, text] of files) {
    const source = parseScript(path, text);
    const module = { path, text, source };
    modules.set(path, module);
    moduleOfSource.set(source, module);
    sources.set(path, source);
  }
  const moduleOf = (node) => moduleOfSource.get(node.getSourceFile());

  const ids = new Map();
  const uid = (node) => {
    let id = ids.get(node);
    if (id === undefined) ids.set(node, (id = ids.size + 1));
    return id;
  };

  // ── Scopes ─────────────────────────────────────────────────────────────

  const isScope = (node) =>
    hasBody(node) || ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node) || ts.isCaseBlock(node) ||
    ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isCatchClause(node);

  const tables = new Map();
  /** Each name a scope declares, to what declares it. */
  const tableOf = (scope) => {
    let table = tables.get(scope);
    if (table) return table;
    table = new Map();
    const set = (name, declaration) => {
      if (!table.has(name)) table.set(name, declaration);
    };
    const bind = (owner) => {
      const name = owner.name;
      if (!name) return;
      if (ts.isIdentifier(name)) set(name.text, owner);
      else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
        for (const element of name.elements) if (!ts.isOmittedExpression(element)) bind(element);
      }
    };
    const statements = (list) => {
      for (const statement of list) {
        if (ts.isVariableStatement(statement)) statement.declarationList.declarations.forEach(bind);
        else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name) {
          set(statement.name.text, statement);
        } else if (ts.isImportDeclaration(statement) && statement.importClause) {
          const clause = statement.importClause;
          if (clause.name) set(clause.name.text, clause);
          const bindings = clause.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) set(bindings.name.text, bindings);
          if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) set(element.name.text, element);
        }
      }
    };
    if (hasBody(scope)) {
      scope.parameters.forEach(bind);
      if (ts.isFunctionExpression(scope) && scope.name) set(scope.name.text, scope);
    } else if (ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope)) {
      statements(scope.statements);
    } else if (ts.isCaseBlock(scope)) {
      for (const clause of scope.clauses) statements(clause.statements);
    } else if (ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) {
      if (scope.initializer && ts.isVariableDeclarationList(scope.initializer)) scope.initializer.declarations.forEach(bind);
    } else if (ts.isCatchClause(scope) && scope.variableDeclaration) {
      bind(scope.variableDeclaration);
    }
    tables.set(scope, table);
    return table;
  };

  const declarations = new Map();
  /** What declares the name an identifier uses, by JavaScript's lexical scope, or null for a global. */
  const declarationOf = (id) => {
    let found = declarations.get(id);
    if (found !== undefined) return found;
    found = null;
    for (let scope = id.parent; scope && !found; scope = scope.parent) {
      if (isScope(scope)) found = tableOf(scope).get(id.text) ?? null;
    }
    declarations.set(id, found);
    return found;
  };

  const isGlobal = (node, name) => {
    const target = node ? unwrap(node) : null;
    return target !== null && ts.isIdentifier(target) && target.text === name && declarationOf(target) === null;
  };

  // ── Imports ────────────────────────────────────────────────────────────

  // As Node resolves a relative specifier: the file it names.
  const resolveImport = (from, specifier) => {
    if (!specifier.startsWith(".")) return null;
    const target = posix.normalize(posix.join(posix.dirname(from), specifier));
    return modules.has(target) ? target : null;
  };
  const importOf = (declaration) => {
    if (ts.isImportSpecifier(declaration)) return declaration.parent.parent.parent;
    if (ts.isImportClause(declaration)) return declaration.parent;
    if (ts.isNamespaceImport(declaration)) return declaration.parent.parent;
    return null;
  };
  const specifierOf = (declaration) => importOf(declaration)?.moduleSpecifier.text ?? null;

  /** The tracked module a call of `import(…)` loads, or null. */
  const dynamicImport = (expression) => {
    const node = unwrap(expression);
    if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword) return null;
    const specifier = node.arguments[0] ? unwrap(node.arguments[0]) : null;
    return specifier && ts.isStringLiteralLike(specifier) ? resolveImport(moduleOf(node).path, specifier.text) : null;
  };

  /** The declaration a tracked file exports under `name`, or null. */
  const exported = (path, name, seen = new Set()) => {
    const key = `${path}#${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const { source } = modules.get(path);
    for (const statement of source.statements) {
      if (name === "default") {
        if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && isDefaultExport(statement)) return statement;
        if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
          const value = unwrap(statement.expression);
          return ts.isIdentifier(value) ? definitionOf(tableOf(source).get(value.text) ?? null, seen) : value;
        }
      } else if (isExported(statement) && !isDefaultExport(statement)) {
        if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === name) return statement;
        if (ts.isVariableStatement(statement)) {
          for (const d of statement.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === name) return d;
        }
      }
      if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
        const clause = statement.exportClause;
        const target = statement.moduleSpecifier ? resolveImport(path, statement.moduleSpecifier.text) : null;
        if (clause && ts.isNamedExports(clause)) {
          for (const element of clause.elements) {
            if (element.name.text !== name) continue;
            const local = (element.propertyName ?? element.name).text;
            if (statement.moduleSpecifier) return target ? exported(target, local, seen) : null;
            return definitionOf(tableOf(source).get(local) ?? null, seen);
          }
        } else if (!clause && target && name !== "default") {
          const found = exported(target, name, seen);
          if (found) return found;
        }
      }
    }
    return null;
  };

  /**
   * What a declaration stands for: for a name imported from a tracked file,
   * statically or by destructuring a dynamic import, what that file exports.
   */
  const definitionOf = (declaration, seen = new Set()) => {
    if (!declaration) return declaration;
    if ((ts.isImportSpecifier(declaration) && !declaration.isTypeOnly) || (ts.isImportClause(declaration) && declaration.name && !declaration.isTypeOnly)) {
      const target = resolveImport(moduleOf(declaration).path, specifierOf(declaration));
      if (!target) return declaration;
      const name = ts.isImportClause(declaration) ? "default" : (declaration.propertyName ?? declaration.name).text;
      return exported(target, name, seen) ?? declaration;
    }
    if (ts.isBindingElement(declaration) && !declaration.dotDotDotToken && !declaration.initializer && ts.isObjectBindingPattern(declaration.parent)) {
      const owner = declaration.parent.parent;
      const target = ts.isVariableDeclaration(owner) && owner.initializer ? dynamicImport(owner.initializer) : null;
      const name = propertyName(declaration.propertyName ?? declaration.name);
      if (target && name !== null) return exported(target, name, seen) ?? declaration;
    }
    return declaration;
  };

  // ── Calls of the platform the rail models ─────────────────────────────

  /** The literal specifier a call of `import(…)` or `require(…)` loads, or null. */
  const loadedSpecifier = (expression) => {
    const node = unwrap(expression);
    if (!ts.isCallExpression(node)) return null;
    if (node.expression.kind !== ts.SyntaxKind.ImportKeyword && !isGlobal(node.expression, "require")) return null;
    const specifier = node.arguments[0] ? unwrap(node.arguments[0]) : null;
    return specifier && ts.isStringLiteralLike(specifier) ? specifier.text : null;
  };
  /** A module's parts that are modules of their own, read as the module. */
  const SUBMODULES = new Set(["posix", "win32", "promises"]);
  /**
   * What an expression is of a module: the specifier the module is loaded
   * by, and the names it reaches below it (`fs.promises.readFile` is node:fs
   * and ["promises", "readFile"]). An import, a load, a property of either,
   * and a binding that holds or destructures one: a `const`, or a `let`
   * nothing writes again. Null for anything else.
   */
  const denoted = (expression, seen = new Set()) => {
    const node = unwrap(expression);
    if (ts.isCallExpression(node)) {
      const specifier = loadedSpecifier(node);
      return specifier === null ? null : { specifier, path: [] };
    }
    const member = memberOf(node);
    if (member !== null) {
      const base = denoted(member.receiver, seen);
      return base && { specifier: base.specifier, path: [...base.path, member.name] };
    }
    if (!ts.isIdentifier(node)) return null;
    const declaration = declarationOf(node);
    if (declaration === null || seen.has(declaration)) return null;
    seen.add(declaration);
    if (ts.isImportSpecifier(declaration)) return { specifier: specifierOf(declaration), path: [(declaration.propertyName ?? declaration.name).text] };
    if (ts.isImportClause(declaration) || ts.isNamespaceImport(declaration)) return { specifier: specifierOf(declaration), path: [] };
    return heldBy(declaration, seen);
  };
  /** What a binding holds of a module, as `denoted` says it. */
  const heldBy = (declaration, seen) => {
    const names = [];
    let owner = declaration;
    while (ts.isBindingElement(owner)) {
      if (owner.dotDotDotToken || !ts.isObjectBindingPattern(owner.parent)) return null;
      const name = propertyName(owner.propertyName ?? owner.name);
      if (name === null) return null;
      names.unshift(name);
      owner = owner.parent.parent;
    }
    if (!ts.isVariableDeclaration(owner) || !owner.initializer) return null;
    if (names.length === 0 && !ts.isIdentifier(owner.name)) return null;
    const flags = ts.getCombinedNodeFlags(owner);
    const kept = (flags & ts.NodeFlags.Const) !== 0 ||
      ((flags & ts.NodeFlags.Let) !== 0 && !assigned.has(declaration) && !changed.has(declaration));
    if (!kept) return null;
    const source = denoted(owner.initializer, seen);
    return source && { specifier: source.specifier, path: [...source.path, ...names] };
  };
  /** The name of the function a callee is of a module of `names`, or null. A submodule is read as its module. */
  const importedFunction = (callee, names) => {
    const found = denoted(callee);
    if (found === null || !names.has(found.specifier)) return null;
    const at = found.path.findIndex((name) => !SUBMODULES.has(name));
    return at !== -1 && at === found.path.length - 1 ? found.path[at] : null;
  };
  const pathFunction = (callee) => importedFunction(callee, PATH_MODULES);
  const fsFunction = (callee) => importedFunction(callee, FS_MODULES);
  const urlFunction = (callee) => importedFunction(callee, URL_MODULES);
  const childProcessFunction = (callee) => importedFunction(callee, CHILD_PROCESS_MODULES);

  /** Whether a call reads a file: `node:fs`'s function, a global of its name, or a member of its name. */
  const isRead = (call) => {
    const callee = unwrap(call.expression);
    if (ts.isIdentifier(callee)) return declarationOf(callee) === null ? READS.has(callee.text) : READS.has(fsFunction(callee));
    const member = memberOf(callee);
    return member !== null && READS.has(member.name);
  };

  /** Whether a call parses its first argument: a parser package's function, or the global `JSON`'s `parse`. */
  const isParse = (call) => {
    const callee = unwrap(call.expression);
    const name = importedFunction(callee, PARSER_MODULES);
    if (name !== null) return PARSER_FUNCTIONS.has(name);
    const member = memberOf(callee);
    if (member === null || member.name !== "parse") return false;
    const receiver = unwrap(member.receiver);
    return ts.isIdentifier(receiver) && receiver.text === "JSON" && declarationOf(receiver) === null;
  };

  // ── What the program writes, found once ────────────────────────────────

  const assigned = new Map(); // a declaration → each value assigned to it
  const changed = new Set(); // a declaration written with a value not followed
  const propWrites = new Map(); // a declaration → each property written to it: {steps, value} (a null value is not followed)
  const writtenChains = new Set(); // a property chain something writes to
  const added = new Map(); // a declaration → each call that adds to it
  const shrunk = new Set(); // a declaration a call may empty
  const refs = new Map(); // a declaration → each use of it
  const namespaced = new Set(); // a tracked module whose exports are reached other than by name
  const loads = []; // each `import(…)` and `require(…)`
  const namespaceImports = []; // each `import * as`
  const usesArguments = new Set(); // a function that reads `arguments`
  const calls = [];

  const VALUE_ASSIGNMENTS = new Set([
    ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.BarBarEqualsToken,
    ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ]);
  const push = (map, key, value) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };
  const resolved = (identifier) => definitionOf(declarationOf(identifier));
  const chainOf = (expression) => {
    const node = unwrap(expression);
    if (ts.isIdentifier(node)) {
      const declaration = declarationOf(node);
      return declaration ? `${uid(declaration)}` : null;
    }
    if (ts.isPropertyAccessExpression(node)) {
      const base = chainOf(node.expression);
      return base ? `${base}.${node.name.text}` : null;
    }
    return null;
  };
  /** The declaration a property chain is written on, and the steps from it: `x.a[k] = …`. */
  const writeTarget = (expression) => {
    const steps = [];
    let node = unwrap(expression);
    for (;;) {
      if (ts.isPropertyAccessExpression(node)) steps.unshift(`.${node.name.text}`);
      else if (ts.isElementAccessExpression(node)) {
        const index = unwrap(node.argumentExpression);
        steps.unshift(ts.isStringLiteralLike(index) ? `.${index.text}` : "[]");
      } else break;
      node = unwrap(node.expression);
    }
    if (!ts.isIdentifier(node) || steps.length === 0) return null;
    const declaration = resolved(node);
    return declaration ? { declaration, steps } : null;
  };
  /** What a call of one of ADDS puts in its receiver: each value, at the steps below the receiver it is at. */
  const addedEntries = (call) => {
    const name = memberOf(unwrap(call.expression)).name;
    const args = call.arguments;
    if (name === "set") return args.slice(0, 2).map((value, place) => ({ steps: ["[]", `[${place}]`], value }));
    const values = name === "splice" ? args.slice(2) : name === "fill" ? args.slice(0, 1) : args;
    return values.map((value) => (ts.isSpreadElement(value) ? { steps: [], value: value.expression } : { steps: ["[]"], value }));
  };
  const markWritten = (target, value) => {
    const node = unwrap(target);
    if (ts.isIdentifier(node)) {
      const declaration = resolved(node);
      if (declaration) changed.add(declaration);
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const chain = chainOf(node);
      if (chain) writtenChains.add(chain);
      const written = writeTarget(node);
      if (written) push(propWrites, written.declaration, { steps: written.steps, value });
    } else if (ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node)) {
      ts.forEachChild(node, (child) => markWritten(ts.isPropertyAssignment(child) ? child.initializer
        : ts.isShorthandPropertyAssignment(child) ? child.name
          : ts.isSpreadElement(child) || ts.isSpreadAssignment(child) ? child.expression : child, null));
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      markWritten(node.left, null);
    }
  };
  for (const module of modules.values()) {
    const visit = (node) => {
      if (ts.isBinaryExpression(node) && ts.isAssignmentOperator(node.operatorToken.kind)) {
        const left = unwrap(node.left);
        const kind = node.operatorToken.kind;
        if (ts.isIdentifier(left) && VALUE_ASSIGNMENTS.has(kind)) {
          const declaration = resolved(left);
          if (declaration) push(assigned, declaration, node.right);
        } else {
          markWritten(left, VALUE_ASSIGNMENTS.has(kind) ? node.right : null);
        }
      } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
        markWritten(node.operand, null);
      } else if (ts.isDeleteExpression(node)) {
        markWritten(node.expression, null);
      } else if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) {
        markWritten(node.initializer, null);
      }
      if (ts.isCallExpression(node)) {
        calls.push(node);
        const callee = unwrap(node.expression);
        const member = memberOf(callee);
        const receiver = member ? unwrap(member.receiver) : null;
        if (member && ts.isIdentifier(receiver)) {
          const declaration = resolved(receiver);
          if (declaration && ADDS.has(member.name)) push(added, declaration, node);
          if (declaration && SHRINKS.has(member.name)) shrunk.add(declaration);
        } else if (member && ADDS.has(member.name)) {
          // `x.list.push(v)` adds to what `x.list` holds, as a write to it would.
          const written = writeTarget(member.receiver);
          if (written) {
            for (const entry of addedEntries(node)) push(propWrites, written.declaration, { steps: [...written.steps, ...entry.steps], value: entry.value });
          }
        }
        if (member?.name === "assign" && isGlobal(member.receiver, "Object") && node.arguments.length > 0) {
          const target = unwrap(node.arguments[0]);
          const declaration = ts.isIdentifier(target) ? resolved(target) : null;
          if (declaration) for (const source of node.arguments.slice(1)) push(propWrites, declaration, { steps: [], from: source });
        }
        if (callee.kind === ts.SyntaxKind.ImportKeyword || (isGlobal(callee, "require") && node.arguments.length > 0)) loads.push(node);
      }
      if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamespaceImport(node.importClause.namedBindings)) {
        namespaceImports.push(node.importClause.namedBindings);
      }
      if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamespaceExport(node.exportClause) && node.moduleSpecifier) {
        const target = resolveImport(module.path, node.moduleSpecifier.text);
        if (target) namespaced.add(target);
      }
      if (ts.isIdentifier(node) && isReference(node)) {
        if (node.text === "arguments" && declarationOf(node) === null) {
          for (let scope = node.parent; scope; scope = scope.parent) {
            if (isFunction(scope) && !ts.isArrowFunction(scope)) {
              usesArguments.add(scope);
              break;
            }
          }
        }
        const declaration = resolved(node);
        if (declaration) push(refs, declaration, node);
      }
      ts.forEachChild(node, visit);
    };
    visit(module.source);
  }

  const isLoopVariable = (declaration) => {
    const list = declaration.parent;
    return ts.isVariableDeclarationList(list) && (ts.isForOfStatement(list.parent) || ts.isForInStatement(list.parent)) && list.parent.initializer === list;
  };
  /** Whether a variable holds its initializer and nothing else. */
  const isStable = (declaration) =>
    declaration !== null && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && declaration.initializer !== undefined &&
    !assigned.has(declaration) && !changed.has(declaration) && !isLoopVariable(declaration);

  /** The text a string literal, or a variable that holds one, is, or null. */
  const literalOf = (expression, seen = new Set()) => {
    const node = unwrap(expression);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (!ts.isIdentifier(node)) return null;
    const declaration = resolved(node);
    if (!isStable(declaration) || seen.has(declaration)) return null;
    seen.add(declaration);
    return literalOf(declaration.initializer, seen);
  };

  /** A list literal an expression is, through variables that hold it and nothing else, or null. */
  const listOf = (expression, seen = new Set()) => {
    const node = unwrap(expression);
    if (ts.isArrayLiteralExpression(node)) return node;
    if (!ts.isIdentifier(node)) return null;
    const declaration = resolved(node);
    if (!isStable(declaration) || seen.has(declaration) || added.has(declaration) || shrunk.has(declaration) || propWrites.has(declaration)) return null;
    seen.add(declaration);
    return listOf(declaration.initializer, seen);
  };

  /**
   * The strings a list holds, when each is a literal: a list literal, or a
   * `Set` made of one, through variables that hold it and nothing added to it.
   */
  const literalsOf = (expression, seen = new Set()) => {
    const node = unwrap(expression);
    if (ts.isIdentifier(node)) {
      const declaration = resolved(node);
      if (!isStable(declaration) || seen.has(declaration) || added.has(declaration) || propWrites.has(declaration)) return null;
      seen.add(declaration);
      return literalsOf(declaration.initializer, seen);
    }
    if (ts.isNewExpression(node) && isGlobal(node.expression, "Set") && node.arguments?.length === 1) return literalsOf(node.arguments[0], seen);
    if (!ts.isArrayLiteralExpression(node)) return null;
    const out = [];
    for (const element of node.elements) {
      const inner = ts.isSpreadElement(element) ? literalsOf(element.expression, seen) : [literalOf(element)];
      if (inner === null || inner.includes(null)) return null;
      out.push(...inner);
    }
    return out.length > 0 ? out : null;
  };

  /** Whether a list surely holds an element. */
  const nonEmpty = (expression) => {
    const list = listOf(expression);
    return list !== null && list.elements.some((e) => (ts.isSpreadElement(e) ? nonEmpty(e.expression) : !ts.isOmittedExpression(e)));
  };

  // ── What a condition says of a name ────────────────────────────────────

  /** The key of a reference a condition can narrow: a variable, or a property of one, that nothing writes to. */
  const refKey = (expression) => {
    const node = unwrap(expression);
    const key = chainOf(node);
    if (key === null) return null;
    for (let part = node; ; part = unwrap(part.expression)) {
      if (ts.isIdentifier(part)) {
        const declaration = resolved(part);
        return assigned.has(declaration) || changed.has(declaration) ? null : key;
      }
      if (writtenChains.has(chainOf(part))) return null;
    }
  };

  /**
   * The name a call keeps the ending of, or null: the argument of
   * `extname(…)`, `basename(…)` or `String(…)`, a name whose case is changed,
   * and a name whose tail is taken (`slice(k)`, given where to start and no
   * more). What the call's value ends with, the name ends with.
   */
  const endingKeptFrom = (node) => {
    if (!ts.isCallExpression(node)) return null;
    if (node.arguments.length === 1 && (NAME_PARTS.has(pathFunction(node.expression)) || isGlobal(node.expression, "String"))) {
      return unwrap(node.arguments[0]);
    }
    const member = memberOf(unwrap(node.expression));
    if (!member) return null;
    if (node.arguments.length === 0 && (CASE_CHANGES.has(member.name) || member.name === "toString")) return unwrap(member.receiver);
    if (node.arguments.length === 1 && TAILS.has(member.name)) return unwrap(member.receiver);
    return null;
  };

  /**
   * The name a condition tests in an expression: the name a call keeps the
   * ending of (`endingKeptFrom`), or the one a variable holding such a call
   * keeps it of; else the expression itself.
   */
  const nameIn = (expression, seen = new Set()) => {
    let node = unwrap(expression);
    for (;;) {
      const kept = endingKeptFrom(node);
      if (kept) {
        node = kept;
        continue;
      }
      if (!ts.isIdentifier(node)) return node;
      const declaration = declarationOf(node);
      if (!isStable(declaration) || seen.has(declaration)) return node;
      const value = unwrap(declaration.initializer);
      if (!endingKeptFrom(value)) return node;
      seen.add(declaration);
      node = value;
    }
  };

  /** The source and flags of the regular expression an expression is, or null. */
  const regexOf = (expression, seen = new Set()) => {
    const node = unwrap(expression);
    if (ts.isRegularExpressionLiteral(node)) {
      const end = node.text.lastIndexOf("/");
      return { source: node.text.slice(1, end), flags: node.text.slice(end + 1) };
    }
    if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && isGlobal(node.expression, "RegExp") && node.arguments?.length) {
      const flags = node.arguments[1] ? literalOf(node.arguments[1]) : "";
      if (flags === null) return null;
      const source = literalOf(node.arguments[0]);
      if (source !== null) return { source, flags };
      const inner = regexOf(node.arguments[0], seen);
      return inner ? { source: inner.source, flags: node.arguments[1] ? flags : inner.flags } : null;
    }
    if (ts.isIdentifier(node)) {
      const declaration = resolved(node);
      if (!isStable(declaration) || seen.has(declaration) || propWrites.has(declaration)) return null;
      seen.add(declaration);
      return regexOf(declaration.initializer, seen);
    }
    return null;
  };
  const regexEndingsOf = (expression) => {
    const regex = regexOf(expression);
    return regex ? regexEndings(regex.source, regex.flags) : null;
  };

  const EQUALS = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken]);
  const DIFFERS = new Set([ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);

  const factsMemo = [new Map(), new Map()];
  /** Each reference a condition narrows when it `holds` (or fails), to the endings its name has. */
  const factsOf = (condition, holds) => {
    const node = unwrap(condition);
    const memo = factsMemo[holds ? 1 : 0];
    if (memo.has(node)) return memo.get(node);
    memo.set(node, EMPTY_GUARDS);
    const out = new Map();
    const narrow = (reference, endings) => {
      const key = endings ? refKey(nameIn(reference)) : null;
      if (key) out.set(key, endings);
    };
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      joinGuards(out, factsOf(node.operand, !holds));
    } else if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      const both = holds ? op === ts.SyntaxKind.AmpersandAmpersandToken : op === ts.SyntaxKind.BarBarToken;
      const either = holds ? op === ts.SyntaxKind.BarBarToken : op === ts.SyntaxKind.AmpersandAmpersandToken;
      if (both) {
        joinGuards(joinGuards(out, factsOf(node.left, holds)), factsOf(node.right, holds));
      } else if (either) {
        const right = factsOf(node.right, holds);
        for (const [key, guard] of factsOf(node.left, holds)) {
          if (right.has(key)) out.set(key, [...new Set([...guard, ...right.get(key)])]);
        }
      } else if (holds ? EQUALS.has(op) : DIFFERS.has(op)) {
        for (const [reference, literal] of [[node.left, node.right], [node.right, node.left]]) {
          const value = unwrap(literal);
          if (ts.isStringLiteralLike(value)) narrow(reference, [value.text]);
        }
      }
    } else if (holds && ts.isCallExpression(node) && node.arguments.length > 0) {
      const member = memberOf(unwrap(node.expression));
      const argument = unwrap(node.arguments[0]);
      if (member?.name === "endsWith" && node.arguments.length === 1 && ts.isStringLiteralLike(argument)) {
        narrow(member.receiver, [argument.text]);
      } else if (member?.name === "includes" || member?.name === "has") {
        const list = literalsOf(member.receiver);
        if (list) narrow(argument, list);
      } else if (member && PATTERN_METHODS.has(member.name)) {
        narrow(argument, regexEndingsOf(member.receiver));
      } else if (member?.name === "match" && node.arguments.length === 1) {
        const source = ts.isStringLiteralLike(argument) ? argument.text : null;
        narrow(member.receiver, source !== null ? regexEndings(source) : regexEndingsOf(argument));
      }
    }
    memo.set(node, out);
    return out;
  };

  /** What a `case` says of the value its `switch` tests: one of its labels, or one it falls through from. */
  const caseFacts = (clause) => {
    const block = clause.parent;
    const key = refKey(nameIn(block.parent.expression));
    if (key === null) return EMPTY_GUARDS;
    const labels = [];
    for (let i = block.clauses.indexOf(clause); i >= 0; i--) {
      const current = block.clauses[i];
      const label = ts.isCaseClause(current) ? unwrap(current.expression) : null;
      if (!label || !ts.isStringLiteralLike(label)) return EMPTY_GUARDS;
      labels.push(label.text);
      const above = block.clauses[i - 1];
      if (!above || (above.statements.length > 0 && exits(above.statements[above.statements.length - 1]))) break;
    }
    return new Map([[key, labels]]);
  };

  const guardsMemo = new Map();
  /** Each reference narrowed where `node` is, by the conditions that hold to reach it. */
  const guardsAt = (node) => {
    if (guardsMemo.has(node)) return guardsMemo.get(node);
    const out = new Map();
    for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
      if (ts.isIfStatement(parent)) {
        if (child === parent.thenStatement) joinGuards(out, factsOf(parent.expression, true));
        else if (child === parent.elseStatement) joinGuards(out, factsOf(parent.expression, false));
      } else if (ts.isConditionalExpression(parent)) {
        if (child === parent.whenTrue) joinGuards(out, factsOf(parent.condition, true));
        else if (child === parent.whenFalse) joinGuards(out, factsOf(parent.condition, false));
      } else if (ts.isBinaryExpression(parent) && child === parent.right) {
        if (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) joinGuards(out, factsOf(parent.left, true));
        else if (parent.operatorToken.kind === ts.SyntaxKind.BarBarToken) joinGuards(out, factsOf(parent.left, false));
      }
      if (ts.isCaseClause(parent) && child !== parent.expression) joinGuards(out, caseFacts(parent));
      for (const statement of statementsOf(parent) ?? []) {
        if (statement === child) break;
        if (!ts.isIfStatement(statement)) continue;
        const thenExits = exits(statement.thenStatement);
        const elseExits = statement.elseStatement !== undefined && exits(statement.elseStatement);
        if (thenExits && !elseExits) joinGuards(out, factsOf(statement.expression, false));
        else if (elseExits && !thenExits) joinGuards(out, factsOf(statement.expression, true));
      }
    }
    guardsMemo.set(node, out);
    return out;
  };
  const carriedAt = (node, carried) => (carried.size === 0 ? guardsAt(node) : joinGuards(new Map(guardsAt(node)), carried));

  const guardKeys = new WeakMap();
  const guardsKey = (carried) => {
    if (carried.size === 0) return "";
    let key = guardKeys.get(carried);
    if (key === undefined) {
      key = [...carried].map(([k, endings]) => `${k}=${[...endings].sort().join(",")}`).sort().join(";");
      guardKeys.set(carried, key);
    }
    return key;
  };

  /** The guard key of a reference read at property steps, or null. */
  const chainKey = (reference, steps) => {
    let key = refKey(reference);
    if (key === null) return null;
    for (const step of steps) {
      if (!step.startsWith(".")) return null;
      key = `${key}${step}`;
      if (writtenChains.has(key)) return null;
    }
    return key;
  };

  // ── Modules reached as a whole ─────────────────────────────────────────
  //
  // A module loaded as a namespace (`import * as`, `const mod = await
  // import(…)`, `require(…)`) is reached through it: `mod.f` is a use of its
  // export `f`, which is followed, and the namespace handed anywhere else
  // reaches every export. A load by a computed name reaches each module whose
  // path ends as the name does, and every module when the name is open.

  /** Each declaration a module exports, under any name. */
  const exportsMemo = new Map();
  const exportsOf = (path, seen = new Set()) => {
    if (exportsMemo.has(path)) return exportsMemo.get(path);
    const out = new Set();
    if (seen.has(path)) return out;
    seen.add(path);
    const { source } = modules.get(path);
    const local = (name) => definitionOf(tableOf(source).get(name) ?? null);
    for (const statement of source.statements) {
      if (isExported(statement) && (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))) {
        out.add(statement);
      } else if (isExported(statement) && ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) out.add(declaration);
      } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
        const value = unwrap(statement.expression);
        const found = ts.isIdentifier(value) ? local(value.text) : value;
        if (found) out.add(found);
      } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
        const target = statement.moduleSpecifier ? resolveImport(path, statement.moduleSpecifier.text) : null;
        const clause = statement.exportClause;
        if (clause && ts.isNamedExports(clause)) {
          for (const element of clause.elements) {
            const name = (element.propertyName ?? element.name).text;
            const found = statement.moduleSpecifier ? (target ? exported(target, name) : null) : local(name);
            if (found) out.add(found);
          }
        } else if (target) {
          for (const declaration of exportsOf(target, seen)) out.add(declaration);
        }
      }
    }
    exportsMemo.set(path, out);
    return out;
  };

  /** The tracked modules a load (`import(…)`, `require(…)`) may load. */
  const candidatesMemo = new Map();
  const candidatesOf = (call) => {
    if (candidatesMemo.has(call)) return candidatesMemo.get(call);
    const first = call.arguments[0] ? unwrap(call.arguments[0]) : null;
    let out;
    if (first && ts.isStringLiteralLike(first)) {
      const target = resolveImport(moduleOf(call).path, first.text);
      out = target ? [target] : [];
    } else {
      const facts = first ? flow(first, [], PATH) : UNNAMED;
      if (facts.open || facts.params.length > 0) out = [...modules.keys()];
      else {
        const found = new Set();
        for (const name of facts.names) {
          const tail = name.replace(/^(?:.*\/)?\.{1,2}\//, "").toLowerCase();
          for (const path of modules.keys()) if (path.toLowerCase().endsWith(tail)) found.add(path);
        }
        out = [...found];
      }
    }
    candidatesMemo.set(call, out);
    return out;
  };
  const isLoad = (node) => ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (isGlobal(node.expression, "require") && node.arguments.length > 0));

  /**
   * The modules an expression is the namespace of, or null: a load, a name
   * `import * as` binds, or a variable that holds a load and nothing else.
   */
  const modulesOf = (expression) => {
    const node = unwrap(expression);
    if (isLoad(node)) return candidatesOf(node);
    if (!ts.isIdentifier(node)) return null;
    const declaration = declarationOf(node);
    if (declaration && ts.isNamespaceImport(declaration)) {
      const target = resolveImport(moduleOf(declaration).path, specifierOf(declaration));
      return target ? [target] : null;
    }
    if (isStable(declaration) && isLoad(unwrap(declaration.initializer))) return candidatesOf(unwrap(declaration.initializer));
    return null;
  };

  const namespacedExports = new Set();
  let settled = false;
  const settleNamespaces = () => {
    if (settled) return;
    settled = true;
    const reach = (uses, candidates) => {
      for (const use of uses) {
        let child = use;
        let parent = use.parent;
        while (parent && ts.isParenthesizedExpression(parent)) {
          child = parent;
          parent = parent.parent;
        }
        if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === child) {
          for (const path of candidates) {
            const declaration = exported(path, parent.name.text);
            if (declaration) push(refs, declaration, parent);
          }
        } else {
          for (const path of candidates) namespaced.add(path);
        }
      }
    };
    for (const binding of namespaceImports) {
      const target = resolveImport(moduleOf(binding).path, specifierOf(binding));
      if (target) reach(refs.get(binding) ?? [], [target]);
    }
    for (const call of loads) {
      const candidates = candidatesOf(call);
      if (candidates.length === 0) continue;
      let owner = call.parent;
      while (owner && (ts.isAwaitExpression(owner) || ts.isParenthesizedExpression(owner))) owner = owner.parent;
      if (owner && ts.isVariableDeclaration(owner) && ts.isIdentifier(owner.name) && !isLoopVariable(owner)) {
        if (assigned.has(owner) || changed.has(owner)) for (const path of candidates) namespaced.add(path);
        else reach(refs.get(owner) ?? [], candidates);
      } else if (owner && ts.isVariableDeclaration(owner) && ts.isObjectBindingPattern(owner.name)) {
        for (const element of owner.name.elements) {
          const name = element.dotDotDotToken ? null : propertyName(element.propertyName ?? element.name);
          if (name === null || !ts.isIdentifier(element.name)) {
            for (const path of candidates) namespaced.add(path);
            continue;
          }
          if (definitionOf(element) !== element) continue; // followed by name already
          for (const path of candidates) {
            const declaration = exported(path, name);
            if (declaration) for (const ref of refs.get(element) ?? []) push(refs, declaration, ref);
          }
        }
      } else if (owner && ts.isPropertyAccessExpression(owner)) {
        for (const path of candidates) {
          const declaration = exported(path, owner.name.text);
          if (declaration) push(refs, declaration, owner);
        }
      } else if (!(owner && ts.isExpressionStatement(owner))) {
        for (const path of candidates) namespaced.add(path);
      }
    }
    for (const path of namespaced) for (const declaration of exportsOf(path)) namespacedExports.add(declaration);
  };

  // ── Functions ──────────────────────────────────────────────────────────

  const NO_FUNCTIONS = Object.freeze({ fns: [], open: false });
  const UNKNOWN_FUNCTIONS = Object.freeze({ fns: [], open: true });
  const functionUnion = (parts) => ({ fns: [...new Set(parts.flatMap((p) => p.fns))], open: parts.some((p) => p.open) });

  /** The functions a callee may be, and whether it may be one the rail does not follow. */
  const functionsOf = (expression, seen = new Set()) => {
    const node = unwrap(expression);
    if (isFunction(node)) return { fns: [node], open: false };
    if (seen.has(node)) return NO_FUNCTIONS;
    seen.add(node);
    if (ts.isIdentifier(node)) {
      const declaration = resolved(node);
      return declaration ? declarationFunctions(declaration, seen) : UNKNOWN_FUNCTIONS;
    }
    if (ts.isConditionalExpression(node)) return functionUnion([functionsOf(node.whenTrue, seen), functionsOf(node.whenFalse, seen)]);
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        return functionUnion([functionsOf(node.left, seen), functionsOf(node.right, seen)]);
      }
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.CommaToken || op === ts.SyntaxKind.EqualsToken) {
        return functionsOf(node.right, seen);
      }
    }
    if (ts.isPropertyAccessExpression(node)) {
      const targets = modulesOf(node.expression);
      if (targets && targets.length > 0) {
        return functionUnion(targets.map((target) => {
          const declaration = exported(target, node.name.text);
          return declaration ? declarationFunctions(declaration, seen) : UNKNOWN_FUNCTIONS;
        }));
      }
    }
    return UNKNOWN_FUNCTIONS;
  };
  const declarationFunctions = (declaration, seen) => {
    if (isFunction(declaration)) return { fns: [declaration], open: false };
    if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && !isLoopVariable(declaration)) {
      const parts = [];
      if (declaration.initializer) parts.push(functionsOf(declaration.initializer, seen));
      for (const value of assigned.get(declaration) ?? []) parts.push(functionsOf(value, seen));
      if (changed.has(declaration)) parts.push(UNKNOWN_FUNCTIONS);
      return functionUnion(parts);
    }
    if (ts.isClassDeclaration(declaration)) return NO_FUNCTIONS;
    return UNKNOWN_FUNCTIONS;
  };

  // An invocation gives a function's parameters: `arg(i, steps, D)` is the
  // value parameter `i` has at `steps`, `rest(i, …)` that of each element of a
  // rest parameter from `i`, and `noneFrom(i)` whether it may give no argument
  // from `i` on.

  /** An invocation by a call's arguments, from `offset` on (`f.call(this, …)` starts at 1). */
  const fromArguments = (site, list, offset = 0) => {
    const args = list.slice(offset);
    const spreadAt = args.findIndex((a) => ts.isSpreadElement(a));
    const valueOf = (argument, steps, D) => (ts.isSpreadElement(argument) ? flow(argument.expression, ["[]", ...steps], D) : flow(argument, steps, D));
    return {
      site,
      arg: (index, steps, D) => {
        if (spreadAt === -1 || index < spreadAt) return index < args.length ? flow(args[index], steps, D) : D.empty;
        return D.union(D.empty, ...args.slice(spreadAt).map((a) => valueOf(a, steps, D)));
      },
      rest: (index, steps, D) => D.union(D.empty, ...args.slice(spreadAt === -1 ? index : Math.min(index, spreadAt)).map((a) => valueOf(a, steps, D))),
      noneFrom: (index) => {
        if (spreadAt === -1) return args.length <= index;
        if (spreadAt < index) return true;
        if (index < spreadAt) return false;
        const from = args.slice(index);
        return !from.some((a) => !ts.isSpreadElement(a)) && !from.some((a) => nonEmpty(a.expression));
      },
    };
  };
  /** An invocation whose arguments are given by functions of the steps and the domain. */
  const given = (site, values) => ({
    site,
    arg: (index, steps, D) => (values[index] ? values[index](steps, D) : D.empty),
    rest: (index, steps, D) => D.union(D.empty, ...values.slice(index).map((value) => value(steps, D))),
    noneFrom: (index) => index >= values.length,
  });

  const unknownValue = (_steps, D) => D.unknown;
  const indexValue = (steps, D) => (D === PATH && steps.length === 0 ? UNNAMED : D.empty);

  /** The invocation a platform function makes of the callback it is given as argument `index` of `call`, or null. */
  const builtinCallback = (call, index) => {
    const member = memberOf(unwrap(call.expression));
    const receiver = member?.receiver;
    const element = (steps, D) => flow(receiver, ["[]", ...steps], D);
    const whole = (steps, D) => flow(receiver, steps, D);
    if (member && EACH.has(member.name) && index === 0) return given(call, [element, indexValue, whole]);
    if (member && FOLDS.has(member.name) && index === 0) return given(call, [(steps, D) => flow(call, steps, D), element, indexValue, whole]);
    if (member && SORTS.has(member.name) && index === 0) return given(call, [element, element]);
    if (member?.name === "then" && index === 0) return given(call, [whole]);
    if ((member?.name === "then" && index === 1) || (member?.name === "catch" && index === 0)) return given(call, [unknownValue]);
    if (member?.name === "finally" && index === 0) return given(call, []);
    if (member?.name === "from" && isGlobal(receiver, "Array") && index === 1) {
      return given(call, [(steps, D) => flow(call.arguments[0], ["[]", ...steps], D), indexValue]);
    }
    if (isRead(call) && index > 0 && index === call.arguments.length - 1) {
      const data = (steps, D) => (steps.length > 0 ? D.empty : D === TEXT ? [readOrigin(call, flow(call.arguments[0], [], PATH))] : UNNAMED);
      return given(call, [unknownValue, data]);
    }
    return null;
  };

  /** The call an inline function is an argument of, and its index there, or null. */
  const passedTo = (fn) => {
    let child = fn;
    let parent = fn.parent;
    while (parent && ts.isParenthesizedExpression(parent)) {
      child = parent;
      parent = parent.parent;
    }
    return parent && ts.isCallExpression(parent) && parent.arguments.includes(child) ? { call: parent, index: parent.arguments.indexOf(child) } : null;
  };

  const COMPARISONS = new Set([...EQUALS, ...DIFFERS, ts.SyntaxKind.InstanceOfKeyword]);
  const invocationMemo = new Map();
  /** Each invocation of a function, and whether they are all of them. */
  const invocationsOf = (fn) => {
    settleNamespaces();
    let result = invocationMemo.get(fn);
    if (result) return result;
    result = { complete: true, list: [] };
    invocationMemo.set(fn, result);
    const seen = new Set();
    const escapes = () => {
      result.complete = false;
    };
    const visit = (use) => {
      if (seen.has(use)) return;
      seen.add(use);
      let child = use;
      let parent = use.parent;
      while (parent && (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent) ||
        ts.isSatisfiesExpression(parent) || ts.isTypeAssertionExpression(parent))) {
        child = parent;
        parent = parent.parent;
      }
      if (!parent) return;
      if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === child) {
        result.list.push(fromArguments(parent, parent.arguments ?? []));
        return;
      }
      if (ts.isCallExpression(parent) && parent.arguments.includes(child)) {
        const index = parent.arguments.indexOf(child);
        const builtin = builtinCallback(parent, index);
        if (builtin) {
          result.list.push(builtin);
          return;
        }
        const callee = functionsOf(parent.expression);
        if (callee.open || callee.fns.length === 0 || parent.arguments.slice(0, index).some((a) => ts.isSpreadElement(a))) return escapes();
        for (const g of callee.fns) {
          const parameter = g.parameters[index];
          if (!parameter) {
            if (g.parameters.some((p) => p.dotDotDotToken) || usesArguments.has(g)) escapes();
            continue;
          }
          if (parameter.dotDotDotToken || !ts.isIdentifier(parameter.name)) return escapes();
          for (const ref of refs.get(parameter) ?? []) visit(ref);
        }
        return;
      }
      if (ts.isVariableDeclaration(parent) && parent.initializer === child && ts.isIdentifier(parent.name)) {
        if (namespacedExports.has(parent)) escapes();
        for (const ref of refs.get(parent) ?? []) visit(ref);
        return;
      }
      if (ts.isBinaryExpression(parent)) {
        const op = parent.operatorToken.kind;
        if (op === ts.SyntaxKind.EqualsToken && parent.right === child) {
          const target = unwrap(parent.left);
          const declaration = ts.isIdentifier(target) ? resolved(target) : null;
          if (!declaration) return escapes();
          for (const ref of refs.get(declaration) ?? []) visit(ref);
          visit(parent);
          return;
        }
        if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.AmpersandAmpersandToken ||
          (op === ts.SyntaxKind.CommaToken && parent.right === child)) {
          visit(parent);
          return;
        }
        if (COMPARISONS.has(op) || op === ts.SyntaxKind.CommaToken) return;
        return escapes();
      }
      if (ts.isConditionalExpression(parent)) {
        if (parent.condition !== child) visit(parent);
        return;
      }
      if (ts.isPropertyAccessExpression(parent) && parent.expression === child) {
        const name = parent.name.text;
        const call = parent.parent;
        if (name === "call" && call && ts.isCallExpression(call) && call.expression === parent) {
          result.list.push(fromArguments(call, call.arguments, 1));
          return;
        }
        if (name === "apply" && call && ts.isCallExpression(call) && call.expression === parent) {
          const list = call.arguments[1];
          const element = (steps, D) => (list ? flow(list, ["[]", ...steps], D) : D.empty);
          result.list.push({ site: call, arg: (_i, steps, D) => element(steps, D), rest: (_i, steps, D) => element(steps, D), noneFrom: () => true });
          return;
        }
        if (name === "name" || name === "length") return;
        return escapes();
      }
      if (ts.isTypeOfExpression(parent) || ts.isVoidExpression(parent) || ts.isExpressionStatement(parent) ||
        ts.isExportAssignment(parent) || ts.isExportSpecifier(parent) ||
        (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) ||
        ((ts.isIfStatement(parent) || ts.isWhileStatement(parent)) && parent.expression === child)) {
        return;
      }
      escapes();
    };
    if (namespacedExports.has(fn)) escapes();
    for (const ref of refs.get(fn) ?? []) visit(ref);
    if (!ts.isFunctionDeclaration(fn)) visit(fn);
    return result;
  };

  // ── Facts ──────────────────────────────────────────────────────────────
  //
  // A name: {names, params, open}. A parameter it may come from is
  // {fn, index, rest, steps, ops}: the value of parameter `index` of `fn` (or
  // of each element of its rest parameter) at `steps`, changed by `ops` (a
  // narrowing to endings, or one of RENAMES); or {fn, index, empty}: open when
  // a call gives no argument from `index` on.

  // Values are never changed once made, so each one's key is made once.
  const keys = new WeakMap();
  const keyed = (value, make) => {
    let key = keys.get(value);
    if (key === undefined) keys.set(value, (key = make()));
    return key;
  };
  const opsKey = (ops) => ops.map((op) => (op.narrow ? `n:${[...op.narrow].sort().join(",")}` : op.rename)).join(";");
  const paramKey = (p) => keyed(p, () => `${uid(p.fn)}:${p.index}:${p.rest ? "r" : ""}${p.empty ? "e" : ""}:${p.steps.join(SEP)}:${opsKey(p.ops)}`);
  const NOTHING = Object.freeze({ names: [], params: [], open: false });
  const UNNAMED = Object.freeze({ names: [], params: [], open: true });
  const names = (list) => ({ names: list, params: [], open: false });
  const isNothing = (facts) => facts.names.length === 0 && facts.params.length === 0 && !facts.open;
  const unionPath = (...all) => {
    const parts = all.filter((facts) => !isNothing(facts));
    if (parts.length === 0) return NOTHING;
    if (parts.length === 1) return parts[0];
    const namesSeen = new Set();
    const params = new Map();
    let open = false;
    for (const facts of parts) {
      for (const name of facts.names) namesSeen.add(name);
      for (const p of facts.params) params.set(paramKey(p), p);
      open ||= facts.open;
    }
    return { names: [...namesSeen], params: [...params.values()], open };
  };
  const factsKey = (facts) => keyed(facts, () => `${[...new Set(facts.names)].sort().join(SEP)}|${facts.params.map(paramKey).sort().join(SEP)}|${facts.open ? 1 : 0}`);

  /** What a name is known to be once a guard holds: a name with one of its endings. */
  const narrowed = (facts, guard) => ({
    names: conjoin(facts.names, guard).concat(facts.open ? guard : []),
    params: facts.params.map((p) => ({ ...p, ops: [...p.ops, { narrow: guard }] })),
    open: false,
  });
  /** What a name made from another is known to be, by one of RENAMES. */
  const renamed = (facts, rename) => {
    const out = [];
    let open = facts.open;
    for (const name of facts.names) {
      const endings = RENAMES[rename](name);
      if (endings === null) open = true;
      else out.push(...endings);
    }
    return { names: [...new Set(out)], params: facts.params.map((p) => ({ ...p, ops: [...p.ops, { rename }] })), open };
  };
  const applyOps = (facts, ops) => ops.reduce((value, op) => (op.narrow ? narrowed(value, op.narrow) : renamed(value, op.rename)), facts);

  const resolveRef = (ref, invocation, D) => {
    if (ref.empty) return invocation.noneFrom(ref.index) ? D.unknown : D.empty;
    return ref.rest ? invocation.rest(ref.index, ref.steps, D) : invocation.arg(ref.index, ref.steps, D);
  };

  const PATH = {
    name: "path",
    empty: NOTHING,
    unknown: UNNAMED,
    union: unionPath,
    key: factsKey,
    param: (fn, index, rest, steps) => (steps.length > PARAM_STEPS ? UNNAMED : { names: [], params: [{ fn, index, rest, steps, ops: [] }], open: false }),
    substitute: (facts, fn, invocation) => {
      if (!facts.params.some((p) => p.fn === fn)) return facts;
      const parts = [{ names: facts.names, params: facts.params.filter((p) => p.fn !== fn), open: facts.open }];
      for (const p of facts.params) if (p.fn === fn) parts.push(applyOps(resolveRef(p, invocation, PATH), p.ops));
      return unionPath(...parts);
    },
  };

  // A text: a list of origins, each a read ({kind: "read", node, path}) or a
  // parameter ({kind: "param", fn, index, rest, steps}).
  const readOrigin = (node, path) => ({ kind: "read", node, path });
  const originKey = (origin) => keyed(origin, () => (origin.kind === "read"
    ? `r${uid(origin.node)}=${factsKey(origin.path)}`
    : `p${uid(origin.fn)}:${origin.index}:${origin.rest ? "r" : ""}:${origin.steps.join(SEP)}`));
  /** A list of origins with one entry for each read and each parameter. */
  const canonicalText = (origins) => {
    const reads = new Map();
    const params = new Map();
    for (const origin of origins) {
      if (origin.kind === "read") {
        const key = uid(origin.node);
        reads.set(key, reads.has(key) ? readOrigin(origin.node, unionPath(reads.get(key).path, origin.path)) : origin);
      } else {
        params.set(originKey(origin), origin);
      }
    }
    return [...reads.values(), ...params.values()];
  };
  const unionText = (...all) => {
    const parts = all.filter((origins) => origins.length > 0);
    if (parts.length === 0) return [];
    return parts.length === 1 ? parts[0] : canonicalText(parts.flat());
  };
  const TEXT = {
    name: "text",
    empty: [],
    unknown: [],
    union: unionText,
    key: (origins) => keyed(origins, () => origins.map(originKey).sort().join("|")),
    param: (fn, index, rest, steps) => (steps.length > PARAM_STEPS ? [] : [{ kind: "param", fn, index, rest, steps }]),
    substitute: (origins, fn, invocation) => {
      const out = [];
      for (const origin of origins) {
        if (origin.kind === "param") {
          if (origin.fn === fn) out.push(...resolveRef(origin, invocation, TEXT));
          else out.push(origin);
        } else if (origin.path.params.some((p) => p.fn === fn)) {
          out.push(readOrigin(invocation.site, PATH.substitute(origin.path, fn, invocation)));
        } else {
          out.push(origin);
        }
      }
      return canonicalText(out);
    },
  };

  // ── Following a value ──────────────────────────────────────────────────
  //
  // `flow` is memoized by the node, the steps, the domain and the guards
  // carried in. A value may refer to itself, as a recursive function's does,
  // or a variable's assigned from itself. It is computed in rounds, each from
  // what the last one found, until a round finds nothing new. What a round
  // finds of the values on the way rests on what it takes the unsettled one
  // for: it is kept for that round, is where the next one starts from, and
  // settles with the value it rests on, as Tarjan's algorithm closes a
  // strongly connected component.

  const memo = new Map();
  const live = new Map();
  const stack = [];
  /** What this round found of each value that rests on an unsettled one, in the order it was found. */
  const resting = new Map();
  /** What the round before it found of each. */
  const lastRound = new Map();
  /** Takes what has come to rest since `resting` held `size` values. */
  const takeResting = (size) => {
    if (resting.size === size) return [];
    const taken = [...resting].slice(size);
    for (const [key] of taken) resting.delete(key);
    return taken.map(([key, { value }]) => [key, value]);
  };
  const solve = (key, D, compute) => {
    const settled = memo.get(key);
    if (settled !== undefined) return settled;
    const top = stack[stack.length - 1];
    const found = resting.get(key);
    if (found !== undefined) {
      top.low = Math.min(top.low, found.low);
      return found.value;
    }
    const running = live.get(key);
    if (running !== undefined) {
      running.asked = true;
      top.low = Math.min(top.low, running.index);
      return running.value;
    }
    // `low` is the lowest value of the stack that this one rests on.
    const frame = { index: stack.length, value: lastRound.get(key) ?? D.empty, low: Infinity, asked: false };
    const before = resting.size;
    live.set(key, frame);
    stack.push(frame);
    let value;
    try {
      for (let round = 0; ; round++) {
        if (round === MAX_ROUNDS) throw new Error(`lint-structured-parse: a value does not settle after ${MAX_ROUNDS} rounds (${key})`);
        value = compute();
        if (!frame.asked || D.key(value) === D.key(frame.value)) break;
        for (const [inner, last] of takeResting(before)) lastRound.set(inner, last);
        Object.assign(frame, { value, asked: false });
      }
    } finally {
      stack.pop();
      live.delete(key);
    }
    if (frame.low < frame.index) {
      resting.set(key, { value, low: frame.low });
      top.low = Math.min(top.low, frame.low);
    } else {
      memo.set(key, value);
      for (const [inner, last] of takeResting(before)) memo.set(inner, last);
    }
    return value;
  };

  /** What `expression`'s value is at `steps`, in domain `D`. */
  const flow = (expression, steps, D, carried = EMPTY_GUARDS) => {
    const node = unwrap(expression);
    if (steps.length > MAX_STEPS) return D.unknown;
    return solve(`${D.name}${SEP}${uid(node)}${SEP}${steps.join(SEP)}${SEP}${guardsKey(carried)}`, D, () => flowIn(node, steps, D, carried));
  };

  const flowIn = (node, asked, D, carried) => {
    const anywhere = isPlace(asked[0]) ? ["[]", ...asked.slice(1)] : asked;
    const own = D === PATH ? pathSource(node, anywhere, carried) : textSource(node, anywhere);
    if (own !== undefined) return own;
    // A place is read in a list where the list is written out, and in a pair
    // a call makes (Object.entries); a choice of values carries it to them. A
    // name or a property may hold a list the program reorders in place (sort,
    // reverse, splice), so through one a place is any element, and anywhere
    // else the value's own place is.
    const steps = ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
      ? asked.map((step) => (isPlace(step) ? "[]" : step))
      : ts.isArrayLiteralExpression(node) || ts.isConditionalExpression(node) || ts.isBinaryExpression(node) ? asked : anywhere;
    const [head, ...rest] = steps;
    if (ts.isIdentifier(node)) {
      if (node.text === "undefined" && declarationOf(node) === null) return D.empty;
      const declaration = resolved(node);
      if (!declaration) return D.unknown;
      const value = declarationValues(declaration, steps, D, carriedAt(node, carried));
      if (D !== PATH) return value;
      const key = chainKey(node, steps);
      if (key === null) return value;
      const here = guardsAt(node).get(key);
      const there = carried.get(key);
      const guard = here && there ? conjoin(here, there) : (here ?? there);
      return guard ? narrowed(value, guard) : value;
    }
    if (ts.isPropertyAccessExpression(node)) {
      const targets = modulesOf(node.expression);
      if (targets) {
        return D.union(D.empty, ...targets.map((target) => {
          const declaration = exported(target, node.name.text);
          return declaration ? declarationValues(declaration, steps, D, carried) : D.unknown;
        }), targets.length === 0 ? D.unknown : D.empty);
      }
      return flow(node.expression, [`.${node.name.text}`, ...steps], D, carried);
    }
    if (ts.isElementAccessExpression(node)) {
      const index = unwrap(node.argumentExpression);
      return flow(node.expression, [ts.isStringLiteralLike(index) ? `.${index.text}` : "[]", ...steps], D, carried);
    }
    if (ts.isConditionalExpression(node)) return D.union(flow(node.whenTrue, steps, D, carried), flow(node.whenFalse, steps, D, carried));
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken ||
        op === ts.SyntaxKind.BarBarEqualsToken || op === ts.SyntaxKind.QuestionQuestionEqualsToken) {
        return D.union(flow(node.left, steps, D, carried), flow(node.right, steps, D, carried));
      }
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
        op === ts.SyntaxKind.CommaToken || op === ts.SyntaxKind.EqualsToken) {
        return flow(node.right, steps, D, carried);
      }
      return D.unknown;
    }
    if (ts.isArrayLiteralExpression(node)) {
      if (isPlace(head)) {
        const place = placeOf(head);
        const spread = node.elements.findIndex((e) => ts.isSpreadElement(e));
        if (spread === -1 || spread > place) {
          const element = node.elements[place];
          return element === undefined || ts.isOmittedExpression(element) ? D.empty : flow(element, rest, D, carried);
        }
        return flow(node, ["[]", ...rest], D, carried);
      }
      if (head !== "[]") return head === undefined || head === ".length" ? D.empty : D.unknown;
      return D.union(D.empty, ...node.elements.map((e) => (ts.isOmittedExpression(e) ? D.empty
        : ts.isSpreadElement(e) ? flow(e.expression, steps, D, carried) : flow(e, rest, D, carried))));
    }
    if (ts.isObjectLiteralExpression(node)) return head === undefined ? D.empty : objectValues(node, head, rest, D, carried);
    if (ts.isCallExpression(node)) return callValues(node, steps, D, carried);
    if (ts.isNewExpression(node)) return newValues(node, steps, D, carried);
    if (isFunction(node) || ts.isClassExpression(node)) return steps.length === 0 ? D.empty : D.unknown;
    if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isRegularExpressionLiteral(node) ||
      node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword) {
      return D.empty;
    }
    return D.unknown;
  };

  /** The names a regular expression's match captures (`captureEndings`). */
  const captured = (expression) => {
    const regex = regexOf(expression);
    const endings = regex ? captureEndings(regex.source, regex.flags) : null;
    return endings ? names(endings) : UNNAMED;
  };

  /** What a name is, where the domain says more than how values are carried. */
  const pathSource = (node, steps, carried) => {
    const [head] = steps;
    const scalar = (facts) => (head === undefined ? facts : head === "\n" ? UNNAMED : NOTHING);
    if (ts.isStringLiteralLike(node)) return scalar(names([node.text]));
    if (ts.isNumericLiteral(node) || ts.isBigIntLiteral(node)) return scalar(UNNAMED);
    if (ts.isTemplateExpression(node)) {
      if (head !== undefined) return scalar(NOTHING);
      const last = node.templateSpans[node.templateSpans.length - 1];
      return last.literal.text !== "" ? names([last.literal.text]) : flow(last.expression, [], PATH, carried);
    }
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.PlusToken || node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken)) {
      return head === undefined ? flow(node.right, [], PATH, carried) : scalar(NOTHING);
    }
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      const path = moduleOf(node).path;
      if (steps.length === 1 && (head === ".url" || head === ".filename")) return names([path]);
      if (steps.length === 1 && head === ".dirname") return names([posix.dirname(path)]);
      return UNNAMED;
    }
    if (ts.isNewExpression(node) && isGlobal(node.expression, "URL")) {
      if (head !== undefined && !((head === ".pathname" || head === ".href") && steps.length === 1)) return UNNAMED;
      return node.arguments?.length ? renamed(flow(node.arguments[0], [], PATH, carried), "url") : UNNAMED;
    }
    if (!ts.isCallExpression(node)) return undefined;
    const callee = unwrap(node.expression);
    const args = node.arguments;
    const pathFn = pathFunction(callee);
    if (pathFn !== null) {
      if (head !== undefined) return scalar(NOTHING);
      if (LAST_NAMES.has(pathFn)) {
        if (args.length === 0) return UNNAMED;
        const last = args[args.length - 1];
        const facts = ts.isSpreadElement(last) ? flow(last.expression, ["[]"], PATH, carried) : flow(last, [], PATH, carried);
        return pathFn === "resolve" ? renamed(facts, "resolved") : facts;
      }
      if (pathFn === "basename" && args.length === 1) return flow(args[0], [], PATH, carried);
      return UNNAMED;
    }
    const urlFn = urlFunction(callee);
    if (urlFn === "fileURLToPath" || urlFn === "pathToFileURL") {
      if (head !== undefined && !(urlFn === "pathToFileURL" && (head === ".pathname" || head === ".href") && steps.length === 1)) return UNNAMED;
      return args.length > 0 ? renamed(flow(args[0], [], PATH, carried), "url") : UNNAMED;
    }
    if (isGlobal(callee, "String")) return head === undefined ? (args.length > 0 ? flow(args[0], [], PATH, carried) : names([""])) : scalar(NOTHING);
    const fsFn = fsFunction(callee);
    if (fsFn === "globSync" || fsFn === "glob") {
      if (head !== "[]" || steps.length !== 1 || args.length === 0) return UNNAMED;
      const options = args[1] ? unwrap(args[1]) : null;
      if (options && !(ts.isObjectLiteralExpression(options) && options.properties.every((p) => p.name && propertyName(p.name) !== "withFileTypes"))) return UNNAMED;
      return renamed(unionPath(flow(args[0], [], PATH, carried), flow(args[0], ["[]"], PATH, carried)), "glob");
    }
    const cp = childProcessFunction(callee);
    if (cp === "execFileSync" && head === "\n" && steps.length === 1) return listed(node, carried);
    if (cp === "spawnSync" && head === ".stdout" && steps[1] === "\n" && steps.length === 2) return listed(node, carried);
    const member = memberOf(callee);
    if (!member) return undefined;
    const { receiver, name } = member;
    // What a pattern captures: each element of a match is the whole match or
    // one of its groups, and ends as the pattern that matched it does.
    if (name === "matchAll" && head === "[]" && isElement(steps[1]) && steps.length === 2 && args.length === 1) return captured(args[0]);
    if (name === "match" && head === "[]" && steps.length === 1 && args.length === 1) return captured(args[0]);
    if (name === "exec" && head === "[]" && steps.length === 1 && args.length === 1) return captured(receiver);
    if (head === undefined && ENDING_KEPT.has(name)) return flow(receiver, [], PATH, carried);
    if (head === undefined && ENDING_TRIMMED.has(name)) return renamed(flow(receiver, [], PATH, carried), "trimmed");
    if (head === undefined && name === "concat") return args.length > 0 ? flow(args[args.length - 1], [], PATH, carried) : flow(receiver, [], PATH, carried);
    if (head === undefined && name === "padEnd") return UNNAMED;
    if (head === "\n" && steps.length === 1 && LISTING_KEPT.has(name)) return flow(receiver, ["\n"], PATH, carried);
    if (head === "\n" && steps.length === 1 && name === "concat") return unionPath(flow(receiver, ["\n"], PATH, carried), ...args.map((a) => flow(a, ["\n"], PATH, carried)));
    if (name === "split" && (head === undefined || head === "[]")) {
      if (head === undefined) return NOTHING;
      if (steps.length > 1) return scalar(NOTHING);
      const text = unwrap(receiver);
      const separator = args[0] ? literalOf(args[0]) : null;
      if (ts.isStringLiteralLike(text) && separator !== null && args.length === 1) return names(text.text.split(separator));
      return flow(receiver, ["\n"], PATH, carried);
    }
    if (name === "join" && (head === undefined || (head === "\n" && steps.length === 1))) return flow(receiver, ["[]"], PATH, carried);
    return undefined;
  };

  /** What a text is, where the domain says more than how values are carried. */
  const textSource = (node, steps) => {
    const [head] = steps;
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) || ts.isBigIntLiteral(node) || ts.isRegularExpressionLiteral(node)) return [];
    if (ts.isTemplateExpression(node)) return head === undefined ? unionText([], ...node.templateSpans.map((s) => flow(s.expression, [], TEXT))) : [];
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.PlusToken || node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken)) {
      return head === undefined ? unionText(flow(node.left, [], TEXT), flow(node.right, [], TEXT)) : [];
    }
    if (!ts.isCallExpression(node)) return undefined;
    const callee = unwrap(node.expression);
    const args = node.arguments;
    if (isRead(node)) {
      if (head !== undefined || args.length === 0) return [];
      const last = args[args.length - 1];
      if (args.length > 1 && (isFunction(unwrap(last)) || functionsOf(last).fns.length > 0)) return [];
      return [readOrigin(node, flow(args[0], [], PATH))];
    }
    const cp = childProcessFunction(callee);
    if ((cp === "execFileSync" && head === undefined) || (cp === "spawnSync" && head === ".stdout" && steps.length === 1)) {
      const read = shown(node);
      if (read) return read;
    }
    if (isGlobal(callee, "String")) return head === undefined && args.length > 0 ? flow(args[0], [], TEXT) : [];
    const member = memberOf(callee);
    if (member && head === undefined) {
      if (CARRIES.has(member.name)) return unionText(flow(member.receiver, [], TEXT), ...(member.name === "concat" ? args.map((a) => flow(a, [], TEXT)) : []));
      if (member.name === "join") return flow(member.receiver, ["[]"], TEXT);
      if (member.name === "decode" && args.length > 0) return flow(args[0], [], TEXT);
      if (member.name === "from" && isGlobal(member.receiver, "Buffer") && args.length > 0) return flow(args[0], [], TEXT);
    }
    return undefined;
  };

  // ── git ────────────────────────────────────────────────────────────────

  /** A list literal's words, through variables that hold it and nothing else, or null. */
  const wordsOf = (expression) => {
    const list = listOf(expression);
    if (!list) return null;
    return list.elements.map((e) => {
      if (ts.isSpreadElement(e)) return { spread: e.expression };
      const literal = literalOf(e);
      return literal !== null ? { literal } : { expr: e };
    });
  };

  /** A call of `git` by its argument list: its subcommand and the words after it, or null. */
  const gitCommand = (call) => {
    const [command, list] = call.arguments;
    const program = command ? literalOf(command) : null;
    if (program === null || !(program === "git" || program.endsWith("/git")) || !list) return null;
    const words = wordsOf(list);
    if (!words) return null;
    for (let i = 0; i < words.length; ) {
      const word = words[i].literal;
      if (word === undefined) return null;
      if (GIT_VALUE_OPTIONS.has(word)) i += 2;
      else if (GIT_FLAG_OPTIONS.has(word) || /^--(git-dir|work-tree|namespace)=/.test(word)) i += 1;
      else if (word.startsWith("-")) return null;
      else return { sub: word, words: words.slice(i + 1) };
    }
    return null;
  };

  /** The files `git ls-files` lists: each entry ends as a pathspec it is given requires. */
  const listed = (call, carried) => {
    const command = gitCommand(call);
    if (!command || command.sub !== "ls-files") return UNNAMED;
    const specs = [];
    let dashes = false;
    for (const word of command.words) {
      if (!dashes && word.literal === "--") {
        dashes = true;
        continue;
      }
      if (!dashes && (word.literal === undefined || word.literal.startsWith("-"))) {
        if (word.literal !== undefined && LS_FILES_FLAGS.has(word.literal)) continue;
        return UNNAMED;
      }
      specs.push(word);
    }
    if (specs.length === 0) return UNNAMED;
    const parts = specs.map((spec) => renamed(spec.literal !== undefined ? names([spec.literal])
      : spec.spread ? flow(spec.spread, ["[]"], PATH, carried) : flow(spec.expr, [], PATH, carried), "pathspec"));
    if (specs.every((spec) => spec.spread)) parts.push(emptiness(specs.map((spec) => spec.spread)));
    return unionPath(...parts);
  };

  /** What a list of pathspecs that may hold none says: git then lists every file. */
  const emptiness = (spreads) => {
    if (spreads.some((spread) => nonEmpty(spread))) return NOTHING;
    const only = spreads.length === 1 ? unwrap(spreads[0]) : null;
    const declaration = only && ts.isIdentifier(only) ? resolved(only) : null;
    if (declaration && ts.isParameter(declaration) && declaration.dotDotDotToken && isFunction(declaration.parent) &&
      !assigned.has(declaration) && !changed.has(declaration) && !added.has(declaration) && !shrunk.has(declaration)) {
      const fn = declaration.parent;
      return { names: [], params: [{ fn, index: fn.parameters.indexOf(declaration), empty: true, steps: [], ops: [] }], open: false };
    }
    return UNNAMED;
  };

  /** A read by `git show` or `git cat-file`, which print the text of the file each word names, or null. */
  const shown = (call) => {
    const command = gitCommand(call);
    if (!command || (command.sub !== "show" && command.sub !== "cat-file")) return null;
    const parts = command.words.filter((w) => w.literal === undefined || !w.literal.startsWith("-"))
      .map((w) => (w.literal !== undefined ? names([w.literal]) : w.spread ? flow(w.spread, ["[]"], PATH) : flow(w.expr, [], PATH)));
    return [readOrigin(call, unionPath(NOTHING, ...parts))];
  };

  // ── Values the program builds ──────────────────────────────────────────

  const objectValues = (node, head, rest, D, carried) => {
    const parts = [];
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) {
        parts.push(flow(property.expression, [head, ...rest], D, carried));
        continue;
      }
      const name = property.name ? propertyName(property.name) : null;
      if (head === "{}") {
        parts.push(rest.length > 0 ? D.empty : D === PATH ? (name !== null ? names([name]) : UNNAMED) : D.empty);
        continue;
      }
      if (!(head === "[]" || name === null || `.${name}` === head)) continue;
      if (ts.isPropertyAssignment(property)) parts.push(flow(property.initializer, rest, D, carried));
      else if (ts.isShorthandPropertyAssignment(property)) parts.push(flow(property.name, rest, D, carried));
      else if (ts.isGetAccessorDeclaration(property) && property.body) parts.push(D.union(D.empty, ...returnsOf(property).map((r) => flow(r, rest, D, carried))));
      else if (ts.isMethodDeclaration(property) || ts.isSetAccessorDeclaration(property)) parts.push(rest.length === 0 ? D.empty : D.unknown);
      else parts.push(D.unknown);
    }
    return D.union(D.empty, ...parts);
  };

  const returnsAt = (fn, steps, D) => {
    if (fn.asteriskToken) {
      if (!isElement(steps[0])) return D.empty;
      return D.union(D.empty, ...yieldsOf(fn).map((y) => (!y.expression ? D.empty
        : y.asteriskToken ? flow(y.expression, steps, D) : flow(y.expression, steps.slice(1), D))));
    }
    return D.union(D.empty, ...returnsOf(fn).map((r) => flow(r, steps, D)));
  };

  /** What the callback given as argument `index` of a platform call returns, at `steps`. */
  const callbackReturns = (call, steps, D, index = 0) => {
    const callback = call.arguments[index];
    if (!callback) return D.unknown;
    const invocation = builtinCallback(call, index);
    const { fns, open } = functionsOf(callback);
    return D.union(open ? D.unknown : D.empty, ...fns.map((fn) => (invocation ? D.substitute(returnsAt(fn, steps, D), fn, invocation) : D.unknown)));
  };

  /** The guards a predicate puts on its first parameter, by the property steps they are on, when each of its returns narrows them. */
  const predicateMemo = new Map();
  const predicateGuards = (callback) => {
    const { fns, open } = functionsOf(callback);
    if (open || fns.length !== 1) return EMPTY_GUARDS;
    const fn = fns[0];
    if (predicateMemo.has(fn)) return predicateMemo.get(fn);
    let out = EMPTY_GUARDS;
    const parameter = fn.parameters[0];
    if (parameter && ts.isIdentifier(parameter.name) && !assigned.has(parameter) && !changed.has(parameter)) {
      const base = `${uid(parameter)}`;
      let found = null;
      for (const returned of returnsOf(fn)) {
        const value = unwrap(returned);
        if (value.kind === ts.SyntaxKind.FalseKeyword || value.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(value) && value.text === "undefined")) continue;
        const facts = new Map();
        for (const [key, guard] of factsOf(returned, true)) {
          if (key === base || key.startsWith(`${base}.`)) facts.set(key.slice(base.length), guard);
        }
        if (found === null) found = facts;
        else {
          const merged = new Map();
          for (const [suffix, guard] of found) if (facts.has(suffix)) merged.set(suffix, [...new Set([...guard, ...facts.get(suffix)])]);
          found = merged;
        }
      }
      if (found) out = found;
    }
    predicateMemo.set(fn, out);
    return out;
  };
  const byPredicate = (value, callback, steps, D) => {
    if (D !== PATH || !callback || steps.some((s) => !s.startsWith("."))) return value;
    const guard = predicateGuards(callback).get(steps.join(""));
    return guard ? narrowed(value, guard) : value;
  };

  const callValues = (node, steps, D, carried) => {
    const [head, ...rest] = steps;
    const args = node.arguments;
    const callee = unwrap(node.expression);
    if (callee.kind === ts.SyntaxKind.ImportKeyword) return D.unknown;
    const target = functionsOf(callee);
    if (target.fns.length > 0) {
      const invocation = fromArguments(node, args);
      return D.union(target.open ? D.unknown : D.empty, ...target.fns.map((fn) => D.substitute(returnsAt(fn, steps, D), fn, invocation)));
    }
    if (isGlobal(callee, "structuredClone") && args.length > 0) return flow(args[0], steps, D, carried);
    const member = memberOf(callee);
    if (!member) return D.unknown;
    const { receiver, name } = member;
    const element = (at) => flow(receiver, ["[]", ...at], D, carried);
    if (isGlobal(receiver, "Array")) {
      if (name === "from" && head === "[]") return args[1] ? callbackReturns(node, rest, D, 1) : flow(args[0], steps, D, carried);
      if (name === "of" && head === "[]") return D.union(D.empty, ...args.map((a) => (ts.isSpreadElement(a) ? flow(a.expression, steps, D, carried) : flow(a, rest, D, carried))));
      return name === "from" || name === "of" ? D.empty : D.unknown;
    }
    if (isGlobal(receiver, "Object")) {
      const source = args[0];
      if (!source) return D.unknown;
      if (name === "values") return head === "[]" ? flow(source, steps, D, carried) : D.empty;
      if (name === "keys" || name === "getOwnPropertyNames") return head === "[]" ? flow(source, ["{}", ...rest], D, carried) : D.empty;
      if (name === "entries") {
        // Each entry is a pair: its key at [0], its value at [1].
        if (head !== "[]" || !isElement(rest[0])) return D.empty;
        const keys = rest[0] === "[1]" ? D.empty : flow(source, ["{}", ...rest.slice(1)], D, carried);
        const values = rest[0] === "[0]" ? D.empty : flow(source, ["[]", ...rest.slice(1)], D, carried);
        return isPlace(rest[0]) && placeOf(rest[0]) > 1 ? D.empty : D.union(keys, values);
      }
      if (name === "fromEntries") {
        if (head === undefined) return D.empty;
        return head === "{}" ? flow(source, ["[]", "[0]", ...rest], D, carried) : flow(source, ["[]", "[1]", ...rest], D, carried);
      }
      if (name === "assign" || name === "freeze") return D.union(D.empty, ...args.map((a) => flow(a, steps, D, carried)));
      return D.unknown;
    }
    if (isGlobal(receiver, "Promise")) {
      if (name === "all" && head === "[]") return flow(args[0], steps, D, carried);
      if (name === "resolve") return args.length > 0 ? flow(args[0], steps, D, carried) : D.empty;
      return D.unknown;
    }
    if (isGlobal(receiver, "JSON")) return D.unknown;
    if (PICKS.has(name)) return name === "find" || name === "findLast" ? byPredicate(element(steps), args[0], steps, D) : element(steps);
    if (KEEPS.has(name)) {
      // `slice` cuts a string too, and what it keeps of a name ends where the cut says.
      if (name === "slice" && (head === undefined || head === "\n")) return D.unknown;
      if (head !== "[]") return D.empty;
      const kept = name === "filter" ? byPredicate(element(rest), args[0], rest, D) : element(rest);
      const more = name === "concat"
        ? args.map((a) => (ts.isSpreadElement(a) ? flow(a.expression, steps, D, carried) : D.union(flow(a, rest, D, carried), flow(a, steps, D, carried))))
        : [];
      return D.union(kept, ...more);
    }
    if (name === "map" || name === "flatMap") {
      if (head !== "[]") return D.empty;
      const mapped = callbackReturns(node, rest, D);
      return name === "flatMap" ? D.union(mapped, callbackReturns(node, steps, D)) : mapped;
    }
    if (FOLDS.has(name)) return D.union(args[1] ? flow(args[1], steps, D, carried) : element(steps), callbackReturns(node, steps, D));
    if (name === "then") {
      if (args.length === 0) return flow(receiver, steps, D, carried);
      return args.length > 1 ? D.union(callbackReturns(node, steps, D), callbackReturns(node, steps, D, 1)) : callbackReturns(node, steps, D);
    }
    if (name === "catch") return D.union(flow(receiver, steps, D, carried), callbackReturns(node, steps, D));
    if (name === "finally") return flow(receiver, steps, D, carried);
    // A Map holds pairs, its key at [0] and its value at [1]; a list's entries pair an index with an element.
    if (name === "get" && args.length === 1) return flow(receiver, ["[]", "[1]", ...steps], D, carried);
    if (name === "values" || name === "keys") {
      return head === "[]" ? D.union(element(rest), flow(receiver, ["[]", name === "keys" ? "[0]" : "[1]", ...rest], D, carried)) : D.empty;
    }
    if (name === "entries") {
      if (head !== "[]" || !isElement(rest[0])) return D.empty;
      const at = rest.slice(1);
      if (rest[0] === "[0]") return D.union(indexValue(at, D), flow(receiver, ["[]", "[0]", ...at], D, carried));
      if (rest[0] === "[1]") return D.union(element(at), flow(receiver, ["[]", "[1]", ...at], D, carried));
      if (isPlace(rest[0])) return D.empty;
      return D.union(element(at), flow(receiver, ["[]", "[]", ...at], D, carried), indexValue(at, D));
    }
    return D.unknown;
  };

  const newValues = (node, steps, D, carried) => {
    const [head] = steps;
    const args = node.arguments ?? [];
    if (isGlobal(node.expression, "Set") || isGlobal(node.expression, "Map")) {
      if (head !== "[]") return D.empty;
      return args.length > 0 ? flow(args[0], steps, D, carried) : D.empty;
    }
    if (isGlobal(node.expression, "String")) return args.length > 0 ? flow(args[0], steps, D, carried) : D.empty;
    if (isGlobal(node.expression, "Promise") && args.length > 0) {
      // What the executor resolves its promise with: each call of its first parameter.
      const { fns, open } = functionsOf(args[0]);
      if (open) return D.unknown;
      const parts = [];
      for (const fn of fns) {
        const resolve = fn.parameters[0];
        if (!resolve) continue;
        if (!ts.isIdentifier(resolve.name)) return D.unknown;
        for (const ref of refs.get(resolve) ?? []) {
          const call = ref.parent;
          if (call && ts.isCallExpression(call) && call.expression === ref) parts.push(call.arguments[0] ? flow(call.arguments[0], steps, D) : D.empty);
          else parts.push(D.unknown);
        }
      }
      return D.union(D.empty, ...parts);
    }
    return D.unknown;
  };

  // ── What a declaration holds ───────────────────────────────────────────

  /** Whether a step names one part of a value: a property, an element, or an element at a place. */
  const isSlot = (step) => step.startsWith(".") || isElement(step);
  /**
   * Whether reading a value at `steps` sees what was written at `written`,
   * and the steps left. Two parts meet unless they are two properties, or two
   * places, of different names.
   */
  const reaches = (written, steps) => {
    if (written.length > steps.length) return null;
    for (let i = 0; i < written.length; i++) {
      const w = written[i];
      const s = steps[i];
      const meets = w === s || (isSlot(w) && isSlot(s) && !(isPlace(w) && isPlace(s)) && !(w.startsWith(".") && s.startsWith(".")));
      if (!meets) return null;
    }
    return steps.slice(written.length);
  };

  /** What the writes recorded against a declaration put at `steps`. */
  const writesAt = (declaration, steps, D, carried) => {
    const parts = [];
    for (const write of propWrites.get(declaration) ?? []) {
      if (write.from) {
        if (steps.length > 0) parts.push(flow(write.from, steps, D, carried));
        continue;
      }
      if (steps[write.steps.length - 1] === "{}" && write.steps.length <= steps.length) {
        const last = write.steps[write.steps.length - 1];
        const prefix = reaches(write.steps.slice(0, -1), steps.slice(0, write.steps.length - 1));
        if (prefix !== null && steps.length === write.steps.length) parts.push(D === PATH ? (last.startsWith(".") ? names([last.slice(1)]) : UNNAMED) : D.empty);
        continue;
      }
      const left = reaches(write.steps, steps);
      if (left !== null) parts.push(write.value ? flow(write.value, left, D, carried) : D.unknown);
    }
    for (const call of added.get(declaration) ?? []) {
      for (const entry of addedEntries(call)) {
        const left = reaches(entry.steps, steps);
        if (left !== null) parts.push(flow(entry.value, left, D, carried));
      }
    }
    return parts;
  };

  const declarationValues = (declaration, steps, D, carried) => {
    if (isFunction(declaration) || ts.isClassDeclaration(declaration)) return steps.length === 0 ? D.empty : D.unknown;
    if (!ts.isVariableDeclaration(declaration) && !ts.isParameter(declaration) && !ts.isBindingElement(declaration)) {
      // A default export that is an expression stands for its value; anything else (an import from
      // a module not tracked, a namespace, an enum) is not followed.
      return ts.isExpression(declaration) && !ts.isIdentifier(declaration) ? flow(declaration, steps, D, carried) : D.unknown;
    }
    const parts = [];
    for (const value of assigned.get(declaration) ?? []) parts.push(flow(value, steps, D, carried));
    if (changed.has(declaration)) parts.push(D.unknown);
    parts.push(...writesAt(declaration, steps, D, carried));
    if (ts.isVariableDeclaration(declaration)) {
      if (ts.isCatchClause(declaration.parent)) parts.push(D.unknown);
      if (declaration.initializer) parts.push(flow(declaration.initializer, steps, D, carried));
      const loop = isLoopVariable(declaration) ? declaration.parent.parent : null;
      if (loop && ts.isForOfStatement(loop)) parts.push(flow(loop.expression, ["[]", ...steps], D, carried));
      else if (loop) parts.push(D === PATH && steps.length === 0 ? UNNAMED : D.empty);
    } else if (ts.isParameter(declaration)) {
      parts.push(parameterValues(declaration, [], steps, D, carried));
    } else {
      parts.push(bindingValues(declaration, steps, D, carried));
    }
    return D.union(D.empty, ...parts);
  };

  /** What a parameter (at `prefix`, inside a pattern) holds at `steps`. */
  const parameterValues = (parameter, prefix, steps, D, carried) => {
    const fn = parameter.parent;
    if (!isFunction(fn)) return D.unknown;
    const index = fn.parameters.indexOf(parameter);
    const all = [...prefix, ...steps];
    const parts = [];
    if (parameter.initializer) parts.push(flow(parameter.initializer, all, D, carried));
    // An inline callback of a platform function is given its arguments by that call alone.
    const passed = passedTo(fn);
    const builtin = passed ? builtinCallback(passed.call, passed.index) : null;
    if (builtin) {
      parts.push(parameter.dotDotDotToken ? (isElement(all[0]) ? builtin.rest(index, all.slice(1), D) : D.empty) : builtin.arg(index, all, D));
    } else if (parameter.dotDotDotToken) {
      parts.push(isElement(all[0]) ? D.param(fn, index, true, all.slice(1)) : D.empty);
    } else {
      parts.push(D.param(fn, index, false, all));
    }
    return D.union(D.empty, ...parts);
  };

  /**
   * What a name a destructuring pattern declares holds at `steps`: its root's
   * value along the pattern, or a default on the way. A list's rest holds the
   * list from its own place on, so its element at a place is the list's at
   * that place past the rest's; an object's rest holds the object's other
   * properties, by their names.
   */
  const bindingValues = (element, steps, D, carried) => {
    let all = [...steps];
    const defaults = [];
    let node = element;
    while (ts.isBindingElement(node)) {
      const pattern = node.parent;
      if (node.initializer) defaults.push({ expression: node.initializer, at: [...all] });
      if (ts.isArrayBindingPattern(pattern)) {
        const index = pattern.elements.indexOf(node);
        if (!node.dotDotDotToken) all = [`[${index}]`, ...all];
        else if (isPlace(all[0])) all = [`[${index + placeOf(all[0])}]`, ...all.slice(1)];
      } else if (!node.dotDotDotToken) {
        const name = propertyName(node.propertyName ?? node.name);
        all = [name !== null ? `.${name}` : "[]", ...all];
      } else if (isPlace(all[0])) {
        all = ["[]", ...all.slice(1)];
      }
      node = pattern.parent;
    }
    const parts = defaults.map(({ expression, at }) => flow(expression, at, D, carried));
    if (all.length > MAX_STEPS) return D.unknown;
    if (ts.isVariableDeclaration(node)) {
      if (ts.isCatchClause(node.parent)) parts.push(D.unknown);
      if (node.initializer) parts.push(flow(node.initializer, all, D, carried));
      const loop = isLoopVariable(node) ? node.parent.parent : null;
      if (loop && ts.isForOfStatement(loop)) parts.push(flow(loop.expression, ["[]", ...all], D, carried));
      else if (loop) parts.push(D.unknown);
    } else if (ts.isParameter(node)) {
      parts.push(parameterValues(node, all, [], D, carried));
    } else {
      parts.push(D.unknown);
    }
    return D.union(D.empty, ...parts);
  };

  // ── Where a text is matched ────────────────────────────────────────────

  // Where a text is parsed is recorded the same way, apart.
  const found = new Map();
  const parsed = new Map();
  const record = (sink, node, facts) => {
    if (facts.names.length === 0 && !facts.open) return;
    const into = sink.parse ? parsed : found;
    const key = `${uid(sink.call)}:${uid(node)}`;
    const match = into.get(key);
    if (match) {
      match.names = [...new Set([...match.names, ...facts.names])];
      match.open ||= facts.open;
      return;
    }
    const at = startOf(sink.call);
    into.set(key, {
      sinkFile: moduleOf(sink.call).path,
      sinkLine: at.line,
      sinkColumn: at.column,
      sinkText: quotedText(sink.call),
      op: sink.op,
      readFile: moduleOf(node).path,
      readLine: lineOf(node),
      names: [...facts.names],
      open: facts.open,
    });
  };

  // A match on a parameter, or on a read whose name a parameter gives, is a
  // match on what each invocation gives it.
  const pending = [];
  const followed = new Set();
  const follow = (sink, origins) => {
    for (const origin of origins) {
      if (origin.kind === "param") {
        pending.push({ sink, origin });
        continue;
      }
      const { path } = origin;
      record(sink, origin.node, { names: path.names, open: path.open });
      for (const ref of path.params) pending.push({ sink, node: origin.node, ref });
    }
  };
  for (const module of modules.values()) {
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const member = memberOf(unwrap(node.expression));
        if (member && SURGERY.has(member.name)) follow({ call: node, op: `.${member.name}` }, flow(member.receiver, [], TEXT));
        if (member && (PATTERN_METHODS.has(member.name) || ASSERTIONS.has(member.name)) && node.arguments.length > 0) {
          follow({ call: node, op: `.${member.name}` }, flow(node.arguments[0], [], TEXT));
        }
        if (isParse(node) && node.arguments.length > 0) {
          follow({ call: node, op: unwrap(node.expression).getText(), parse: true }, flow(node.arguments[0], [], TEXT));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(module.source);
  }
  while (pending.length > 0) {
    const item = pending.pop();
    const { sink } = item;
    if (item.origin) {
      const { origin } = item;
      const key = `${uid(sink.call)}|t|${originKey(origin)}`;
      if (followed.has(key)) continue;
      followed.add(key);
      for (const invocation of invocationsOf(origin.fn).list) follow(sink, resolveRef(origin, invocation, TEXT));
    } else {
      const { ref, node } = item;
      const key = `${uid(sink.call)}|r|${uid(node)}|${paramKey(ref)}`;
      if (followed.has(key)) continue;
      followed.add(key);
      const { list, complete } = invocationsOf(ref.fn);
      for (const invocation of list) follow(sink, [readOrigin(invocation.site, applyOps(resolveRef(ref, invocation, PATH), ref.ops))]);
      if (!complete) record(sink, node, UNNAMED);
    }
  }

  // Every read, matched or not, for what the rail says it read.
  const reads = [];
  for (const call of calls) {
    if (!isRead(call) || call.arguments.length === 0) continue;
    const facts = flow(call.arguments[0], [], PATH);
    reads.push({ file: moduleOf(call).path, line: lineOf(call), names: facts.names, params: facts.params.length, open: facts.open });
  }

  const order = (a, b) => a.sinkFile.localeCompare(b.sinkFile) || a.sinkLine - b.sinkLine || a.sinkColumn - b.sinkColumn;
  return { matches: [...found.values()].sort(order), parses: [...parsed.values()].sort(order), reads, sources };
}
