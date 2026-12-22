// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:stop-listeners (cloister-ca2582). The forms the rail admits and
// refuses, and the rail run against the real tree, so it cannot pass
// vacuously.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { FIX, problems, readScripts, refusedIn } from "../stop-listeners.mjs";
import { STOP_SIGNALS } from "../../cli/lib/stop-signals.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const linesOf = (path, ...lines) => refusedIn(path, lines.join("\n")).map((p) => p.line);

test("a listener for anything but a stop signal, its event written at the call, is admitted", () => {
  assert.deepEqual(linesOf("x.mjs",
    'process.on("exit", done);',
    'process.once("uncaughtException", report);',
    'process.on("SIGWINCH", resize);',
    "process.on(`beforeExit`, done);",
    'process.on(flag ? "exit" : ("beforeExit"), done);',
    'process.removeAllListeners("exit");',
    'process.off("SIGINT", onSignal);',
    'process.kill(process.pid, "SIGTERM");',
    'child.on("exit", done);',
    "signals.on(signal, onSignal);",
    'once(child, "exit");',
    'once(process, "exit");',
  ), []);
});

test("a listener for a stop signal on process is refused, however it is added, and the refusal names the fix", () => {
  const source = [
    ...STOP_SIGNALS.map((signal) => `process.on("${signal}", stop);`),
    'process.once("SIGTERM", stop);',
    'process.addListener("SIGHUP", stop);',
    'process.prependListener("SIGQUIT", stop);',
    'process.prependOnceListener("SIGINT", stop);',
    'process?.on("SIGINT", stop);',
    'process["on"]("SIGTERM", stop);',
    'globalThis.process.on("SIGHUP", stop);',
    '(process.on)("SIGINT", stop);',
    "process.on(`SIGTERM`, stop);",
    'process.on(flag ? "exit" : "SIGINT", stop);',
    'process.on(("SIGQUIT"), stop);',
  ].join("\n");
  const found = refusedIn("x.mjs", source);
  assert.deepEqual(found.map((p) => p.line), Array.from({ length: STOP_SIGNALS.length + 11 }, (_, i) => i + 1));
  for (const p of found) assert.ok(p.reason.includes(FIX), p.reason);
  assert.deepEqual(found[0], { line: 1, column: 12, text: '"SIGINT"', reason: `SIGINT is a stop signal: ${FIX}` });
});

test("an event the call does not write as text is refused, since it may be a stop signal", () => {
  assert.deepEqual(linesOf("x.mjs",
    "process.on(signal, stop);",
    "for (const s of STOP_SIGNALS) process.once(s, stop);",
    "process.on(`SIG${name}`, stop);",
    'process.on(flag ? "exit" : signal, stop);',
    "process.on(...pair);",
    "process.removeAllListeners(signal);",
  ), [1, 2, 3, 4, 5, 6]);
});

test("removeAllListeners with no event or a stop signal would remove the listener listenForStop added", () => {
  assert.deepEqual(linesOf("x.mjs",
    "process.removeAllListeners();",
    'process.removeAllListeners("SIGTERM");',
  ), [1, 2]);
});

test("node:events' on and once on process are read as its own", () => {
  assert.deepEqual(linesOf("x.mjs",
    'await once(process, "SIGINT");',
    'for await (const _ of events.on(process, "SIGTERM")) break;',
    "await EventEmitter.once(process, signal);",
  ), [1, 2, 3]);
});

test("what node:process's default or namespace import binds is process", () => {
  assert.deepEqual(linesOf("x.mjs",
    'import proc from "node:process";',
    'import * as p from "process";',
    'proc.on("SIGINT", stop);',
    'p.once("SIGTERM", stop);',
    'proc.on("exit", done);',
  ), [3, 4]);
});

test("a listener method of process read as a value is refused: what it adds is out of the rail's sight", () => {
  assert.deepEqual(linesOf("x.mjs",
    "const add = process.on;",
    'process.on.call(process, "SIGINT", stop);',
    "const bound = process.once.bind(process);",
    "const { on } = process;",
    "const { prependListener: add2 } = process;",
    "const methods = [process.addListener];",
    'import { once as onceOf, argv } from "node:process";',
  ), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(linesOf("x.mjs", "const { argv, env } = process;", 'import { argv as args } from "node:process";'), []);
});

test("a .ts file is read as TypeScript", () => {
  assert.deepEqual(linesOf("x.ts", 'process.on("SIGINT" as const, (): void => stop());'), [1]);
  assert.deepEqual(linesOf("x.ts", 'process.on("exit" satisfies string, (code: number): void => done(code));'), []);
});

test("the tree passes: every script but a test's hears a stop signal only through listenForStop", () => {
  const read = readScripts(ROOT);
  for (const file of ["bin/cloister.mjs", "cli/lib/child-processes.mjs", "cli/lib/cluster/up.mjs", "dev/cluster-dev.mjs", "dev/stub-companion.mjs"]) {
    assert.ok(read.includes(file), `the rail does not read ${file}`);
  }
  // A test's stand-in for another program listens as that program does, and
  // the rail does not read it.
  const standIn = "cli/test/cluster/fixtures/compose-up/fake-compose.mjs";
  assert.ok(!read.includes(standIn));
  assert.notDeepEqual(refusedIn(standIn, readFileSync(resolve(ROOT, standIn), "utf8")), []);
  assert.deepEqual(problems(), []);
});
