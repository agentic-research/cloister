// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/lib/test-registrations.mjs reads which tests a file registers, and
// whether each runs to its end. Each rule is held here by a file that breaks
// it, and by one that does not.

import assert from "node:assert/strict";
import { test } from "node:test";

import { testsIn } from "../lib/test-registrations.mjs";

const NODE = 'import { test, describe, it, beforeEach, afterEach } from "node:test";\n';
const VITEST = 'import { describe, it, test, beforeEach, aroundEach } from "vitest";\n';

/** `{ title: unrun }` for every test a source registers. */
const read = (text, path = "x.test.mjs") => Object.fromEntries(testsIn(path, text).map((t) => [t.title, t.unrun]));

test("a test imported from node:test or vitest is read with its groups' titles, and runs", () => {
  assert.deepEqual(read(`${NODE}describe("g", () => {\n  it("a", () => {});\n  describe("h", () => { test("b", () => {}); });\n});\ntest("c", () => {});\n`), {
    "g > a": null,
    "g > h > b": null,
    c: null,
  });
  assert.deepEqual(read(`${VITEST}describe("g", () => { it("a", () => {}); });\n`), { "g > a": null });
});

test("every way a file binds the runner's functions is read: default, renamed, namespace, and node:test's members", () => {
  assert.deepEqual(read('import check from "node:test";\ncheck("a", () => {});\n'), { a: null });
  assert.deepEqual(read('import { it as check } from "vitest";\ncheck("a", () => {});\n'), { a: null });
  assert.deepEqual(read('import * as nt from "node:test";\nnt.describe("g", () => { nt.it("a", () => {}); });\n'), { "g > a": null });
  assert.deepEqual(read(`${NODE}test.describe("g", () => { test.it("a", () => {}); });\n`), { "g > a": null });
});

test("a call that is not the runner's registers nothing: a global, another module's test, a member that registers no test", () => {
  assert.deepEqual(read('describe("g", () => { it("a", () => {}); });\n'), {});
  assert.deepEqual(read('import { test } from "./helpers.mjs";\ntest("a", () => {});\n'), {});
  assert.deepEqual(read(`${NODE}test.mock.fn();\ntest.after(() => {});\n`), {});
  assert.deepEqual(read(`${VITEST}test.extend({})("a", () => {});\n`), {});
});

test("a title not written as a string is null, and so is every title under a group whose title is not", () => {
  const tests = testsIn("x.test.mjs", `${NODE}const n = 1;\ntest(\`a \${n}\`, () => {});\ndescribe(name(), () => { it("b", () => {}); });\n`);
  assert.deepEqual(tests.map((t) => t.title), [null, null]);
});

test("a .ts file is read as TypeScript", () => {
  assert.deepEqual(read(`${VITEST}it("a", async (ctx: { task: unknown }): Promise<void> => { const x = 1 as number; });\n`, "x.test.ts"), { a: null });
});

test("each modifier that keeps a test from running, or expects it to fail, is reported", () => {
  const source = `${VITEST}it.skip("a", () => {});\nit.todo("b");\nit.skipIf(true)("c", () => {});\nit.runIf(false)("d", () => {});\nit.fails("e", () => {});\nit.concurrent.skip("f", () => {});\n`;
  assert.deepEqual(read(source), {
    a: "it is registered with .skip",
    b: "it is registered with .todo",
    c: "it is registered with .skipIf",
    d: "it is registered with .runIf",
    e: "it is registered with .fails",
    f: "it is registered with .skip",
  });
  assert.deepEqual(read(`${VITEST}it.concurrent("a", () => {});\nit.sequential("b", () => {});\n`), { a: null, b: null });
});

test("options that keep a test from running are reported, and options written anywhere but the registration are not read", () => {
  assert.deepEqual(read(`${NODE}test("a", { skip: "no docker" }, () => {});\ntest("b", { todo: true }, () => {});\ntest("c", { timeout: 5000 }, () => {});\n`), {
    a: "its options set skip",
    b: "its options set todo",
    c: null,
  });
  assert.deepEqual(read(`${VITEST}it("a", () => {}, 30000);\n`), { a: null });
  assert.deepEqual(read(`${NODE}const opts = {};\ntest("a", opts, () => {});\ntest("b", { ...opts }, () => {});\n`), {
    a: "its argument at line 3 is neither a function this file writes nor options written in the registration",
    b: "its options are not written out (line 4)",
  });
});

test("a test registered once per case of a list, or in a loop, is not one that runs: there may be no case", () => {
  assert.deepEqual(read(`${VITEST}it.each([1])("a %i", (n) => {});\nit.for([1])("b", (n, ctx) => {});\n`), {
    "a %i": "it is registered once per case of a list (.each), which may hold none",
    b: "it is registered once per case of a list (.for), which may hold none",
  });
  assert.deepEqual(read(`${NODE}for (const k of []) {\n  test("a", () => {});\n}\n`), {
    a: "it is registered in a loop at line 2, which may register it any number of times, or none",
  });
});

test("a test registered on a condition, or inside a function, runs only when that code does", () => {
  assert.deepEqual(read(`${NODE}if (process.env.X) {\n  test("a", () => {});\n}\nprocess.env.Y && test("b", () => {});\n[1].forEach(() => test("c", () => {}));\n`), {
    a: "it is registered on a condition at line 2",
    b: "it is registered on a condition at line 5",
    c: "it is registered inside a function at line 6",
  });
});

test("a group passes on why it may not run, and a group that returns on a condition may not register what follows", () => {
  assert.deepEqual(read(`${VITEST}describe.skip("g", () => { it("a", () => {}); });\ndescribe("h", { skip: true }, () => { it("b", () => {}); });\n`), {
    "g > a": "it is registered with .skip",
    "h > b": "its options set skip",
  });
  assert.deepEqual(read(`${NODE}describe("g", () => {\n  if (!process.env.X) return;\n  it("a", () => {});\n});\n`), {
    "g > a": "its group returns on a condition at line 3",
  });
});

test("a test that returns on a condition may end without failing; a return inside a function it defines does not end it", () => {
  assert.deepEqual(read(`${NODE}test("a", () => {\n  if (!process.env.X) return;\n  assert.ok(true);\n});\ntest("b", () => {\n  [1].map((x) => { if (x) return x; });\n});\n`), {
    a: "it returns on a condition at line 3",
    b: null,
  });
});

test("a test's function must be written in the registration or declared by the file", () => {
  assert.deepEqual(read(`${NODE}function body() {}\nconst other = () => {};\ntest("a", body);\ntest("b", other);\ntest("c", imported);\ntest("d");\n`), {
    a: null,
    b: null,
    c: "its argument at line 6 is neither a function this file writes nor options written in the registration",
    d: "its function is not one this file writes",
  });
});

test("a test that reads its context's skip or todo, by name or by destructuring, may skip itself", () => {
  assert.deepEqual(read(`${NODE}test("a", (t) => { t.skip("no docker"); });\ntest("b", (t) => { t.todo(); });\ntest("c", (t) => { t.diagnostic("x"); t.mock.fn(); });\n`), {
    a: "it reads t.skip at line 2",
    b: "it reads t.todo at line 3",
    c: null,
  });
  assert.deepEqual(read(`${VITEST}it("a", ({ skip }) => { skip(); });\nit("b", ({ expect }) => { expect(1).toBe(1); });\nit("c", ({ ...rest }) => {});\n`), {
    a: "it takes skip from its context",
    b: null,
    c: "it takes the rest of its context",
  });
});

test("a context handed to a function is read in it if the file declares it, and reported if not", () => {
  const source = `${NODE}function needs(ctx) { ctx.skip(); }\nfunction fine(ctx, n) { ctx.diagnostic(n); }\n` +
    `test("a", (t) => { needs(t); });\ntest("b", (t) => { fine(t, 1); });\ntest("c", (t) => { imported(t); });\n`;
  assert.deepEqual(read(source), {
    a: "it reads ctx.skip at line 2",
    b: null,
    c: "it hands its context to imported at line 6, which this file does not declare",
  });
});

test("a context used other than by its properties or as an argument is one this reader does not follow", () => {
  assert.deepEqual(read(`${NODE}test("a", (t) => { const { skip } = t; });\ntest("b", (t) => { t["skip"](); });\ntest("c", (t) => { const u = t; });\n`), {
    a: "it uses its context at line 2 in a way this reader does not follow",
    b: "it uses its context at line 3 in a way this reader does not follow",
    c: "it uses its context at line 4 in a way this reader does not follow",
  });
});

test("a hook that may skip what it runs for, or wraps it, reaches every test in the file; one that does neither reaches none", () => {
  assert.deepEqual(read(`${NODE}beforeEach((t) => { t.skip(); });\ntest("a", () => {});\n`), {
    a: "a hook at line 2 may skip it: it reads t.skip at line 2",
  });
  assert.deepEqual(read(`${NODE}afterEach(restore.all);\ntest("a", () => {});\n`), {
    a: "a hook at line 2 may skip it: its function is not one this file writes",
  });
  assert.deepEqual(read(`${VITEST}aroundEach(async (run) => { await run(); });\nit("a", () => {});\n`), {
    a: "aroundEach at line 2 is handed it to run, and may not run it",
  });
  assert.deepEqual(read(`${NODE}function clear() {}\nbeforeEach(clear);\nafterEach(() => {});\ntest("a", () => {});\n`), { a: null });
});

test("a test registered with .only keeps the others in its file from running", () => {
  assert.deepEqual(read(`${VITEST}it.only("a", () => {});\nit("b", () => {});\n`), {
    a: "it is registered with .only",
    b: "the file registers a test with .only at line 2, which keeps the others from running",
  });
  assert.deepEqual(read(`${NODE}test("a", { only: true }, () => {});\ntest("b", () => {});\n`), {
    a: "its options set only",
    b: "the file registers a test with .only at line 2, which keeps the others from running",
  });
});

test("each registration is listed once, at its line", () => {
  const tests = testsIn("x.test.mjs", `${NODE}\ntest("a", () => {});\ntest("a", () => {});\n`);
  assert.deepEqual(tests, [
    { title: "a", line: 3, unrun: null },
    { title: "a", line: 4, unrun: null },
  ]);
});
