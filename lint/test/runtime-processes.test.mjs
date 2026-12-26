// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:runtime-processes (ADR-0063, cloister-17e502): the modules the runtime
// commands reach start a process only where PROCESS_STARTERS lists them, with
// their exit, and every list only shrinks. The modules the CLI runs connect to
// a unix socket only where SOCKET_MODULES lists them, and to LLO's in the one
// function that checks what it sends (ADR-0063 §1, amended 2026-12-21).
//
// Run with: node --test lint/test/runtime-processes.test.mjs

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { connect as http2Connect } from "node:http2";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { connect as tlsConnect } from "node:tls";

import { makeChannelDir } from "../../cli/lib/cluster/up.mjs";
import {
  INERT,
  PROCESS_STARTERS,
  ROOT_HANDS,
  ROOT_VALUES,
  RUNTIME_GROUP,
  SOCKET_BUILTINS,
  SOCKET_MODULES,
  railReport,
  runtimeProcessProblems,
  socketProblems,
} from "../runtime-processes.mjs";
import { repository } from "./fixtures/repository.mjs";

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

function problemsOf(t, files, lists = LISTS) {
  return runtimeProcessProblems(repository(t, files), lists).problems;
}

test("the shipped tree starts a process only where PROCESS_STARTERS lists it, each with its exit", () => {
  const { problems, reached, held } = runtimeProcessProblems();
  assert.deepEqual(problems, []);
  assert.deepEqual([...held.keys()].sort(), Object.keys(PROCESS_STARTERS).sort());
  assert.ok(reached.has(RUNTIME_GROUP));
  for (const module of Object.values(ROOT_HANDS)) assert.ok(reached.has(module), module);
  assert.ok(Object.keys(INERT).length > 0 && Object.keys(ROOT_VALUES).length > 0);
});

test("a fixture that keeps to its lists passes", (t) => {
  const { problems, reached, held } = runtimeProcessProblems(repository(t, TREE), LISTS);
  assert.deepEqual(problems, []);
  assert.deepEqual([...reached].sort(), ["cli/commands/runtime.mjs", "cli/lib/reader.mjs", "cli/lib/start.mjs"]);
  assert.deepEqual([...held], [["cli/lib/start.mjs", ["imports node:child_process"]]]);
});

test("a module that starts a process, reached through another, is refused until listed", (t) => {
  const problems = problemsOf(t, {
    ...TREE,
    "cli/commands/runtime.mjs": 'import { start } from "../lib/start.mjs";\nimport { fork } from "../lib/fork.mjs";\nimport { readFileSync } from "node:fs";\n',
    "cli/lib/fork.mjs": 'import { helper } from "./helper.mjs";\nexport const fork = helper;\n',
    "cli/lib/helper.mjs": 'import cluster from "node:cluster";\nexport const helper = () => cluster.fork();\n',
  });
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /^cli\/lib\/helper\.mjs imports node:cluster, so the runtime commands could start a process PROCESS_STARTERS does not list\./);
});

test("a builtin or package INERT does not name is held, whatever it is", (t) => {
  for (const spec of ["child_process", "node:vm", "worker_threads", "node:module", "execa", "@scope/runner/sub"]) {
    const problems = problemsOf(t, { ...TREE, "cli/lib/reader.mjs": `import x from "${spec}";\nimport { parse } from "yaml";\nexport const reader = parse;\n` });
    assert.deepEqual(problems.length, 1, `${spec}: ${problems.join("\n")}`);
    assert.ok(problems[0].startsWith(`cli/lib/reader.mjs imports ${spec}, so the runtime commands could start a process`), problems[0]);
  }
});

test("code run by a value the module computes is held as starting a process", (t) => {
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
    const problems = problemsOf(t, { ...TREE, "cli/lib/reader.mjs": `import { parse } from "yaml";\n${line}\nexport const reader = parse;\n` });
    assert.equal(problems.length, 1, `${line}: ${problems.join("\n")}`);
    assert.ok(problems[0].startsWith(`cli/lib/reader.mjs ${phrase} (cli/lib/reader.mjs:2), so`), `${line}: ${problems[0]}`);
  }
});

test("an entry no longer needed is refused, so each list only shrinks", (t) => {
  const quiet = { ...TREE, "cli/lib/start.mjs": "export const start = () => 0;\n" };
  assert.deepEqual(problemsOf(t, quiet), [
    "PROCESS_STARTERS lists cli/lib/start.mjs, which imports only tracked files and INERT's, and runs no code by a value it computes; remove it (the list only shrinks)",
  ]);
  const unreached = { ...TREE, "cli/commands/runtime.mjs": 'import { readFileSync } from "node:fs";\n' };
  assert.deepEqual(problemsOf(t, unreached), [
    "PROCESS_STARTERS lists cli/lib/start.mjs, which the runtime commands do not reach; remove it (the list only shrinks)",
  ]);
  assert.deepEqual(problemsOf(t, TREE, { ...LISTS, inert: { ...LISTS.inert, zod: "Checks values." } }), [
    "INERT lists zod, which no module the runtime commands reach imports; remove it",
  ]);
});

test("a listed starter names its exit", (t) => {
  assert.deepEqual(problemsOf(t, TREE, { ...LISTS, starters: { "cli/lib/start.mjs": "Starts a process." } }), [
    "PROCESS_STARTERS's entry for cli/lib/start.mjs names no exit: a bead, an issue in a named repository (repo#N) or an ADR",
  ]);
});

test("each name the root hands the group is listed, with the module it comes from", (t) => {
  const handing = (call) => ({ ...TREE, "cli/index.mjs": ROOT_TEXT.replace("{ ...context, log, reader }", () => call) });
  assert.deepEqual(problemsOf(t, handing("{ ...context, log }")), [
    "ROOT_HANDS names reader from cli/lib/reader.mjs, which cli/index.mjs does not hand cli/commands/runtime.mjs; remove it",
  ]);
  assert.deepEqual(problemsOf(t, handing("{ ...context, reader }")), [
    "ROOT_VALUES lists log, which cli/index.mjs does not make and hand cli/commands/runtime.mjs; remove it",
  ]);
  assert.deepEqual(problemsOf(t, handing("{ ...context, log, reader, env: log }"), { ...LISTS }), [
    "cli/index.mjs hands cli/commands/runtime.mjs env, a value it makes itself, which ROOT_VALUES does not list; list it with what it is",
  ]);
  assert.deepEqual(problemsOf(t, handing("{ ...context, log, reader, run: () => 0 }")), [
    "cli/index.mjs hands cli/commands/runtime.mjs run as run: () => 0, which this rail does not read; name a value",
  ]);
  assert.deepEqual(problemsOf(t, handing("{ ...context, ...log, log, reader }")), [
    "cli/index.mjs spreads log into what it hands cli/commands/runtime.mjs; name each value",
  ]);
});

test("a function the root hands from a module ROOT_HANDS does not name is refused, and the module is not read", (t) => {
  const problems = problemsOf(t, {
    ...TREE,
    "cli/index.mjs": `import { runner } from "./lib/runner.mjs";\n${ROOT_TEXT.replace("{ ...context, log, reader }", () => "{ ...context, log, reader, runner }")}`,
    "cli/lib/runner.mjs": 'import { spawn } from "node:child_process";\nexport const runner = spawn;\n',
  });
  assert.deepEqual(problems, [
    "cli/index.mjs hands cli/commands/runtime.mjs runner from cli/lib/runner.mjs, which ROOT_HANDS does not name; add it, so the rail reads that module",
  ]);
  const listed = problemsOf(t, {
    ...TREE,
    "cli/index.mjs": `import { runner } from "./lib/runner.mjs";\n${ROOT_TEXT.replace("{ ...context, log, reader }", () => "{ ...context, log, reader, runner }")}`,
    "cli/lib/runner.mjs": 'import { spawn } from "node:child_process";\nexport const runner = spawn;\n',
  }, { ...LISTS, hands: { ...LISTS.hands, runner: "cli/lib/runner.mjs" } });
  assert.equal(listed.length, 1, listed.join("\n"));
  assert.match(listed[0], /^cli\/lib\/runner\.mjs imports node:child_process, so the runtime commands could start a process/);
});

test("the root itself imports nothing that could start a process", (t) => {
  const problems = problemsOf(t, { ...TREE, "cli/index.mjs": `import { execFileSync } from "node:child_process";\n${ROOT_TEXT}` });
  assert.deepEqual(problems, [
    "cli/index.mjs imports node:child_process: a value it makes and hands cli/commands/runtime.mjs could start a process. Make it in a module, and hand it through ROOT_HANDS",
  ]);
});

test("an import that names no tracked file is refused", (t) => {
  assert.deepEqual(problemsOf(t, { ...TREE, "cli/lib/reader.mjs": 'import { parse } from "yaml";\nimport "./gone.mjs";\nexport const reader = parse;\n' }), [
    "cli/lib/reader.mjs imports cli/lib/gone.mjs, which is no tracked file",
  ]);
});

const CLI_TREE = {
  "bin/cloister.mjs": 'import { main } from "../cli/index.mjs";\nawait main();\n',
  "cli/index.mjs": 'export async function main() {\n  const { run } = await import("./commands/x.mjs");\n  return run();\n}\n',
  "cli/commands/x.mjs": 'import { send } from "../lib/client.mjs";\nexport const run = send;\n',
  "cli/lib/client.mjs": 'import { createConnection } from "node:net";\nexport const send = (path) => createConnection(path);\n',
  "cli/lib/unrun.mjs": 'import net from "node:net";\nexport default net;\n',
};

const CLI_LISTS = { entry: "bin/cloister.mjs", modules: { "cli/lib/client.mjs": "A socket." } };

function socketProblemsOf(t, files, lists = CLI_LISTS) {
  return socketProblems(repository(t, files), lists).problems;
}

test("the CLI connects to a unix socket only where SOCKET_MODULES lists it, and to LLO's in the client", () => {
  const { problems, connecting } = socketProblems();
  assert.deepEqual(problems, []);
  assert.deepEqual([...connecting].sort(), Object.keys(SOCKET_MODULES).sort());
  assert.ok("cli/lib/runtime/llo-client.mjs" in SOCKET_MODULES);
});

test("a fixture whose one socket module is listed passes, and a module the CLI does not run is not read", (t) => {
  const { problems, connecting } = socketProblems(repository(t, CLI_TREE), CLI_LISTS);
  assert.deepEqual(problems, []);
  assert.deepEqual(connecting, ["cli/lib/client.mjs"]);
});

test("a module the CLI runs that imports a builtin that connects to a socket is refused until listed, however it is named", (t) => {
  for (const spec of ["node:net", "net", "node:tls", "http", "node:https", "node:http2"]) {
    const problems = socketProblemsOf(t, {
      ...CLI_TREE,
      "cli/commands/x.mjs": 'import { send } from "../lib/client.mjs";\nimport { other } from "../lib/other.mjs";\nexport const run = [send, other];\n',
      "cli/lib/other.mjs": `import * as m from "${spec}";\nexport const other = m;\n`,
    });
    const name = spec.startsWith("node:") ? spec : `node:${spec}`;
    assert.equal(problems.length, 1, `${spec}: ${problems.join("\n")}`);
    assert.ok(
      problems[0].startsWith(`cli/lib/other.mjs imports ${name}, so it may connect to LLO's execution socket, and SOCKET_MODULES does not list it.`),
      problems[0],
    );
  }
});

test("a socket module no longer needed is refused, so SOCKET_MODULES lists only what connects", (t) => {
  assert.deepEqual(socketProblemsOf(t, CLI_TREE, { ...CLI_LISTS, modules: { ...CLI_LISTS.modules, "cli/lib/unrun.mjs": "A socket." } }), [
    "SOCKET_MODULES lists cli/lib/unrun.mjs, which the CLI does not run; remove it",
  ]);
  assert.deepEqual(socketProblemsOf(t, { ...CLI_TREE, "cli/lib/client.mjs": "export const send = () => 0;\n" }), [
    "SOCKET_MODULES lists cli/lib/client.mjs, which imports none of SOCKET_BUILTINS; remove it",
  ]);
});

test("a module the CLI runs whose imports the rail cannot read is refused, as is one that names no tracked file", (t) => {
  assert.deepEqual(socketProblemsOf(t, {
    ...CLI_TREE,
    "cli/lib/client.mjs": 'import { createConnection } from "node:net";\nconst m = await import(process.env.X);\nexport const send = [createConnection, m];\n',
  }), [
    "cli/lib/client.mjs import() of a computed specifier (cli/lib/client.mjs:2), so this rail cannot read whether it connects to a socket; write each import as a literal",
  ]);
  assert.deepEqual(socketProblemsOf(t, {
    ...CLI_TREE,
    "cli/commands/x.mjs": 'import { send } from "../lib/client.mjs";\nimport "../lib/gone.mjs";\nexport const run = send;\n',
  }), [
    "cli/commands/x.mjs imports cli/lib/gone.mjs, which is no tracked file",
  ]);
});

/** How the test connects with each builtin SOCKET_BUILTINS lists, to the unix socket at `path`. */
const CONNECTORS = {
  "node:net": (path) => createConnection(path),
  "node:tls": (path) => tlsConnect(path),
  "node:http": (path) => httpRequest({ socketPath: path }).end(),
  "node:https": (path) => httpsRequest({ socketPath: path }).end(),
  "node:http2": (path) => http2Connect("http://localhost", { path }),
};

test("each builtin SOCKET_BUILTINS lists connects to a unix socket by its path", { timeout: 30_000 }, async (t) => {
  assert.deepEqual(Object.keys(CONNECTORS).sort(), Object.keys(SOCKET_BUILTINS).sort());
  const dir = makeChannelDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "s.sock");
  const server = createServer((socket) => socket.destroy());
  await new Promise((listening, failed) => server.once("error", failed).listen({ path }, listening));
  t.after(() => new Promise((closed) => server.close(closed)));
  for (const [name, connect] of Object.entries(CONNECTORS)) {
    let timer;
    const accepted = new Promise((done, failed) => {
      timer = setTimeout(() => failed(new Error(`${name} did not connect to ${path} within 5s`)), 5_000);
      server.once("connection", done);
    });
    const client = connect(path);
    client.on("error", () => {});
    try {
      await accepted;
    } finally {
      clearTimeout(timer);
      client.destroy();
    }
  }
});

test("the rail reports both readings: the runtime commands' processes and the CLI's sockets", (t) => {
  const shipped = railReport();
  assert.deepEqual(shipped.problems, []);
  assert.match(
    shipped.summary,
    /^of \d+ modules the runtime commands reach, \d+ start a process or may, each listed with its exit; of the modules the CLI runs, \d+ may connect to a unix socket, each listed with what it connects to$/,
  );
  const root = repository(t, {
    ...TREE,
    "bin/cloister.mjs": 'import { main } from "../cli/index.mjs";\nawait main([]);\n',
    "cli/index.mjs": `import "./lib/net.mjs";\n${ROOT_TEXT}`,
    "cli/lib/net.mjs": 'import net from "node:net";\nexport default net;\n',
    "cli/lib/start.mjs": "export const start = () => 0;\n",
  });
  const { problems } = railReport(root, { processes: LISTS, sockets: { entry: "bin/cloister.mjs", modules: {} } });
  assert.equal(problems.length, 2, problems.join("\n"));
  assert.equal(
    problems[0],
    "PROCESS_STARTERS lists cli/lib/start.mjs, which imports only tracked files and INERT's, and runs no code by a value it computes; remove it (the list only shrinks)",
  );
  assert.ok(problems[1].startsWith("cli/lib/net.mjs imports node:net, so it may connect to LLO's execution socket"), problems[1]);
});
