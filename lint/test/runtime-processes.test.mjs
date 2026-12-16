// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:runtime-processes (ADR-0063, cloister-17e502): the modules the runtime
// commands reach start a process only where PROCESS_STARTERS lists them, with
// their exit, and every list only shrinks.
//
// Run with: node --test lint/test/runtime-processes.test.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import {
  INERT,
  PROCESS_STARTERS,
  ROOT_HANDS,
  ROOT_VALUES,
  RUNTIME_GROUP,
  moduleName,
  readImports,
  runtimeProcessProblems,
} from "../runtime-processes.mjs";

function fixture(files, run) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-runtime-processes-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    execFileSync("git", ["add", "."], { cwd: dir });
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ROOT_TEXT = [
  'import { reader } from "./lib/reader.mjs";',
  "export async function main(argv, context = {}) {",
  "  const log = () => {};",
  '  const { main: runtimeMain } = await import("./commands/runtime.mjs");',
  "  return runtimeMain(argv, { ...context, log, reader });",
  "}",
  "",
].join("\n");

const TREE = {
  "cli/index.mjs": ROOT_TEXT,
  "cli/commands/runtime.mjs": 'import { readFileSync } from "node:fs";\nimport { start } from "../lib/start.mjs";\nexport function main() {}\n',
  "cli/lib/start.mjs": 'import { spawnSync } from "node:child_process";\nexport const start = () => spawnSync("x");\n',
  "cli/lib/reader.mjs": 'import { parse } from "yaml";\nexport const reader = parse;\n',
};

const LISTS = {
  starters: { "cli/lib/start.mjs": "It goes with the crate it runs (ADR-0084)." },
  inert: { "node:fs": "Reads files.", yaml: "Reads YAML." },
  hands: { reader: "cli/lib/reader.mjs" },
  values: { log: "The output." },
};

function problemsOf(files, lists = LISTS) {
  return fixture(files, (dir) => runtimeProcessProblems(dir, lists).problems);
}

test("the shipped tree starts a process only where PROCESS_STARTERS lists it, each with its exit", () => {
  const { problems, reached, held } = runtimeProcessProblems();
  assert.deepEqual(problems, []);
  assert.deepEqual([...held.keys()].sort(), Object.keys(PROCESS_STARTERS).sort());
  assert.ok(reached.has(RUNTIME_GROUP));
  for (const module of Object.values(ROOT_HANDS)) assert.ok(reached.has(module), module);
  assert.ok(Object.keys(INERT).length > 0 && Object.keys(ROOT_VALUES).length > 0);
});

test("a fixture that keeps to its lists passes", () => {
  fixture(TREE, (dir) => {
    const { problems, reached, held } = runtimeProcessProblems(dir, LISTS);
    assert.deepEqual(problems, []);
    assert.deepEqual([...reached].sort(), ["cli/commands/runtime.mjs", "cli/lib/reader.mjs", "cli/lib/start.mjs"]);
    assert.deepEqual([...held], [["cli/lib/start.mjs", ["imports node:child_process"]]]);
  });
});

test("a module that starts a process, reached through another, is refused until listed", () => {
  const problems = problemsOf({
    ...TREE,
    "cli/commands/runtime.mjs": 'import { start } from "../lib/start.mjs";\nimport { fork } from "../lib/fork.mjs";\nimport { readFileSync } from "node:fs";\n',
    "cli/lib/fork.mjs": 'import { helper } from "./helper.mjs";\nexport const fork = helper;\n',
    "cli/lib/helper.mjs": 'import cluster from "node:cluster";\nexport const helper = () => cluster.fork();\n',
  });
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /^cli\/lib\/helper\.mjs imports node:cluster, so the runtime commands could start a process PROCESS_STARTERS does not list\./);
});

test("a builtin or package INERT does not name is held, whatever it is", () => {
  for (const spec of ["child_process", "node:vm", "worker_threads", "node:module", "execa", "@scope/runner/sub"]) {
    const problems = problemsOf({ ...TREE, "cli/lib/reader.mjs": `import x from "${spec}";\nimport { parse } from "yaml";\nexport const reader = parse;\n` });
    assert.deepEqual(problems.length, 1, `${spec}: ${problems.join("\n")}`);
    assert.ok(problems[0].startsWith(`cli/lib/reader.mjs imports ${spec}, so the runtime commands could start a process`), problems[0]);
  }
});

test("code run by a value the module computes is held as starting a process", () => {
  const forms = {
    "const m = await import(name);": "import() of a computed specifier",
    "const m = require(name);": "require() of a computed specifier",
    "eval(text);": "eval",
    "const f = new Function(text);": "the Function constructor",
    'const cp = process.getBuiltinModule("node:child_process");': "process.getBuiltinModule",
    "const { getBuiltinModule: load } = globalThis.process;": "process.getBuiltinModule",
    'process.binding("spawn_sync");': "process.binding",
    'const run = process["binding"];': "process.binding",
    "const { binding } = process;": "process.binding",
    "process.dlopen(module, path);": "process.dlopen",
  };
  for (const [line, phrase] of Object.entries(forms)) {
    const problems = problemsOf({ ...TREE, "cli/lib/reader.mjs": `import { parse } from "yaml";\n${line}\nexport const reader = parse;\n` });
    assert.equal(problems.length, 1, `${line}: ${problems.join("\n")}`);
    assert.ok(problems[0].startsWith(`cli/lib/reader.mjs ${phrase} (cli/lib/reader.mjs:2), so`), `${line}: ${problems[0]}`);
  }
});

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

test("an entry no longer needed is refused, so each list only shrinks", () => {
  const quiet = { ...TREE, "cli/lib/start.mjs": "export const start = () => 0;\n" };
  assert.deepEqual(problemsOf(quiet), [
    "PROCESS_STARTERS lists cli/lib/start.mjs, which imports only tracked files and INERT's, and runs no code by a value it computes; remove it (the list only shrinks)",
  ]);
  const unreached = { ...TREE, "cli/commands/runtime.mjs": 'import { readFileSync } from "node:fs";\n' };
  assert.deepEqual(problemsOf(unreached), [
    "PROCESS_STARTERS lists cli/lib/start.mjs, which the runtime commands do not reach; remove it (the list only shrinks)",
  ]);
  assert.deepEqual(problemsOf(TREE, { ...LISTS, inert: { ...LISTS.inert, zod: "Checks values." } }), [
    "INERT lists zod, which no module the runtime commands reach imports; remove it",
  ]);
});

test("a listed starter names its exit", () => {
  assert.deepEqual(problemsOf(TREE, { ...LISTS, starters: { "cli/lib/start.mjs": "Starts a process." } }), [
    "PROCESS_STARTERS's entry for cli/lib/start.mjs names no exit: a bead, an issue in a named repository (repo#N) or an ADR",
  ]);
});

test("each name the root hands the group is listed, with the module it comes from", () => {
  const handing = (call) => ({ ...TREE, "cli/index.mjs": ROOT_TEXT.replace("{ ...context, log, reader }", () => call) });
  assert.deepEqual(problemsOf(handing("{ ...context, log }")), [
    "ROOT_HANDS names reader from cli/lib/reader.mjs, which cli/index.mjs does not hand cli/commands/runtime.mjs; remove it",
  ]);
  assert.deepEqual(problemsOf(handing("{ ...context, reader }")), [
    "ROOT_VALUES lists log, which cli/index.mjs does not make and hand cli/commands/runtime.mjs; remove it",
  ]);
  assert.deepEqual(problemsOf(handing("{ ...context, log, reader, env: log }"), { ...LISTS }), [
    "cli/index.mjs hands cli/commands/runtime.mjs env, a value it makes itself, which ROOT_VALUES does not list; list it with what it is",
  ]);
  assert.deepEqual(problemsOf(handing("{ ...context, log, reader, run: () => 0 }")), [
    "cli/index.mjs hands cli/commands/runtime.mjs run as run: () => 0, which this rail does not read; name a value",
  ]);
  assert.deepEqual(problemsOf(handing("{ ...context, ...log, log, reader }")), [
    "cli/index.mjs spreads log into what it hands cli/commands/runtime.mjs; name each value",
  ]);
});

test("a function the root hands from a module ROOT_HANDS does not name is refused, and the module is not read", () => {
  const problems = problemsOf({
    ...TREE,
    "cli/index.mjs": `import { runner } from "./lib/runner.mjs";\n${ROOT_TEXT.replace("{ ...context, log, reader }", () => "{ ...context, log, reader, runner }")}`,
    "cli/lib/runner.mjs": 'import { spawn } from "node:child_process";\nexport const runner = spawn;\n',
  });
  assert.deepEqual(problems, [
    "cli/index.mjs hands cli/commands/runtime.mjs runner from cli/lib/runner.mjs, which ROOT_HANDS does not name; add it, so the rail reads that module",
  ]);
  const listed = fixture({
    ...TREE,
    "cli/index.mjs": `import { runner } from "./lib/runner.mjs";\n${ROOT_TEXT.replace("{ ...context, log, reader }", () => "{ ...context, log, reader, runner }")}`,
    "cli/lib/runner.mjs": 'import { spawn } from "node:child_process";\nexport const runner = spawn;\n',
  }, (dir) => runtimeProcessProblems(dir, { ...LISTS, hands: { ...LISTS.hands, runner: "cli/lib/runner.mjs" } }).problems);
  assert.equal(listed.length, 1, listed.join("\n"));
  assert.match(listed[0], /^cli\/lib\/runner\.mjs imports node:child_process, so the runtime commands could start a process/);
});

test("the root itself imports nothing that could start a process", () => {
  const problems = problemsOf({ ...TREE, "cli/index.mjs": `import { execFileSync } from "node:child_process";\n${ROOT_TEXT}` });
  assert.deepEqual(problems, [
    "cli/index.mjs imports node:child_process: a value it makes and hands cli/commands/runtime.mjs could start a process. Make it in a module, and hand it through ROOT_HANDS",
  ]);
});
