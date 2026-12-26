// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The tests and groups a test file registers, read with TypeScript's own
// parser, and whether each test runs to its end.
//
// A rail that cites a test as evidence has to know the citation names a test
// that runs. A test can fail to run in ways its title does not show: it is
// registered with `.skip`, `.todo` or `.skipIf`, its options set `skip`, a
// group around it is skipped, another test in its file is registered with
// `.only`, it is registered only on a condition, or from a list that may hold
// no case, or its body (or a hook) skips it or returns early when something is
// missing. Each of those reports as a pass or a skip, never as a failure, so a
// test that does not run reads as one that does.
//
// What this reads is exact: a call of `test`, `it`, `describe` or `suite`, or of
// a hook, imported from `node:test` or `vitest`. Where a registration or a body
// is written in a way this reader does not follow (options held in a variable, a
// context handed to a function it finds declared in no module the file imports
// by a path, a context used other than by its properties, code around the
// registration that may not reach it), the test is reported as one that may not
// run, never as one that does.
//
// A list a file registers tests from is read as it is written. One it computes
// may be empty, and code that empties a written one before the file registers
// from it is not seen.

import { posix } from "node:path";
import ts from "typescript";

import { parseScript } from "./scripts.mjs";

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
// A modifier that registers a test once per case of a list, and which of the
// function's parameters is the test's context: `.each` hands it none.
const PER_CASE = new Map([["each", null], ["for", 1]]);
// The functions of `Object` that make a list, or an object, of as many entries
// as the object they are given.
const KEPT_BY_OBJECT = new Set(["entries", "keys", "values", "freeze"]);
const SKIPS = new Set(["skip", "todo"]);
// What runs the registration it holds each time it runs itself. A `for…of` runs
// one as often as its list has a case, and any other code may not reach one.
const REACHES = new Set([ts.SyntaxKind.ExpressionStatement, ts.SyntaxKind.Block, ts.SyntaxKind.AwaitExpression]);

function lineOf(node) {
  return node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
}

const isFunction = (node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node);

/**
 * The module at `path`: the function or the constant a name in it stands for,
 * found with TypeScript's checker, which says which declaration a name names.
 *
 * The checker is given the one file and follows no import. A name the file
 * imports by a path is looked up in the module at that path, under the name it
 * is exported by, and so on from there. `read` gives the text of the file at a
 * path of the repository's, or null.
 */
function moduleOf(path, text, read) {
  const source = parseScript(path, text);
  const checker = ts.createProgram({
    rootNames: [path],
    options: { noLib: true, noResolve: true, allowJs: true, target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext },
    host: {
      getSourceFile: (name) => (name === path ? source : undefined),
      getDefaultLibFileName: () => "",
      getCurrentDirectory: () => "",
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
      fileExists: (name) => name === path,
      readFile: () => undefined,
      writeFile: () => {},
    },
  }).getTypeChecker();

  /** What the module a declaration imports from, or exports from, by a path exports as `name`. */
  const across = (specifier, name) => {
    if (!/^\.\.?\//.test(specifier.text)) return undefined;
    const at = posix.join(posix.dirname(path), specifier.text);
    const found = read(at);
    return found === null ? undefined : moduleOf(at, found, read).exported(name);
  };
  /**
   * What a symbol is, `{ is, module }`: a function its module declares, or what
   * a `const` of its module's is written as. Undefined for any other: a
   * parameter, a variable that may be given another value, a name a pattern or
   * a loop binds, or one imported from a package.
   */
  const follow = (symbol) => {
    const declaration = symbol?.declarations?.find((d) => !ts.isFunctionDeclaration(d) || d.body !== undefined);
    if (declaration === undefined) return undefined;
    if (ts.isImportSpecifier(declaration)) {
      return across(declaration.parent.parent.parent.moduleSpecifier, (declaration.propertyName ?? declaration.name).text);
    }
    if (ts.isExportSpecifier(declaration)) {
      const from = declaration.parent.parent.moduleSpecifier;
      return from === undefined
        ? follow(checker.getExportSpecifierLocalTargetSymbol(declaration))
        : across(from, (declaration.propertyName ?? declaration.name).text);
    }
    if (ts.isFunctionDeclaration(declaration)) return { is: declaration, module };
    if (!ts.isVariableDeclaration(declaration) || declaration.initializer === undefined) return undefined;
    return (declaration.parent.flags & ts.NodeFlags.Const) === 0 ? undefined : { is: declaration.initializer, module };
  };
  const module = {
    path,
    source,
    named: (identifier) => follow(checker.getSymbolAtLocation(identifier)),
    exported: (name) => follow(checker.getSymbolAtLocation(source)?.exports?.get(ts.escapeLeadingUnderscores(name))),
    /**
     * What an identifier is of a runner's module, `{ runner, name }`, or
     * undefined: the name it is exported by there, or `*` for the module itself.
     */
    ofRunner(identifier) {
      const declaration = checker.getSymbolAtLocation(identifier)?.declarations?.[0];
      if (declaration === undefined) return undefined;
      // node:test's default export is test().
      const [name, clause] = ts.isImportClause(declaration) ? ["test", declaration]
        : ts.isNamespaceImport(declaration) ? ["*", declaration.parent]
        : ts.isImportSpecifier(declaration) ? [(declaration.propertyName ?? declaration.name).text, declaration.parent.parent]
        : [undefined, undefined];
      const runner = clause?.parent.moduleSpecifier.text;
      return RUNNERS.has(runner) ? { runner, name } : undefined;
    },
  };
  return module;
}

/** The function an argument is, with its module: written there, or named, when the reader finds it (`moduleOf`). */
function functionOf(arg, module) {
  if (arg === undefined) return undefined;
  if (isFunction(arg)) return { fn: arg, module };
  const found = ts.isIdentifier(arg) ? module.named(arg) : undefined;
  return found !== undefined && ts.isFunctionLike(found.is) ? { fn: found.is, module: found.module } : undefined;
}

/**
 * What a call registers, if it registers a test or a group: the function
 * (`test`, `it`, `describe` or `suite`), its runner, the modifiers on the way
 * to it, as in `it.skip(...)`, `it.each([...])(...)`, `test.skipIf(c)(...)` and
 * node:test's `test.describe(...)`, and the list a modifier registers it once
 * per case of, or null.
 */
function registration(call, module) {
  const members = [];
  let callee = call.expression;
  let base;
  let cases = null;
  for (;;) {
    if (ts.isCallExpression(callee) || ts.isTaggedTemplateExpression(callee)) {
      const to = ts.isCallExpression(callee) ? callee.expression : callee.tag;
      if (ts.isPropertyAccessExpression(to) && PER_CASE.has(to.name.text)) {
        cases = { by: to.name.text, list: ts.isCallExpression(callee) ? callee.arguments[0] : callee.template };
      }
      callee = to;
      continue;
    }
    if (ts.isNonNullExpression(callee) || ts.isParenthesizedExpression(callee)) {
      callee = callee.expression;
      continue;
    }
    if (ts.isPropertyAccessExpression(callee)) {
      const of = ts.isIdentifier(callee.expression) ? module.ofRunner(callee.expression) : undefined;
      if (of?.name === "*") {
        base = { runner: of.runner, name: callee.name.text };
        break;
      }
      members.unshift(callee.name.text);
      callee = callee.expression;
      continue;
    }
    if (ts.isIdentifier(callee)) base = module.ofRunner(callee);
    break;
  }
  if (base === undefined || !REGISTERS.has(base.name)) return null;
  let fn = base.name;
  const modifiers = [];
  for (const member of members) {
    if (REGISTERS.has(member)) fn = member;
    else if (MODIFIERS.has(member)) modifiers.push(member);
    else return null;
  }
  return { fn, runner: base.runner, modifiers, cases };
}

/**
 * The hook a call registers, or null: `beforeEach(...)`, or one read from what
 * a runner's module exports or from the module (`test.after(...)`).
 */
function hookOf(call, module) {
  const callee = call.expression;
  const member = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression);
  if (!member && !ts.isIdentifier(callee)) return null;
  const of = module.ofRunner(member ? callee.expression : callee);
  if (of === undefined) return null;
  const name = member ? callee.name.text : of.name;
  return HOOKS.has(name) ? name : null;
}

/**
 * A title as its file writes it: a string's text, or a template's, each
 * `${…}` in it as it is written. Null for a title written any other way.
 */
function written(node) {
  if (node === undefined) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (!ts.isTemplateExpression(node)) return null;
  return node.head.text + node.templateSpans.map((span) => `\${${span.expression.getText()}}${span.literal.text}`).join("");
}

/** `node` without the parentheses and types written around it. */
function bare(node) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

/**
 * Whether the list `node` writes, in `module`, holds a case whatever the file
 * runs on: an array or an object written with an entry that is no spread, what
 * `map` or a function of `KEPT_BY_OBJECT` makes of one, or the `const` that
 * names one. Any other list is one the file computes, which may be empty.
 */
function holdsACase(node, module) {
  const list = bare(node);
  if (ts.isArrayLiteralExpression(list)) return list.elements.some((e) => !ts.isSpreadElement(e) && !ts.isOmittedExpression(e));
  if (ts.isObjectLiteralExpression(list)) return list.properties.some((p) => !ts.isSpreadAssignment(p));
  if (ts.isIdentifier(list)) {
    const constant = module.named(list);
    return constant !== undefined && holdsACase(constant.is, constant.module);
  }
  if (!ts.isCallExpression(list) || !ts.isPropertyAccessExpression(list.expression)) return false;
  const { expression: of, name } = list.expression;
  if (name.text === "map") return holdsACase(of, module);
  return ts.isIdentifier(of) && of.text === "Object" && KEPT_BY_OBJECT.has(name.text) && list.arguments.length === 1 &&
    holdsACase(list.arguments[0], module);
}

/**
 * The first `continue` or `break` of the loop `loop` itself, which may pass a
 * case over, or null. One with a label leaves a labelled statement: one the loop
 * holds, or one around it, which is none of `REACHES`.
 */
function passesOver(loop) {
  let found = null;
  const visit = (node, breaks, continues) => {
    if (found !== null) return;
    if (((ts.isBreakStatement(node) && breaks) || (ts.isContinueStatement(node) && continues)) && node.label === undefined) {
      found = node;
      return;
    }
    const inner = ts.isIterationStatement(node, false);
    ts.forEachChild(node, (child) => visit(child, breaks && !inner && !ts.isSwitchStatement(node), continues && !inner));
  };
  visit(loop.statement, true, true);
  return found;
}

/**
 * Why `fn`, of `module`, may skip the test whose context it holds as `name`, or
 * null. Each use of the name is read: a property of it is read as itself
 * (`skip` and `todo` skip), and the name handed to a function the module finds
 * is read in that function, as the parameter it is handed to. Any other use
 * (handed to a function it does not find, aliased, destructured, spread,
 * indexed) is one this reader does not follow, and is reported.
 */
function contextSkips(fn, name, module, seen) {
  let reason = null;
  const visit = (node) => {
    if (reason !== null) return;
    if (ts.isIdentifier(node) && node.text === name && !isName(node)) {
      reason = contextUse(node, name, module, seen);
      return;
    }
    ts.forEachChild(node, visit);
  };
  if (fn.body !== undefined) visit(fn.body);
  return reason;
}

/** `reason`, which names a line of `found`'s module, with that module's path when it is not `module`. */
const placed = (reason, found, module) => (reason === null || found.module === module ? reason : `${reason} of ${found.module.path}`);

/** Whether an identifier is the name of a property read or written, or of a parameter, and so no use of what has that name. */
const isName = (node) =>
  (ts.isPropertyAccessExpression(node.parent) || ts.isPropertyAssignment(node.parent) || ts.isParameter(node.parent)) && node.parent.name === node;

/** Why one use of a context's name may skip its test, or null when it reads a property other than a skip. */
function contextUse(node, name, module, seen) {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
    return SKIPS.has(parent.name.text) ? `it reads ${name}.${parent.name.text} at line ${lineOf(parent)}` : null;
  }
  if (ts.isCallExpression(parent) && parent.arguments.includes(node)) {
    const handed = `it hands its context to ${parent.expression.getText()} at line ${lineOf(parent)}`;
    const at = parent.arguments.indexOf(node);
    const helper = functionOf(parent.expression, module);
    if (helper?.fn.parameters[at] === undefined || parent.arguments.slice(0, at).some(ts.isSpreadElement)) {
      return `${handed}, which this reader does not follow`;
    }
    const reason = placed(contextReason(helper.fn, at, helper.module, seen), helper, module);
    return reason === null || helper.module === module ? reason : `${handed}, where ${reason}`;
  }
  return `it uses its context at line ${lineOf(node)} in a way this reader does not follow`;
}

/**
 * The first `this` or `arguments` in a function, or null: node:test hands a
 * test its context by each, beside its parameter. An arrow function has neither.
 */
function besideParameters(fn) {
  let found = null;
  const visit = (node) => {
    if (found !== null) return;
    if (node.kind === ts.SyntaxKind.ThisKeyword || (ts.isIdentifier(node) && node.text === "arguments" && !isName(node))) found = node;
    else ts.forEachChild(node, visit);
  };
  if (!ts.isArrowFunction(fn)) visit(fn);
  return found;
}

/**
 * Why a function of `module` may skip the test whose context it is handed as its
 * argument at `index`, or null. `seen` is the parameters read on the way to it.
 */
function contextReason(fn, index, module, seen = new Set()) {
  const beside = besideParameters(fn);
  if (beside !== null) return `it uses ${beside.getText()} at line ${lineOf(beside)}, which may be its context`;
  const param = fn.parameters.find((p, at) => at === index || p.dotDotDotToken !== undefined);
  if (param === undefined || seen.has(param)) return null;
  seen.add(param);
  if (param.dotDotDotToken !== undefined) return "it takes its context in a rest parameter";
  const context = param.name;
  if (ts.isObjectBindingPattern(context)) {
    for (const element of context.elements) {
      if (element.dotDotDotToken !== undefined) return "it takes the rest of its context";
      const key = element.propertyName ?? element.name;
      if (!ts.isIdentifier(key) && !ts.isStringLiteral(key)) return "it takes a property of its context by a computed name";
      if (SKIPS.has(key.text)) return `it takes ${key.text} from its context`;
    }
    return null;
  }
  return ts.isIdentifier(context) ? contextSkips(fn, context.text, module, seen) : "its context is not a name";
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
    const inner = conditional || ts.isIfStatement(node) || ts.isSwitchStatement(node) || ts.isCatchClause(node) ||
      ts.isIterationStatement(node, false);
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
function optionsOf(args, module) {
  const names = [];
  for (const arg of args.slice(1)) {
    if (functionOf(arg, module) !== undefined || ts.isNumericLiteral(arg)) continue;
    if (!ts.isObjectLiteralExpression(arg)) {
      return { names, unread: `its argument at line ${lineOf(arg)} is neither a function this reader finds nor options written in the registration` };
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
 * Every test and group a file registers, in the order it writes them.
 *
 * `titles` is the titles of the groups around it and its own, each as the file
 * writes it (`written`). `unrun` is null for a test that runs to its end, and
 * for a group that holds a test and whose every test does; else it says why one
 * may not run, or may end without failing.
 *
 * A test the file registers in a loop, or once per case of a list, is listed
 * once, and runs where the list holds a case as written (`holdsACase`). vitest
 * fails a group that registers no test, where node:test passes one, so a test
 * that is all a group of vitest's registers runs too, and a group of vitest's
 * holds a test whatever its lists hold.
 *
 * @typedef {{kind: "test" | "group", titles: (string | null)[], line: number, unrun: string | null}} Registration
 *
 * @param {string} path  repository-relative; a `.ts` file is read as TypeScript
 * @param {string} text
 * @param {(path: string) => string | null} [read]  the text of the module a test file imports by a path, or null
 * @returns {Registration[]}
 */
export function registrationsIn(path, text, read = () => null) {
  const module = moduleOf(path, text, read);
  const out = [];
  let only = null;
  let hook = null;
  // `stopped` is why code around the registration may not reach it, and `none`
  // why it may have no case to register.
  const walk = (node, group, stopped, none) => {
    const hooked = ts.isCallExpression(node) ? hookOf(node, module) : null;
    if (hooked !== null) {
      hook ??= hookReason(node, hooked, module);
      return;
    }
    const reg = ts.isCallExpression(node) ? registration(node, module) : null;
    if (reg !== null) {
      const found = node.arguments.slice(1).map((a) => functionOf(a, module)).find((f) => f !== undefined);
      const modifiers = reg.modifiers.filter((m) => NOT_RUN.has(m));
      const options = optionsOf(node.arguments, module);
      const set = options.names.filter((n) => NOT_RUN.has(n));
      if (reg.modifiers.includes("only") || options.names.includes("only")) only ??= lineOf(node);
      const kind = GROUPS.has(reg.fn) ? "group" : "test";
      const held = {
        kind,
        titles: [...(group?.titles ?? []), written(node.arguments[0])],
        line: lineOf(node),
        group,
        runner: reg.runner,
        registers: 0,
        stopped: stopped ??
          (modifiers.length > 0 ? `it is registered with .${modifiers.join(", .")}` : null) ??
          options.unread ??
          (set.length > 0 ? `its options set ${set.join(", ")}` : null) ??
          (kind === "group" ? groupExits(found?.fn, node) : bodyExits(found, reg.cases === null ? 0 : PER_CASE.get(reg.cases.by), module)),
        none: none ??
          (reg.cases !== null && !holdsACase(reg.cases.list, module)
            ? `it is registered once per case of a list the file computes (.${reg.cases.by}), which may hold none`
            : null),
        tests: [],
      };
      if (group !== null) group.registers += 1;
      out.push(held);
      if (kind === "group") {
        if (found?.fn.parent === node) walk(found.fn.body, held, null, null);
      } else {
        for (let holder = group; holder !== null; holder = holder.group) holder.tests.push(held);
      }
      return;
    }
    let unreached = stopped;
    let empty = none;
    if (ts.isForOfStatement(node)) {
      const passed = passesOver(node);
      if (passed !== null) unreached ??= `it is registered in a loop at line ${lineOf(node)}, which may pass its case over at line ${lineOf(passed)}`;
      if (!holdsACase(node.expression, module)) {
        empty ??= `it is registered in a loop at line ${lineOf(node)} over a list the file computes, which may hold none`;
      }
    } else if (!REACHES.has(node.kind)) {
      unreached ??= `it is registered within code at line ${lineOf(node)} that may not reach it`;
    }
    ts.forEachChild(node, (child) => walk(child, group, unreached, empty));
  };
  ts.forEachChild(module.source, (child) => walk(child, null, null, null));
  // `.only` keeps every other test in its file from running (vitest, and
  // node:test under --test-only), and a hook that skips skips what it runs for.
  const fileWide = hook ?? (only !== null ? `the file registers a test with .only at line ${only}, which keeps the others from running` : null);
  const stoppedBy = (held) => (held === null ? fileWide : held.stopped ?? stoppedBy(held.group));
  const emptyBy = (held) => {
    if (held === null) return null;
    const failsEmpty = held.runner === "vitest" && held.group !== null && held.group.registers === 1;
    return (failsEmpty ? null : held.none) ?? emptyBy(held.group);
  };
  const unrunOf = (held) => {
    const own = stoppedBy(held) ?? emptyBy(held);
    if (own !== null || held.kind === "test") return own;
    if (held.tests.length === 0) return "it holds no test";
    const stopped = held.tests.find((t) => stoppedBy(t) !== null);
    if (stopped !== undefined) return `the test at line ${stopped.line} in it: ${stoppedBy(stopped)}`;
    const empty = held.runner === "vitest" ? null : held.tests.every((t) => emptyBy(t) !== null);
    return empty ? `each of its tests may hold no case: the one at line ${held.tests[0].line}, ${emptyBy(held.tests[0])}` : null;
  };
  return out.map((held) => ({ kind: held.kind, titles: held.titles, line: held.line, unrun: unrunOf(held) }));
}

/** Why a hook may keep the tests it runs for from running, or null. */
function hookReason(call, name, module) {
  const at = lineOf(call);
  if (WRAPS.has(name)) return `${name} at line ${at} is handed it to run, and may not run it`;
  const found = functionOf(call.arguments[0], module);
  const reason = found === undefined
    ? "its function is not one this reader finds"
    : placed(contextReason(found.fn, 0, found.module), found, module);
  return reason === null ? null : `a hook at line ${at} may skip it: ${reason}`;
}

/** Why a group may not register what its function writes, or null: the function is not written in the registration, or it returns on a condition. */
function groupExits(fn, call) {
  if (fn?.parent !== call) return "its group's function is not written in the registration";
  const early = conditionalReturn(fn);
  return early === null ? null : `its group returns on a condition at line ${lineOf(early)}`;
}

/**
 * Why a test's body may end it without failing, or null: its function is not
 * one this reader finds, it returns on a condition, or it may skip itself
 * through its context, the parameter at `index`, or null when it is handed none.
 */
function bodyExits(found, index, module) {
  if (found === undefined) return "its function is not one this reader finds";
  const early = conditionalReturn(found.fn);
  if (early !== null) return placed(`it returns on a condition at line ${lineOf(early)}`, found, module);
  return index === null ? null : placed(contextReason(found.fn, index, found.module), found, module);
}
