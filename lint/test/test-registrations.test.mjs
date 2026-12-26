// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/lib/test-registrations.mjs reads which tests and groups a file
// registers, and whether each test runs to its end. Each rule is held here by a
// file that breaks it, and by one that does not.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { registrationsIn } from "../lib/test-registrations.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const NODE = 'import { test, describe, it, beforeEach, afterEach } from "node:test";\n';
const VITEST = 'import { describe, it, test, beforeEach, aroundEach } from "vitest";\n';

/** What the reader says of a source, with the text of the modules it imports, by path. */
const registered = (text, { path = "x.test.mjs", modules = {} } = {}) => registrationsIn(path, text, (at) => modules[at] ?? null);

/** `{ title: unrun }` for every registration of a kind, its title with the groups' around it. */
const ofKind = (kind, text, options) =>
  Object.fromEntries(registered(text, options).filter((r) => r.kind === kind).map((r) => [r.titles.join(" > "), r.unrun]));
const read = (text, options) => ofKind("test", text, options);
const groups = (text, options) => ofKind("group", text, options);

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

test("a title is read as its file writes it, a template's `${…}` included; one written any other way is null", () => {
  const source = `${NODE}test(\`a \${n} of \${of("b")}\`, () => {});\ntest("c" + n, () => {});\ndescribe(name(), () => { it("d", () => {}); });\n`;
  assert.deepEqual(registered(source).map((r) => r.titles), [["a ${n} of ${of(\"b\")}"], [null], [null], [null, "d"]]);
});

test("a .ts file is read as TypeScript", () => {
  assert.deepEqual(read(`${VITEST}it("a", async (ctx: { task: unknown }): Promise<void> => { const x = 1 as number; });\n`, { path: "x.test.ts" }), { a: null });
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
  assert.deepEqual(read(`${NODE}const opts = {};\ntest("a", opts, () => {});\ntest("b", { ...opts }, () => {});\ntest("c", { [SKIP]: true }, () => {});\ntest("d", { "skip": true }, () => {});\ntest("e", { skip }, () => {});\n`), {
    a: "its argument at line 3 is neither a function this reader finds nor options written in the registration",
    b: "its options are not written out (line 4)",
    c: "its options are not written out (line 5)",
    d: "its options set skip",
    e: "its options set skip",
  });
});

const MAY_HOLD_NONE = "it is registered once per case of a list the file computes (.each), which may hold none";
const MAY_LOOP_OVER_NONE = (line) => `it is registered in a loop at line ${line} over a list the file computes, which may hold none`;
const MAY_NOT_REACH = (line) => `it is registered within code at line ${line} that may not reach it`;

test("a test registered once per case of a list, or in a loop over one, runs when the list is written with a case", () => {
  assert.deepEqual(read(`${VITEST}it.each([1])("a %i", (n) => {});\nit.for([1])("b", (n, ctx) => {});\nit.each\`x\n\${1}\`("c $x", ({ x }) => {});\n`), {
    "a %i": null,
    b: null,
    "c $x": "it is registered once per case of a list the file computes (.each), which may hold none",
  });
  assert.deepEqual(read(`${NODE}for (const k of [1]) test("a", () => {});\nfor (const k of []) { test("b", () => {}); }\n`), {
    a: null,
    b: MAY_LOOP_OVER_NONE(3),
  });
});

test("a list is written with a case when it is an array or an object with an entry that is no spread, or a const that names one", () => {
  const each = (list) => read(`${VITEST}const WRITTEN = [1, 2] as const;\nlet later = [1];\nconst { taken } = { taken: [1] };\nconst BY_NAME = { a: 1 };\ndescribe("g", () => {\n  it.each(${list})("a", () => {});\n  it("b", () => {});\n});\n`, { path: "x.test.ts" })["g > a"];
  for (const list of [
    "[...rest, 1]", "(WRITTEN satisfies readonly number[])", "WRITTEN", "WRITTEN.map((n) => n + 1)", "Object.entries(BY_NAME)",
    "Object.keys({ b: 1 })", "Object.values(BY_NAME).map((v) => [v])", "Object.freeze([1])",
  ]) assert.equal(each(list), null, list);
  for (const list of [
    "[]", "[...WRITTEN]", "[,]", "later", "taken", "undeclared", "cases()", "WRITTEN.filter((n) => n > 1)", "WRITTEN.flatMap(f)",
    "Object.entries({ ...BY_NAME })", "Object.entries({})", "Object.fromEntries([1])", "Array.from(WRITTEN)",
  ]) assert.equal(each(list), MAY_HOLD_NONE, list);
});

test("a name is the one its place gives it: a declaration nearer than the file's own is the one it means", () => {
  const inGroup = (body) => read(`${VITEST}const LIST = [1];\nfunction body() { return; }\ndescribe("g", () => {\n${body}\n  it("z", () => {});\n});\n`);
  assert.deepEqual(inGroup('  it.each(LIST)("a", () => {});\n  it("b", body);'), { "g > a": null, "g > b": null, "g > z": null });
  for (const nearer of [
    "const LIST = rows();", "let LIST = [1];", "const { LIST } = rows();", "if (x) { var LIST = []; }", "function LIST() {}",
  ]) assert.equal(inGroup(`  ${nearer}\n  it.each(LIST)("a", () => {});`)["g > a"], MAY_HOLD_NONE, nearer);
  assert.equal(inGroup('  for (const LIST of [[], []]) it.each(LIST)("a", () => {});')["g > a"], MAY_HOLD_NONE);
  assert.equal(inGroup('  for (const body of [x]) it("a", body);')["g > a"],
    "its argument at line 5 is neither a function this reader finds nor options written in the registration");
  assert.equal(inGroup('  const body = () => { if (x) return; };\n  it("a", body);')["g > a"], "it returns on a condition at line 5");
  assert.deepEqual(read(`${VITEST}const LIST = [1];\ndescribe.each([[[]]])("g", (LIST) => {\n  it.each(LIST)("a", () => {});\n  it("b", () => {});\n});\n`), {
    "g > a": MAY_HOLD_NONE,
    "g > b": null,
  });
});

test("a name of a runner's registers a test where it still means the runner's", () => {
  assert.deepEqual(registered(`${NODE}for (const test of tests) test("a", () => {});\nfunction f(it) { it("b", () => {}); }\n`), []);
  assert.deepEqual(read(`import run, { describe as group, it as holds, before as first } from "node:test";\nimport * as v from "vitest";\nrun("a", () => {});\n` +
    'group("g", () => { holds("b", () => {}); });\nv.describe("h", () => { v.it("c", () => {}); });\nv.vi.fn("d");\nfirst(() => {});\n'), {
    a: null,
    "g > b": null,
    "h > c": null,
  });
  assert.equal(read('import run from "node:test";\nrun.beforeEach((t) => { t.skip(); });\nrun("a", () => {});\n').a, "a hook at line 2 may skip it: it reads t.skip at line 2");
});

test("a list or a function is followed into the module a file imports it from by a path, under the name it is exported by there", () => {
  const source = (from) => `${VITEST}import { CASES as LIST, body, rows } from "${from}";\ndescribe("g", () => {\n  it.each(LIST)("a", () => {});\n  it.each(rows)("b", () => {});\n  it("c", body);\n});\n`;
  const at = { path: "test/routes/x.test.ts" };
  const modules = {
    "test/helpers/cases.ts": "export const CASES = [1];\nexport const rows = load();\nexport function body(): void;\nexport function body() { if (x) return; }\n",
    "test/helpers/again.ts": 'export { CASES } from "./cases.ts";\nimport { CASES as rows } from "./cases.ts";\nconst CASES = load();\nconst returns = () => { if (x) return; };\nexport { rows, returns as body };\n',
    "test/helpers/none.ts": "const CASES = [1];\nconst rows = [1];\nfunction body() {}\nexport default CASES;\n",
    // A package's name is no path, whatever file has it beside the test.
    "test/routes/a-package": "export const CASES = [1];\nexport const rows = [1];\nexport function body() {}\n",
  };
  assert.deepEqual(read(source("../helpers/cases.ts"), { ...at, modules }), {
    "g > a": null,
    "g > b": MAY_HOLD_NONE,
    "g > c": "it returns on a condition at line 4 of test/helpers/cases.ts",
  });
  assert.deepEqual(read(source("../helpers/again.ts"), { ...at, modules }), {
    "g > a": null,
    "g > b": null,
    "g > c": "it returns on a condition at line 4 of test/helpers/again.ts",
  });
  const unfound = {
    "g > a": MAY_HOLD_NONE,
    "g > b": MAY_HOLD_NONE,
    "g > c": "its argument at line 6 is neither a function this reader finds nor options written in the registration",
  };
  for (const from of ["../helpers/none.ts", "../helpers/absent.ts", "a-package"]) assert.deepEqual(read(source(from), { ...at, modules }), unfound, from);
});

test("a loop that may pass its case over may register nothing, and one that is not over a list is not followed", () => {
  assert.deepEqual(read(`${NODE}for (const k of [1]) {\n  if (k) continue;\n  test("a", () => {});\n}\nfor (const k of [1]) {\n  if (k) break;\n  test("b", () => {});\n}\n`), {
    a: "it is registered in a loop at line 2, which may pass its case over at line 3",
    b: "it is registered in a loop at line 6, which may pass its case over at line 7",
  });
  assert.deepEqual(read(`${NODE}for (let i = 0; i < 1; i += 1) test("a", () => {});\nfor (const k in { a: 1 }) test("b", () => {});\n`), {
    a: MAY_NOT_REACH(2),
    b: MAY_NOT_REACH(3),
  });
  assert.deepEqual(read(`${NODE}for (const k of [1]) {\n  for (const j of [1]) { if (j) continue; if (k) break; }\n  switch (k) { default: break; }\n  l: { if (k) break l; }\n  test("a", () => { for (;;) break; });\n}\n`), { a: null });
  assert.deepEqual(read(`${NODE}outer: for (const k of [1]) {\n  for (const j of [1]) continue outer;\n  test("a", () => {});\n}\n`), { a: MAY_NOT_REACH(2) });
});

test("what vitest hands a test registered per case is its case: `.each` hands no context, and `.for` hands it second", () => {
  assert.deepEqual(read(`${VITEST}it.each([1])("a", (skip) => { skip.skip; });\nit.for([1])("b", (n, ctx) => { ctx.skip(); });\nit.for([1])("c", (n) => { n.skip; });\n`), {
    a: null,
    b: "it reads ctx.skip at line 3",
    c: null,
  });
});

test("a group is listed beside its tests, and runs when it holds a test and each it holds runs", () => {
  const source = `${NODE}describe("g", () => {\n  it("a", () => {});\n  describe("h", () => { it.skip("b", () => {}); });\n});\ndescribe("i", () => {});\ndescribe("j", () => { it("c", () => {}); });\n`;
  assert.deepEqual(registered(source).map(({ kind, titles, line }) => [kind, titles.join(" > "), line]), [
    ["group", "g", 2], ["test", "g > a", 3], ["group", "g > h", 4], ["test", "g > h > b", 4], ["group", "i", 6], ["group", "j", 7], ["test", "j > c", 7],
  ]);
  assert.deepEqual(groups(source), {
    g: "the test at line 4 in it: it is registered with .skip",
    "g > h": "the test at line 4 in it: it is registered with .skip",
    i: "it holds no test",
    j: null,
  });
  assert.deepEqual(groups(`${VITEST}describe.skip("g", () => { it("a", () => {}); });\ndescribe.each(rows())("h", () => { it("b", () => {}); });\n`), {
    g: "it is registered with .skip",
    h: MAY_HOLD_NONE,
  });
});

test("a group of vitest's holds a test whatever its lists hold, since vitest fails one with none; node:test passes it", () => {
  const lists = (header, each) => `${header}describe("g", () => {\n  ${each("a")}\n  ${each("b")}\n});\ndescribe("h", () => {\n  ${each("c")}\n});\ndescribe("i", () => {\n  describe("j", () => {\n  ${each("d")}\n  });\n  it("e", () => {});\n});\n`;
  const inVitest = lists(VITEST, (title) => `it.each(rows())("${title}", () => {});`);
  assert.deepEqual(groups(inVitest), { g: null, h: null, i: null, "i > j": null });
  assert.deepEqual(read(inVitest), { "g > a": MAY_HOLD_NONE, "g > b": MAY_HOLD_NONE, "h > c": null, "i > j > d": null, "i > e": null });

  const inNode = lists(NODE, (title) => `for (const row of rows()) it("${title}", () => {});`);
  assert.deepEqual(groups(inNode), {
    g: `each of its tests may hold no case: the one at line 3, ${MAY_LOOP_OVER_NONE(3)}`,
    h: `each of its tests may hold no case: the one at line 7, ${MAY_LOOP_OVER_NONE(7)}`,
    i: null,
    "i > j": `each of its tests may hold no case: the one at line 11, ${MAY_LOOP_OVER_NONE(11)}`,
  });
  assert.equal(read(inNode)["h > c"], MAY_LOOP_OVER_NONE(7));

  // A group registered once per case may be missing itself, and each test in it with it.
  const perCase = `${VITEST}describe.each(rows())("k", () => {\n  it("f", () => {});\n  it("g", () => {});\n});\ndescribe("l", () => {\n  describe.each(rows())("m", () => {\n    it("n", () => {});\n  });\n});\n`;
  assert.deepEqual(groups(perCase), { k: MAY_HOLD_NONE, l: null, "l > m": null });
  assert.deepEqual(read(perCase), { "k > f": MAY_HOLD_NONE, "k > g": MAY_HOLD_NONE, "l > m > n": null });
});

test("the pinned vitest fails a group that registers no test, and passes one whose empty list is beside a test", () => {
  const dir = mkdtempSync(join(tmpdir(), "cloister-registrations-"));
  try {
    // `globals` gives the fixtures vitest's functions, so they import nothing:
    // outside the checkout there is no vitest to import.
    writeFileSync(join(dir, "vitest.config.mjs"), 'export default { test: { globals: true, include: ["*.test.mjs"] } };\n');
    writeFileSync(join(dir, "empty.test.mjs"), 'describe("g", () => {\n  it.each([])("a %s", () => {});\n});\n');
    writeFileSync(join(dir, "beside.test.mjs"), 'describe("h", () => {\n  it.each([])("b %s", () => {});\n  it("c", () => {});\n});\n');
    const run = (file) => spawnSync(process.execPath, [join(ROOT, "node_modules/vitest/vitest.mjs"), "run", "--root", dir, file], {
      cwd: dir,
      encoding: "utf8",
      timeout: 60_000,
      env: { PATH: process.env.PATH, HOME: dir, NO_COLOR: "1" },
    });
    const empty = run("empty.test.mjs");
    assert.equal(empty.status, 1, empty.stdout + empty.stderr);
    assert.match(empty.stdout + empty.stderr, /No test found in suite g/);
    const beside = run("beside.test.mjs");
    assert.equal(beside.status, 0, beside.stdout + beside.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("code around a registration is followed where it runs what it holds: a statement, a block, an await, a loop over a list", () => {
  assert.deepEqual(read(`${NODE}{\n  await test("a", () => {});\n}\ndescribe("g", () => test("b", () => {}));\nfor (const k of [1]) { for (const j of [1]) { test("c", () => {}); } }\n`), {
    a: null,
    "g > b": null,
    c: null,
  });
  for (const around of [
    'if (x) { test("a", () => {}); }', 'if (x) {} else test("a", () => {});', 'x && test("a", () => {});', 'x ? test("a", () => {}) : 0;',
    'x ??= test("a", () => {});', 'switch (x) { case 1: test("a", () => {}); }', 'try { f(); test("a", () => {}); } catch {}',
    'try { f(); } catch { test("a", () => {}); }', 'xs.forEach(() => test("a", () => {}));', 'function all() { test("a", () => {}); }',
    'while (x) test("a", () => {});', 'l: { if (x) break l; test("a", () => {}); }',
  ]) assert.deepEqual(read(`${NODE}${around}\n`), { a: MAY_NOT_REACH(2) }, around);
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
  const returns = ["if (x) return;", "if (x) f(); else return;", "switch (x) { case 1: return; }", "try { f(); } catch { return; }", "for (const y of x) return;", "while (x) { return; }"];
  for (const body of returns) assert.deepEqual(read(`${NODE}test("a", () => { ${body} });\n`), { a: "it returns on a condition at line 2" }, body);
  for (const body of ["f(); return;", "{ return f(); }", "return x ? f() : g();"]) assert.deepEqual(read(`${NODE}test("a", () => { ${body} });\n`), { a: null }, body);
});

test("a test's function must be one the reader finds, and a group's one written in the registration", () => {
  assert.deepEqual(read(`${NODE}function body() {}\nconst other = () => {};\nlet later = () => {};\ntest("a", body);\ntest("b", other);\ntest("c", nowhere);\ntest("d");\ntest("e", later);\n`), {
    a: null,
    b: null,
    c: "its argument at line 7 is neither a function this reader finds nor options written in the registration",
    d: "its function is not one this reader finds",
    e: "its argument at line 9 is neither a function this reader finds nor options written in the registration",
  });
  const source = `${NODE}import { fill } from "./fill.mjs";\nfunction own() { it("a", () => {}); }\ndescribe("g", own);\ndescribe("h", fill);\ndescribe("i");\n`;
  const modules = { "fill.mjs": 'import { it } from "node:test";\nexport function fill() { it("b", () => {}); }\n' };
  assert.deepEqual(read(source, { modules }), { a: MAY_NOT_REACH(3) });
  const unread = "its group's function is not written in the registration";
  assert.deepEqual(groups(source, { modules }), { g: unread, h: unread, i: unread });
});

test("a test that reads its context's skip or todo, by name or by destructuring, may skip itself", () => {
  assert.deepEqual(read(`${NODE}test("a", (t) => { t.skip("no docker"); });\ntest("b", (t) => { t.todo(); });\ntest("c", (t) => { t.diagnostic("x"); t.mock.fn(); });\n`), {
    a: "it reads t.skip at line 2",
    b: "it reads t.todo at line 3",
    c: null,
  });
  assert.deepEqual(read(`${VITEST}it("a", ({ skip }) => { skip(); });\nit("b", ({ expect }) => { expect(1).toBe(1); });\nit("c", ({ ...rest }) => {});\nit("d", ({ [KEY]: go }) => { go(); });\nit("e", ({ skip: go }) => { go(); });\nit("f", ({ expect: skip }) => { skip(1).toBe(1); });\nit("g", ([skip]) => { skip(); });\n`), {
    a: "it takes skip from its context",
    b: null,
    c: "it takes the rest of its context",
    d: "it takes a property of its context by a computed name",
    e: "it takes skip from its context",
    f: null,
    g: "its context is not a name",
  });
});

test("a context handed to a function is read in it where the reader finds it, and reported where it does not", () => {
  const source = `${NODE}import { needs as wants, fine as ok, onward } from "./helpers/docker.mjs";\nfunction needs(ctx) { ctx.skip(); }\nfunction fine(ctx, n) { ctx.diagnostic(n); }\n` +
    `test("a", (t) => { needs(t); });\ntest("b", (t) => { fine(t, 1); });\ntest("c", (t) => { nowhere(t); });\n` +
    `function again(ctx, n) { if (n > 0) again(ctx, n - 1); }\ntest("d", (t) => { wants(1, t); });\ntest("e", (t) => { ok(t); });\ntest("f", (t) => { onward(t); });\ntest("g", (t) => { t.after(() => ok(t)); });\ntest("h", (t) => { again(t, 3); });\n`;
  const modules = {
    "helpers/docker.mjs": 'import { last } from "../last.mjs";\nexport function needs(n, t) { t.skip("no docker"); }\nexport const fine = (t) => { t.after(() => {}); };\nexport function onward(t) { last(t); }\n',
    "last.mjs": "export function last(t) { t.todo(); }\n",
  };
  assert.deepEqual(read(source, { modules }), {
    a: "it reads ctx.skip at line 3",
    b: null,
    c: "it hands its context to nowhere at line 7, which this reader does not follow",
    d: "it hands its context to wants at line 9, where it reads t.skip at line 2 of helpers/docker.mjs",
    e: null,
    f: "it hands its context to onward at line 11, where it hands its context to last at line 4, where it reads t.todo at line 1 of last.mjs of helpers/docker.mjs",
    g: null,
    h: null,
  });
});

test("a function handed the context is read by the parameter that takes it, each it takes, however it is written", () => {
  const helpers = [
    "function picks({ skip }) { skip(); }", "const all = (...ctxs) => { ctxs.forEach((ctx) => ctx.skip()); };", "function none() {}",
    "function second(a, b) { b.skip(); }", "function by() { arguments[0].skip(); }",
  ].join(" ");
  const called = (call) => read(`${NODE}${helpers}\ntest("a", (t) => { ${call}; });\n`).a;
  assert.equal(called("picks(t)"), "it takes skip from its context");
  assert.equal(called("all(t)"), "it takes its context in a rest parameter");
  assert.equal(called("none(t)"), "it hands its context to none at line 3, which this reader does not follow");
  assert.equal(called("second(t, 1)"), null);
  assert.equal(called("second(t, 1); second(1, t)"), "it reads b.skip at line 2");
  assert.equal(called("second(...x, t)"), "it hands its context to second at line 3, which this reader does not follow");
  assert.equal(called("by(t)"), "it hands its context to by at line 3, which this reader does not follow");
});

test("node:test hands a test its context as `this`, in `arguments` and in a rest parameter too", () => {
  assert.deepEqual(read(`${NODE}test("a", function () { this.skip(); });\ntest("b", function () { arguments[0].skip(); });\ntest("c", (...args) => { args.forEach((t) => t.skip()); });\ntest("d", function (t) { f({ arguments: [] }, x.arguments); t.diagnostic("x"); });\ntest("e", () => { function Fake() { this.calls = arguments; } });\n`), {
    a: "it uses this at line 2, which may be its context",
    b: "it uses arguments at line 3, which may be its context",
    c: "it takes its context in a rest parameter",
    d: null,
    e: null,
  });
  assert.deepEqual(read(`${VITEST}it.for([1])("a", (...args) => { args.at(1).skip(); });\nit.for([1])("b", (n, ...rest) => { rest.at(0).skip(); });\n`), {
    a: "it takes its context in a rest parameter",
    b: "it takes its context in a rest parameter",
  });
});

test("a name a property, a key or a parameter has is no use of the context, whatever the context is called", () => {
  assert.deepEqual(read(`${NODE}test("a", (t) => { x.t.skip(); f({ t: 1 }); xs.map((t) => t.length); });\n`), { a: null });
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
    a: "a hook at line 2 may skip it: its function is not one this reader finds",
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

test("each registration is listed once, at its line, with its groups' titles before its own", () => {
  assert.deepEqual(registered(`${NODE}\ntest("a", () => {});\ntest("a", () => {});\ndescribe("g", () => {\n  it("a", () => {});\n});\n`), [
    { kind: "test", titles: ["a"], line: 3, unrun: null },
    { kind: "test", titles: ["a"], line: 4, unrun: null },
    { kind: "group", titles: ["g"], line: 5, unrun: null },
    { kind: "test", titles: ["g", "a"], line: 6, unrun: null },
  ]);
});
