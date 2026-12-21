// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Every "was this module started as a script" decision goes through
// cli/lib/started-as-script.mjs, which asks Node (`import.meta.main`). A
// module that compares `process.argv[1]` with its own path does nothing when
// started by a path holding a space, or through a symbolic link, and runs its
// main from inside a bundle, where every module shares the bundle's path
// (gen/bundle.mjs).

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import { parseScript, trackedScripts } from "../../lint/lib/scripts.mjs";
import { startedAsScript } from "../lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HELPER = "cli/lib/started-as-script.mjs";
// The helper reads what Node says, and its test calls it with what it is given.
const READERS = new Set([HELPER, "cli/test/started-as-script.test.mjs"]);

/** `process`, as a module reads it without importing it. */
const isProcess = (node) =>
  (ts.isIdentifier(node) && node.text === "process") ||
  (ts.isPropertyAccessExpression(node) && node.name.text === "process" &&
    ts.isIdentifier(node.expression) && node.expression.text === "globalThis");

const isImportMeta = (node) =>
  ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword && node.name.text === "meta";

/** The member a property access, or an element access by a literal, names; or null. */
const memberName = (node) =>
  ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text
      : null;

const member = (node, name, of) => memberName(node) === name && of(node.expression);
const isArgv = (node) => member(node, "argv", isProcess);
const isOne = (node) => node !== undefined && ts.isNumericLiteral(node) && node.text === "1";

/**
 * Each place a script decides for itself whether node was started with it,
 * read with TypeScript's parser: a read of `process.argv[1]`, the path node
 * was given (`process.argv[1]`, `process.argv.at(1)`, or a pattern that binds
 * its second element); a read of what Node says, `import.meta.main`, or of
 * CommonJS's `require.main` or `process.mainModule`; and a call of the
 * helper with anything but the caller's own `import.meta`. A value read into
 * a variable is not followed.
 *
 * @returns {string[]} each as `line: what`
 */
export function selfDecisions(path, text) {
  const source = parseScript(path, text);
  const out = [];
  const at = (node, what) => out.push(`${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${what}`);
  const visit = (node) => {
    if (ts.isElementAccessExpression(node) && isArgv(node.expression) && isOne(node.argumentExpression)) {
      at(node, "reads process.argv[1]");
    } else if (ts.isCallExpression(node) && member(node.expression, "at", isArgv) && isOne(node.arguments[0])) {
      at(node, "reads process.argv.at(1)");
    } else if (ts.isVariableDeclaration(node) && node.initializer && ts.isArrayBindingPattern(node.name) &&
      isArgv(node.initializer) && node.name.elements[1] !== undefined && !ts.isOmittedExpression(node.name.elements[1])) {
      at(node, "binds process.argv's second element");
    } else if (member(node, "main", isImportMeta)) {
      at(node, "reads import.meta.main");
    } else if (ts.isVariableDeclaration(node) && node.initializer && isImportMeta(node.initializer) &&
      ts.isObjectBindingPattern(node.name) && node.name.elements.some((e) => (e.propertyName ?? e.name).getText(source) === "main")) {
      at(node, "binds import.meta.main");
    } else if (member(node, "main", (n) => ts.isIdentifier(n) && n.text === "require")) {
      at(node, "reads require.main");
    } else if (member(node, "mainModule", isProcess)) {
      at(node, "reads process.mainModule");
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "startedAsScript" &&
      !(node.arguments.length === 1 && isImportMeta(node.arguments[0]))) {
      at(node, "calls startedAsScript with something other than its own import.meta");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

test("no tracked script decides for itself whether node was started with it", () => {
  const scripts = trackedScripts(ROOT);
  assert.ok(scripts.includes("dev/tree-stamp.mjs") && scripts.includes("src/harness-shim/index.ts"), "the tree was read");
  const offenders = scripts
    .filter((file) => !READERS.has(file))
    .flatMap((file) => selfDecisions(file, readFileSync(resolve(ROOT, file), "utf8")).map((found) => `${file}:${found}`));
  assert.deepEqual(offenders, [], `ask startedAsScript(import.meta) instead (${HELPER})`);

  // A script that is also a library asks the helper. How many there are
  // changes as commands move behind the CLI's one entry, so this asks for the
  // one whose main not running made Task skip the slow checks.
  const stamp = parseScript("dev/tree-stamp.mjs", readFileSync(resolve(ROOT, "dev/tree-stamp.mjs"), "utf8"));
  let asks = false;
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "startedAsScript") asks = true;
    ts.forEachChild(node, visit);
  };
  visit(stamp);
  assert.ok(asks, "dev/tree-stamp.mjs asks the helper");
});

test("each way of writing the decision is read, in code and not in text", () => {
  const found = (text, path = "a.mjs") => selfDecisions(path, text).map((line) => line.replace(/^\d+: /, ""));
  assert.deepEqual(found([
    "if (import.meta.url === `file://${process.argv[1]}`) main();",
    "if (resolve(globalThis.process.argv[1]) === fileURLToPath(import.meta.url)) main();",
    "const script = process.argv.at(1);",
    "const [, entry] = process.argv;",
    "if (import.meta.main) main();",
    'if (import.meta["main"]) main();',
    "const { main: started } = import.meta;",
    "if (require.main === module) main();",
    "const first = process.mainModule;",
    "if (startedAsScript(import.meta.url)) main();",
  ].join("\n")), [
    "reads process.argv[1]",
    "reads process.argv[1]",
    "reads process.argv.at(1)",
    "binds process.argv's second element",
    "reads import.meta.main",
    "reads import.meta.main",
    "binds import.meta.main",
    "reads require.main",
    "reads process.mainModule",
    "calls startedAsScript with something other than its own import.meta",
  ]);
  assert.deepEqual(found("const n: number = process.argv[1].length;", "a.ts"), ["reads process.argv[1]"]);
  assert.deepEqual(found([
    "if (startedAsScript(import.meta)) main();",
    "const [node] = process.argv;",
    "const args = process.argv.slice(2);",
    "// process.argv[1] and import.meta.main, in a comment",
    'const text = "process.argv[1] in a string";',
    "const code = `const [root] = JSON.parse(process.argv[1]);`;",
  ].join("\n")), []);
});

/** Runs `node <args>` and returns what it printed, failing on anything else. */
function node(args) {
  const run = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 30_000 });
  assert.equal(run.error, undefined, `node ran: ${run.error?.message}`);
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

test("startedAsScript is true in the module node was started with, by any path, and false in one it imports", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "started as script #"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A space and a `#`, which a URL escapes, and a letter outside ASCII.
  const scripts = join(dir, "scripts é");
  mkdirSync(scripts);
  const probe = join(scripts, "probe %1.mjs");
  const helper = pathToFileURL(resolve(ROOT, HELPER)).href;
  writeFileSync(probe, `import { startedAsScript } from ${JSON.stringify(helper)};\nprocess.stdout.write(String(startedAsScript(import.meta)));\n`);
  const link = join(dir, "link");
  symlinkSync(scripts, link);

  assert.equal(node([probe]), "true", "started by its own path");
  assert.equal(node([join(link, "probe %1.mjs")]), "true", "started through a symbolic link");
  assert.equal(node(["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(probe).href)});`]), "false", "imported");
});

test("a bundle turns it off for every module, and a Node that does not say is refused", () => {
  globalThis.__CLOISTER_BUNDLE__ = true;
  try {
    assert.equal(startedAsScript({ url: import.meta.url, main: true }), false);
  } finally {
    delete globalThis.__CLOISTER_BUNDLE__;
  }
  assert.equal(startedAsScript({ url: import.meta.url, main: true }), true);
  assert.equal(startedAsScript({ url: import.meta.url, main: false }), false);
  assert.throws(() => startedAsScript({ url: "file:///x.mjs" }), /^Error: file:\/\/\/x\.mjs: this Node does not say whether it was started with this module \(import\.meta\.main/);
});
