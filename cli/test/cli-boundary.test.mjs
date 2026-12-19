// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What ships is cli/ and bin/, and it stands on its own: it imports nothing
// from lint/, gen/, dev/ or tools/, and the operator's tasks run it and no
// script beside it.
//
// A module's imports are read with TypeScript's parser
// (lint/lib/script-imports.mjs). The rule is over the files a module names,
// so it holds only while each is named where a reader finds it: a module
// that loads code by a value it computes is refused, whatever the value. Two
// did, each `import(resolve(root, "gen/…"))`, and a pattern over the text
// read neither as an import of gen/.

import { moduleName, readImports } from "../../lint/lib/script-imports.mjs";
import { readFlatTaskfiles } from "../../lint/lib/taskfiles.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const OPERATOR_TASKS = [
  "install",
  "uninstall",
  "dev:bootstrap",
  "dev",
  "init",
  "add",
  "inputs:pull",
  "cluster:toml",
  "cluster:emit",
  "cluster:resolve",
  "cluster:up",
  "cluster:down",
  "harness:dev",
  "harness:dev:setup",
  "runtime:plan",
  "runtime:build",
  "runtime:doctor",
  "runtime:run",
  "runtime:storage:init",
  "runtime:storage:status",
];

function taskBody(taskfile, name) {
  const lines = taskfile.split("\n");
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `Taskfile has no ${name} task`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    if (/^  [a-zA-Z0-9:_-]+:$/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

function withoutComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

// cli/test holds the tests for cli/. They are not product modules: a test may
// spawn Task or import a generator, and the rails below are about what ships.
const CLI_TESTS = resolve(ROOT, "cli/test");

function sourceFiles(directory) {
  const out = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (path === CLI_TESTS) continue;
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (entry.isFile() && entry.name.endsWith(".mjs")) out.push(path);
  }
  return out;
}

test("operator Taskfile commands are aliases to the first-party CLI", () => {
  const taskfile = readFlatTaskfiles(ROOT);
  const failures = [];
  for (const name of OPERATOR_TASKS) {
    const body = taskBody(taskfile, name);
    if (!body.includes("bin/cloister.mjs")) failures.push(`${name}: does not invoke bin/cloister.mjs`);
    if (/\b(?:lint|gen|dev|tools)\//.test(body)) failures.push(`${name}: invokes repository implementation code`);
  }
  assert.deepEqual(failures, []);
});

/** The repository's own directories of scripts, which the product imports nothing from. */
const REPOSITORY_SCRIPTS = ["lint", "gen", "dev", "tools"];

/**
 * The builtins that load or run code a value names, which no import states,
 * each with how. A product module imports none of them.
 */
const LOADS_BY_VALUE = Object.freeze({
  "node:module": "`createRequire` and `register` load a module by a specifier given at run time",
  "node:vm": "it runs code from text",
  "node:worker_threads": "a Worker starts from a path or from text given at run time",
});

/**
 * Each way the product module `name`, whose text is `text`, loads code from
 * outside what ships, or by a value no reader can follow.
 */
function importProblems(name, text) {
  const problems = [];
  const { specifiers, loaders } = readImports(name, text);
  for (const specifier of specifiers) {
    if (specifier.startsWith(".")) {
      // Resolved, not pattern-matched: cli/lib/dev is product code, the
      // top-level dev/ is not, and both are spelled `../dev/` from somewhere.
      const area = relative(ROOT, resolve(ROOT, dirname(name), specifier)).split(/[\\/]/)[0];
      if (REPOSITORY_SCRIPTS.includes(area)) problems.push(`${name}: imports ${specifier}`);
      continue;
    }
    const builtin = moduleName(specifier);
    if (builtin !== null && builtin in LOADS_BY_VALUE) {
      problems.push(`${name}: imports ${specifier}; ${LOADS_BY_VALUE[builtin]}, which this rail cannot read`);
    }
  }
  for (const loader of loaders) {
    problems.push(`${name}: ${loader}; write each import as a literal, so this rail reads what the module loads`);
  }
  return problems;
}

test("product modules do not import repository scripts or spawn Task", () => {
  const failures = [];
  const files = [...sourceFiles(resolve(ROOT, "bin")), ...sourceFiles(resolve(ROOT, "cli"))];
  for (const file of files) {
    const name = relative(ROOT, file);
    const text = readFileSync(file, "utf8");
    failures.push(...importProblems(name, text));
    if (/\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*["']task["']/.test(withoutComments(text))) {
      failures.push(`${name}: spawns task`);
    }
  }
  assert.deepEqual(failures, []);

  // The reader reads this tree: an import() of a written specifier, which is
  // how the CLI loads its generated schema, is one it finds.
  const schema = "cli/lib/cluster/cluster-schema.mjs";
  assert.ok(files.includes(resolve(ROOT, schema)), `${schema} is a product module`);
  assert.deepEqual(
    readImports(schema, readFileSync(resolve(ROOT, schema), "utf8")).specifiers,
    ["../../../src/generated/cluster.zod.ts"],
  );
});

test("an import the rail cannot follow is refused, and what only mentions one is not", () => {
  const refused = {
    'const { ensureBinary } = await import(resolve(root, "gen/fetch-schema-bridge.mjs"));':
      "cli/lib/x.mjs: import() of a computed specifier (cli/lib/x.mjs:1); write each import as a literal, so this rail reads what the module loads",
    "const m = require(path);":
      "cli/lib/x.mjs: require() of a computed specifier (cli/lib/x.mjs:1); write each import as a literal, so this rail reads what the module loads",
    'import { ensureBinary } from "../../gen/fetch-schema-bridge.mjs";': "cli/lib/x.mjs: imports ../../gen/fetch-schema-bridge.mjs",
    'const { main } = await import("../../dev/serve-local.mjs");': "cli/lib/x.mjs: imports ../../dev/serve-local.mjs",
    'export * from "../../lint/layers.mjs";': "cli/lib/x.mjs: imports ../../lint/layers.mjs",
    'import { createRequire } from "node:module";':
      "cli/lib/x.mjs: imports node:module; `createRequire` and `register` load a module by a specifier given at run time, which this rail cannot read",
    'import vm from "vm";': "cli/lib/x.mjs: imports vm; it runs code from text, which this rail cannot read",
  };
  for (const [line, problem] of Object.entries(refused)) {
    assert.deepEqual(importProblems("cli/lib/x.mjs", `${line}\n`), [problem], line);
  }
  const read = [
    // cli/lib/dev is product code, whatever it is spelled like from here.
    'import { startLocalRouter } from "./dev/router.mjs";',
    'const schema = await import("../../src/generated/cluster.zod.ts");',
    'import { parse } from "yaml";',
    'import { readFileSync } from "node:fs";',
    '// const { ensureBinary } = await import(resolve(root, "gen/fetch-schema-bridge.mjs"));',
    'const help = "run `node gen/bundle.mjs`, which imports ../../gen/x.mjs";',
    'const text = `import { x } from "../../gen/x.mjs";`;',
  ];
  for (const line of read) assert.deepEqual(importProblems("cli/lib/x.mjs", `${line}\n`), [], line);
});

test("source-tree compatibility paths stay confined to named adapters", () => {
  const allowed = new Set([
    "cli/lib/dev/test-runner.mjs",
    "cli/lib/runtime/install-compatibility.mjs",
  ]);
  const offenders = [];
  for (const file of sourceFiles(resolve(ROOT, "cli"))) {
    const name = relative(ROOT, file);
    const source = withoutComments(readFileSync(file, "utf8"));
    if (source.includes("tools/harness-sandbox") && !allowed.has(name)) offenders.push(name);
  }
  assert.deepEqual(offenders, []);

  const client = readFileSync(resolve(ROOT, "cli/lib/runtime/compatibility-client.mjs"), "utf8");
  assert.doesNotMatch(withoutComments(client), /krunvm/);
  assert.ok(existsSync(resolve(ROOT, "cli/lib/runtime/install-compatibility.mjs")));
});
