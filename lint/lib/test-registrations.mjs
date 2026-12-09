// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The tests a test file registers, read with TypeScript's own parser, and
// whether each one runs to its end.
//
// A rail that cites a test as evidence has to know the citation names a test
// that runs. A test can fail to run in ways its title does not show: it is
// registered with `.skip`, `.todo` or `.skipIf`, its options set `skip`, a
// group around it is skipped, another test in its file is registered with
// `.only`, it is registered only on a condition or in a loop, or its body (or a
// hook) skips it or returns early when something is missing. Each of those
// reports as a pass or a skip, never as a failure, so a test that does not run
// reads as one that does.
//
// What this reads is exact: a call of `test`, `it`, `describe` or `suite`, or of
// a hook, imported from `node:test` or `vitest`, with the title written as a
// string. Where a registration or a body is written in a way this reader does
// not follow (options held in a variable, a context handed to a function the
// file does not declare, a context used other than by its properties), the test
// is reported as one that may not run, never as one that does.

import ts from "typescript";

const RUNNERS = new Set(["node:test", "vitest"]);
const REGISTERS = new Set(["test", "it", "describe", "suite"]);
const GROUPS = new Set(["describe", "suite"]);
// node:test's hooks, and vitest 4's. `aroundEach` and `aroundAll` are handed
// the tests to run, and may not run them.
const HOOKS = new Set(["before", "after", "beforeEach", "afterEach", "beforeAll", "afterAll", "aroundEach", "aroundAll"]);
const WRAPS = new Set(["aroundEach", "aroundAll"]);
// The members a registering function chains: vitest 4's (`concurrent`,
// `sequential`, `shuffle`, `skip`, `only`, `todo`, `fails`, `each`, `for`,
// `skipIf`, `runIf`) and node:test's (`skip`, `only`, `todo`). Any other member
// (`test.mock`, `test.extend`, `test.run`) registers no test.
const MODIFIERS = new Set(["concurrent", "sequential", "shuffle", "skip", "only", "todo", "fails", "each", "for", "skipIf", "runIf"]);
// A modifier or option that keeps a test from running, runs it only on a
// condition, expects it to fail, or (`only`) keeps the tests around it from
// running.
const NOT_RUN = new Set(["skip", "todo", "skipIf", "runIf", "fails", "only"]);
// A modifier that registers a test once per case of a list.
const PER_CASE = new Set(["each", "for"]);
const SKIPS = new Set(["skip", "todo"]);
const CONDITIONAL_OPERATORS = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

function lineOf(node) {
  return node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
}

const isFunction = (node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node);

/** The function an argument is: written there, or named, when the file declares it at its top level. */
function functionOf(arg, functions) {
  if (arg === undefined) return undefined;
  if (isFunction(arg)) return arg;
  return ts.isIdentifier(arg) ? functions.get(arg.text) : undefined;
}

/** The local names a file binds to node:test's and vitest's registering functions and hooks. */
function registeringNames(source) {
  const names = new Map();
  const hooks = new Map();
  const namespaces = new Set();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!RUNNERS.has(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause === undefined) continue;
    // node:test's default export is test().
    if (clause.name !== undefined) names.set(clause.name.text, "test");
    const bindings = clause.namedBindings;
    if (bindings === undefined) continue;
    if (ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
      continue;
    }
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (REGISTERS.has(imported)) names.set(element.name.text, imported);
      if (HOOKS.has(imported)) hooks.set(element.name.text, imported);
    }
  }
  return { names, hooks, namespaces };
}

/**
 * What a call registers, if it registers a test or a group: the function
 * (`test`, `it`, `describe` or `suite`) and the modifiers on the way to it,
 * as in `it.skip(...)`, `it.each([...])(...)`, `test.skipIf(c)(...)` and
 * node:test's `test.describe(...)`.
 */
function registration(call, { names, namespaces }) {
  const members = [];
  let callee = call.expression;
  let base = null;
  for (;;) {
    if (ts.isCallExpression(callee) || ts.isNonNullExpression(callee) || ts.isParenthesizedExpression(callee)) {
      callee = callee.expression;
      continue;
    }
    if (ts.isPropertyAccessExpression(callee)) {
      if (ts.isIdentifier(callee.expression) && namespaces.has(callee.expression.text)) {
        base = REGISTERS.has(callee.name.text) ? callee.name.text : null;
        break;
      }
      members.unshift(callee.name.text);
      callee = callee.expression;
      continue;
    }
    if (ts.isIdentifier(callee)) base = names.get(callee.text) ?? null;
    break;
  }
  if (base === null) return null;
  let fn = base;
  const modifiers = [];
  for (const member of members) {
    if (REGISTERS.has(member)) fn = member;
    else if (MODIFIERS.has(member)) modifiers.push(member);
    else return null;
  }
  return { fn, modifiers };
}

/**
 * The hook a call registers, or null: `beforeEach(...)`, or a hook taken from a
 * namespace import or from a registering function (`test.after(...)`).
 */
function hookOf(call, { names, hooks, namespaces }) {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return hooks.get(callee.text) ?? null;
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && HOOKS.has(callee.name.text) &&
      (namespaces.has(callee.expression.text) || names.has(callee.expression.text))) return callee.name.text;
  return null;
}

/** A string the source states whole: a literal, or a template with no substitution. */
function literal(node) {
  return node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;
}

/** The functions a file declares at its top level, by name: `function f() {}` and `const f = () => {}`. */
function topLevelFunctions(source) {
  const out = new Map();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) out.set(statement.name.text, statement);
    if (!ts.isVariableStatement(statement)) continue;
    for (const d of statement.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.initializer !== undefined && isFunction(d.initializer)) out.set(d.name.text, d.initializer);
    }
  }
  return out;
}

/**
 * Why `fn` may skip the test whose context it holds as `name`, or null. Each
 * use of the name is read: a property of it is read as itself (`skip` and
 * `todo` skip), and the name handed to a function the file declares is read in
 * that function, as the parameter it is handed to. Any other use (handed to a
 * function the file does not declare, aliased, destructured, spread, indexed)
 * is one this reader does not follow, and is reported.
 */
function contextSkips(fn, name, functions, seen = new Set()) {
  if (seen.has(fn)) return null;
  seen.add(fn);
  let reason = null;
  const visit = (node) => {
    if (reason !== null) return;
    if (ts.isIdentifier(node) && node.text === name) {
      reason = contextUse(node, name, functions, seen);
      return;
    }
    ts.forEachChild(node, visit);
  };
  if (fn.body !== undefined) visit(fn.body);
  return reason;
}

/** Why one use of a context's name may skip its test, or null when it reads a property other than a skip. */
function contextUse(node, name, functions, seen) {
  const parent = node.parent;
  // Not a use of the context: the name of a property, or of a parameter or
  // property being declared.
  if ((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      (ts.isPropertyAssignment(parent) && parent.name === node) ||
      (ts.isParameter(parent) && parent.name === node)) return null;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
    return SKIPS.has(parent.name.text) ? `it reads ${name}.${parent.name.text} at line ${lineOf(parent)}` : null;
  }
  if (ts.isCallExpression(parent) && parent.arguments.includes(node)) {
    const helper = ts.isIdentifier(parent.expression) ? functions.get(parent.expression.text) : undefined;
    const param = helper?.parameters[parent.arguments.indexOf(node)];
    if (helper === undefined || param === undefined || param.dotDotDotToken !== undefined || !ts.isIdentifier(param.name)) {
      return `it hands its context to ${parent.expression.getText()} at line ${lineOf(parent)}, which this file does not declare`;
    }
    return contextSkips(helper, param.name.text, functions, seen);
  }
  return `it uses its context at line ${lineOf(node)} in a way this reader does not follow`;
}

/** Why a function may skip the test whose context is its parameter at `index`, or null. */
function contextReason(fn, index, functions) {
  const context = fn.parameters[index]?.name;
  if (context === undefined) return null;
  if (ts.isObjectBindingPattern(context)) {
    for (const element of context.elements) {
      if (element.dotDotDotToken !== undefined) return "it takes the rest of its context";
      const key = element.propertyName ?? element.name;
      if (!ts.isIdentifier(key) && !ts.isStringLiteral(key)) return "it takes a property of its context by a computed name";
      if (SKIPS.has(key.text)) return `it takes ${key.text} from its context`;
    }
    return null;
  }
  return ts.isIdentifier(context) ? contextSkips(fn, context.text, functions) : "its context is not a name";
}

/** The first `return` in `fn`'s own body (not a function it defines) that runs on a condition, or null. */
function conditionalReturn(fn) {
  let found = null;
  const visit = (node, conditional) => {
    if (found !== null || (ts.isFunctionLike(node) && node !== fn)) return;
    if (ts.isReturnStatement(node) && conditional) {
      found = node;
      return;
    }
    const inner = conditional || ts.isIfStatement(node) || ts.isConditionalExpression(node) ||
      ts.isSwitchStatement(node) || ts.isCatchClause(node) || ts.isIterationStatement(node, false) ||
      (ts.isBinaryExpression(node) && CONDITIONAL_OPERATORS.has(node.operatorToken.kind));
    ts.forEachChild(node, (child) => visit(child, inner));
  };
  if (fn.body !== undefined) ts.forEachChild(fn.body, (child) => visit(child, false));
  return found;
}

/**
 * The options a registration passes: the names its options object sets, and
 * why they cannot all be read, or null. An argument after the title is the
 * function, a number (vitest's timeout) or an options object written out, and
 * options held anywhere else are not read.
 */
function optionsOf(args, functions) {
  const names = [];
  for (const arg of args.slice(1)) {
    if (functionOf(arg, functions) !== undefined || ts.isNumericLiteral(arg)) continue;
    if (!ts.isObjectLiteralExpression(arg)) {
      return { names, unread: `its argument at line ${lineOf(arg)} is neither a function this file writes nor options written in the registration` };
    }
    for (const p of arg.properties) {
      if (ts.isSpreadAssignment(p) || p.name === undefined || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
        return { names, unread: `its options are not written out (line ${lineOf(p)})` };
      }
      names.push(p.name.text);
    }
  }
  return { names, unread: null };
}

/**
 * Every test a file registers, as `{ title, line, unrun }`.
 *
 * `title` is the titles of the groups around the test and its own, joined
 * with " > " as node:test and vitest report them, or null when one of them is
 * not written as a string. `unrun` says why the test may not run, or may end
 * without failing, or is null when it runs to its end. A test registered in a
 * loop, or once per case of a list, is listed once, and is not one that runs:
 * it may be registered any number of times, or none.
 *
 * @param {string} path  repository-relative; a `.ts` file is read as TypeScript
 * @param {string} text
 * @returns {{title: string | null, line: number, unrun: string | null}[]}
 */
export function testsIn(path, text) {
  const kind = /\.[cm]?ts$/.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
  const bound = registeringNames(source);
  const functions = topLevelFunctions(source);
  const out = [];
  let only = null;
  let hook = null;
  const walk = (node, groups, condition) => {
    const hooked = ts.isCallExpression(node) ? hookOf(node, bound) : null;
    if (hooked !== null) {
      hook ??= hookReason(node, hooked, functions);
      return;
    }
    if (ts.isCallExpression(node)) {
      const reg = registration(node, bound);
      if (reg !== null) {
        const own = literal(node.arguments[0]);
        const titles = [...groups.map((g) => g.title), own];
        const title = titles.includes(null) ? null : titles.join(" > ");
        const fn = node.arguments.slice(1).map((a) => functionOf(a, functions)).find((f) => f !== undefined);
        const modifiers = reg.modifiers.filter((m) => NOT_RUN.has(m));
        const options = optionsOf(node.arguments, functions);
        const set = options.names.filter((n) => NOT_RUN.has(n));
        if (reg.modifiers.includes("only") || options.names.includes("only")) only ??= lineOf(node);
        const perCase = reg.modifiers.find((m) => PER_CASE.has(m));
        const unrun =
          condition ??
          groups.find((g) => g.unrun !== null)?.unrun ??
          (modifiers.length > 0 ? `it is registered with .${modifiers.join(", .")}` : null) ??
          options.unread ??
          (set.length > 0 ? `its options set ${set.join(", ")}` : null) ??
          (perCase !== undefined ? `it is registered once per case of a list (.${perCase}), which may hold none` : null);
        if (GROUPS.has(reg.fn)) {
          const early = fn === undefined ? null : conditionalReturn(fn);
          const group = {
            title: own,
            unrun: unrun ??
              (fn === undefined ? "its group's function is not one this file writes" : null) ??
              (early !== null ? `its group returns on a condition at line ${lineOf(early)}` : null),
          };
          if (fn !== undefined) ts.forEachChild(fn.body, (child) => walk(child, [...groups, group], null));
          return;
        }
        out.push({ title, line: lineOf(node), unrun: unrun ?? bodyExits(fn, functions) });
        return;
      }
    }
    // A registration on a condition, in a loop, or inside a function the file
    // calls runs only when, and as often as, that code does.
    let inner = condition;
    if (inner === null) {
      if (ts.isIfStatement(node) || ts.isConditionalExpression(node) || ts.isSwitchStatement(node) || ts.isCatchClause(node) ||
          (ts.isBinaryExpression(node) && CONDITIONAL_OPERATORS.has(node.operatorToken.kind))) {
        inner = `it is registered on a condition at line ${lineOf(node)}`;
      } else if (ts.isIterationStatement(node, false)) {
        inner = `it is registered in a loop at line ${lineOf(node)}, which may register it any number of times, or none`;
      } else if (ts.isFunctionLike(node)) {
        inner = `it is registered inside a function at line ${lineOf(node)}`;
      }
    }
    ts.forEachChild(node, (child) => walk(child, groups, inner));
  };
  ts.forEachChild(source, (child) => walk(child, [], null));
  // `.only` keeps every other test in its file from running (vitest, and
  // node:test under --test-only), and a hook that skips skips what it runs for.
  const fileWide = hook ?? (only !== null ? `the file registers a test with .only at line ${only}, which keeps the others from running` : null);
  return out.map((t) => (t.unrun === null && fileWide !== null ? { ...t, unrun: fileWide } : t));
}

/** Why a hook may keep the tests it runs for from running, or null. */
function hookReason(call, name, functions) {
  const at = lineOf(call);
  if (WRAPS.has(name)) return `${name} at line ${at} is handed it to run, and may not run it`;
  const fn = functionOf(call.arguments[0], functions);
  const reason = fn === undefined ? "its function is not one this file writes" : contextReason(fn, 0, functions);
  return reason === null ? null : `a hook at line ${at} may skip it: ${reason}`;
}

/**
 * Why a test's body may end it without failing, or null: its function is not
 * one this file writes, it returns on a condition, or it may skip itself
 * through its context.
 */
function bodyExits(fn, functions) {
  if (fn === undefined) return "its function is not one this file writes";
  const early = conditionalReturn(fn);
  if (early !== null) return `it returns on a condition at line ${lineOf(early)}`;
  return contextReason(fn, 0, functions);
}
