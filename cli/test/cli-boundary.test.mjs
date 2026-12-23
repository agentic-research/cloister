// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What ships is cli/ and bin/, and it stands on its own: it imports nothing
// from lint/, gen/, dev/ or tools/, and the operator's tasks run it and no
// script beside it.
//
// What ships is each script git tracks under bin/ and cli/, whatever its
// ending, but the tests in cli/test (`productScripts`). Each is read with
// TypeScript's parser: its imports (lint/lib/script-imports.mjs), its calls,
// and its code with the comments blanked (`codeText`, lint/lib/scripts.mjs).
// The rule is over the files a module names, so it holds only while each is
// named where a reader finds it: a module that loads code by a value it
// computes is refused, whatever the value. Two did, each
// `import(resolve(root, "gen/…"))`, and a pattern over the text read neither
// as an import of gen/.

import { moduleName, readImports } from "../../lint/lib/script-imports.mjs";
import { codeText, parseScript, trackedScripts } from "../../lint/lib/scripts.mjs";
import { taskGraph } from "../../lint/lib/taskfiles.mjs";
import { repository } from "../../lint/test/fixtures/repository.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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

/**
 * The product's scripts, relative to `root`: each one git tracks under bin/
 * and cli/, whatever its ending, but cli/test's. Those are the tests for
 * cli/, not product modules: a test may spawn Task or import a generator, and
 * the rails below are about what ships.
 */
function productScripts(root = ROOT) {
  return trackedScripts(root).filter(
    (file) => (file.startsWith("bin/") || file.startsWith("cli/")) && !file.startsWith("cli/test/"),
  );
}

/** node:child_process's functions that start a program named by their first argument. */
const STARTS_BY_NAME = new Set(["spawn", "spawnSync", "execFile", "execFileSync"]);

/**
 * Each call in the script `name` that starts Task by its name: one of
 * STARTS_BY_NAME, called by that name or as a property, whose program is the
 * literal `task`. A comment or a string that only spells such a call is no
 * call.
 */
function startsTask(name, text) {
  const source = parseScript(name, text);
  const calls = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
      const [program] = node.arguments;
      if (ts.isIdentifier(callee) && STARTS_BY_NAME.has(callee.text) && program && ts.isStringLiteralLike(program) && program.text === "task") {
        calls.push(`${name}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: spawns task`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

test("operator Taskfile commands are aliases to the first-party CLI", () => {
  const graph = taskGraph(ROOT);
  const failures = [];
  for (const name of OPERATOR_TASKS) {
    const task = graph.get(name);
    if (!task) {
      failures.push(`${name}: no Taskfile declares it`);
      continue;
    }
    if (!task.cmds.some((cmd) => cmd.includes("bin/cloister.mjs"))) failures.push(`${name}: does not invoke bin/cloister.mjs`);
    if ([...task.cmds, ...task.status].some((cmd) => /\b(?:lint|gen|dev|tools)\//.test(cmd))) {
      failures.push(`${name}: invokes repository implementation code`);
    }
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

test("the product's scripts are the ones git tracks under bin/ and cli/, whatever their ending", (t) => {
  const root = repository(
    t,
    {
      "bin/cloister.mjs": "",
      "cli/index.mjs": "",
      "cli/lib/a.js": "",
      "cli/lib/b.cjs": "",
      "cli/lib/c.d.ts": "",
      "cli/lib/d.mts": "",
      "cli/lib/data.json": "{}",
      "cli/Taskfile.yml": "version: '3'\n",
      "cli/test/x.test.mjs": "",
      "cli/lib/scratch.mjs": "",
      "dev/x.mjs": "",
    },
    { untracked: ["cli/lib/scratch.mjs"] },
  );
  assert.deepEqual(productScripts(root).sort(), [
    "bin/cloister.mjs",
    "cli/index.mjs",
    "cli/lib/a.js",
    "cli/lib/b.cjs",
    "cli/lib/c.d.ts",
    "cli/lib/d.mts",
  ]);
  // The shipped tree's declaration files are read too.
  assert.ok(productScripts().includes("cli/lib/cluster/toml-to-cluster.d.mts"));
});

/** Each way a product script in the tree at `root` reaches outside what ships. */
function productProblems(root = ROOT) {
  return productScripts(root).flatMap((name) => {
    const text = readFileSync(resolve(root, name), "utf8");
    return [...importProblems(name, text), ...startsTask(name, text)];
  });
}

test("product modules do not import repository scripts or spawn Task", () => {
  assert.deepEqual(productProblems(), []);
  const files = productScripts();

  // The reader reads this tree: an import() of a written specifier, which is
  // how the CLI loads its generated schema, is one it finds, beside a
  // declaration's import.
  const schema = "cli/lib/cluster/cluster-schema.mjs";
  assert.ok(files.includes(schema), `${schema} is a product module`);
  assert.deepEqual(
    readImports(schema, readFileSync(resolve(ROOT, schema), "utf8")).specifiers,
    ["../../../src/manifest/schema-issues.ts", "../../../src/generated/cluster.zod.ts"],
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

test("each product script is read for both, whatever its ending, and a test is not", (t) => {
  const root = repository(t, {
    "bin/cloister.mjs": 'import "../cli/lib/a.mjs";\n',
    "cli/lib/a.mjs": 'import { x } from "../../gen/x.mjs";\n',
    "cli/lib/b.ts": 'spawnSync("task", ["lint"]);\n',
    "cli/test/c.test.mjs": 'import { x } from "../../gen/x.mjs";\nspawnSync("task");\n',
  });
  assert.deepEqual(productProblems(root), ["cli/lib/a.mjs: imports ../../gen/x.mjs", "cli/lib/b.ts:1: spawns task"]);
});

test("a call that starts Task by its name is refused, and what only spells one is not", () => {
  const refused = [
    'spawnSync("task", ["cluster:toml"]);',
    "child.spawn('task', { stdio: \"inherit\" });",
    "execFileSync(`task`, [\"lint\"]);",
    'await execFile(\n  "task",\n);',
    // A `/*` in a string opens no comment: two patterns over the text read
    // one here, and blanked the call up to the `*/` in the next string.
    'const dirs = "src/*"; spawnSync("task"); const end = "*/";',
  ];
  for (const line of refused) assert.deepEqual(startsTask("cli/lib/x.mjs", `${line}\n`), ["cli/lib/x.mjs:1: spawns task"], line);
  const read = [
    'spawnSync("git", ["ls-files"]);',
    '// spawnSync("task", ["cluster:toml"]);',
    '/* spawnSync("task") */ spawnSync("git");',
    'const help = \'run spawn("task") yourself\';',
    "spawnSync(task, []);",
    'tasks.spawn("tasks");',
  ];
  for (const line of read) assert.deepEqual(startsTask("cli/lib/x.mjs", `${line}\n`), [], line);
});

test("source-tree compatibility paths stay confined to named adapters", () => {
  const allowed = new Set([
    "cli/lib/dev/test-runner.mjs",
    "cli/lib/runtime/install-compatibility.mjs",
  ]);
  const offenders = [];
  for (const name of productScripts()) {
    const code = codeText(name, readFileSync(resolve(ROOT, name), "utf8"));
    if (code.includes("tools/harness-sandbox") && !allowed.has(name)) offenders.push(name);
  }
  assert.deepEqual(offenders, []);

  const client = "cli/lib/runtime/compatibility-client.mjs";
  assert.doesNotMatch(codeText(client, readFileSync(resolve(ROOT, client), "utf8")), /krunvm/);
  assert.ok(existsSync(resolve(ROOT, "cli/lib/runtime/install-compatibility.mjs")));
});
