// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/lib/scripts.mjs: which files a rail reads as scripts, and how the
// parser reads each one, by its ending.

import { strict as assert } from "node:assert";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { SCRIPT_PATHSPECS, codeText, isScript, parseScript, scriptKind, trackedScripts } from "../lib/scripts.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The kind of the expression the first declaration of `text` is given. */
const initializerKind = (path, text) =>
  ts.SyntaxKind[parseScript(path, text).statements[0].declarationList.declarations[0].initializer.kind];

test("each ending is read as the language it names", () => {
  const kinds = { ".js": "JS", ".mjs": "JS", ".cjs": "JS", ".jsx": "JSX", ".ts": "TS", ".mts": "TS", ".cts": "TS", ".tsx": "TSX" };
  assert.deepEqual(
    SCRIPT_PATHSPECS.map((spec) => spec.slice(1)).sort(),
    Object.keys(kinds).sort(),
    "each ending a script is listed by is stated here with the kind it is read as",
  );
  for (const [ending, kind] of Object.entries(kinds)) assert.equal(scriptKind(`a${ending}`), ts.ScriptKind[kind], ending);
  // A declaration file is TypeScript.
  for (const path of ["a.d.ts", "a.d.mts", "a.d.cts"]) assert.equal(scriptKind(path), ts.ScriptKind.TS, path);

  // What the two TypeScript kinds tell apart: `<x>` is a type assertion in
  // TypeScript, and an element in TypeScript with JSX.
  assert.equal(initializerKind("a.ts", "const n = <number>x;"), "TypeAssertionExpression");
  assert.equal(initializerKind("a.tsx", "const e = <b>{x as string}</b>;"), "JsxElement");
});

test("a file of any other ending is refused, not read as JavaScript", () => {
  for (const path of ["package.json", "cluster.toml", "dev/git-hooks/pre-push", "a.sh", "a.ts.bak"]) {
    assert.equal(isScript(path), false, path);
    assert.throws(() => scriptKind(path), /is not a script: a script's name ends in \.js, \.mjs/, path);
  }
  for (const path of ["a.mjs", "a.d.ts", "src/index.ts"]) assert.equal(isScript(path), true, path);
});

test("the tracked scripts are the tree's files of those endings, and each has a kind", () => {
  const scripts = trackedScripts(ROOT);
  for (const path of ["lint/lib/scripts.mjs", "src/index.ts", "cli/lib/cluster/toml-to-cluster.d.mts", "vitest.config.ts"]) {
    assert.ok(scripts.includes(path), `${path} is listed`);
  }
  assert.ok(!scripts.includes("package.json") && !scripts.includes("dev/git-hooks/pre-push"), "only scripts are listed");
  for (const path of scripts) scriptKind(path);
});

test("codeText keeps each token and each line's end, and blanks the rest", () => {
  const text = 'const a = "x"; // b\n/* c\n */ let d = `e${f}`;\n';
  const code = codeText("cli/lib/harness/launch.mjs", text);
  assert.equal(code.length, text.length);
  assert.deepEqual(code.split("\n").map((line) => line.trimEnd()), ['const a = "x";', "", "    let d = `e${f}`;", ""]);
});
