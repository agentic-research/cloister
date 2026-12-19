// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/lib/script-imports.mjs: what a script loads, read with TypeScript's
// parser. lint:runtime-processes, cli/test/cli-boundary.test.mjs and
// cli/test/generated-typescript.test.mjs each hold a rule over what it
// returns, so what it reads is held here.
//
// Run with: node --test lint/test/script-imports.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import { moduleName, readImports } from "../lib/script-imports.mjs";

test("what a module imports is read by the parser: a literal import is followed, a type is not loaded", () => {
  assert.deepEqual(
    readImports("a.ts", [
      'import type { Options } from "execa";',
      'export type { Runner } from "execa";',
      'import { type Shape, z } from "zod";',
      'export * from "./b.ts";',
      'const c = await import("./c.mjs");',
      "const d = await import(`./d.mjs`);",
      "// import { spawn } from \"node:child_process\";",
      'const note = "require(name) and eval(text) in a string";',
      'const env = row.binding;',
      "",
    ].join("\n")),
    { specifiers: ["zod", "./b.ts", "./c.mjs", "./d.mjs"], loaders: [] },
  );
});

test("a builtin is named under node:, a package by its name, and a URL or a path by neither", () => {
  assert.equal(moduleName("fs"), "node:fs");
  assert.equal(moduleName("node:fs/promises"), "node:fs/promises");
  assert.equal(moduleName("node:test"), "node:test");
  assert.equal(moduleName("tsx/esm/api"), "tsx");
  assert.equal(moduleName("@scope/name/sub"), "@scope/name");
  assert.equal(moduleName("file:///tmp/x.mjs"), null);
  assert.equal(moduleName("/tmp/x.mjs"), null);
});

test("code a module runs by a value it computes is reported with its line, and a written specifier beside it is read", () => {
  const forms = {
    "const m = await import(name);": "import() of a computed specifier",
    'const m = await import(resolve(root, "gen/x.mjs"));': "import() of a computed specifier",
    "const m = await import(`./${name}.mjs`);": "import() of a computed specifier",
    "const m = require(name);": "require() of a computed specifier",
    "eval(text);": "eval",
    "const f = new Function(text);": "the Function constructor",
    'const cp = process.getBuiltinModule("node:child_process");': "process.getBuiltinModule",
    "const { binding } = process;": "process.binding",
    "process.dlopen(module, path);": "process.dlopen",
  };
  for (const [line, phrase] of Object.entries(forms)) {
    assert.deepEqual(
      readImports("cli/lib/x.mjs", `import { parse } from "yaml";\n${line}\nconst y = await import("./y.mjs");\n`),
      { specifiers: ["yaml", "./y.mjs"], loaders: [`${phrase} (cli/lib/x.mjs:2)`] },
      line,
    );
  }
});
