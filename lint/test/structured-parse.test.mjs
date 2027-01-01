// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:structured-parse (cloister-2fb46a, cloister-ca2582). Why the rule
// holds; what the rail follows from a read to a match, and what it refuses
// when it cannot say a file has no parser; the escape hatch; and the rail run
// against the real tree, so it cannot pass vacuously.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import fc from "fast-check";
import { parse as parseToml } from "smol-toml";

import { readFlow } from "../lib/read-flow.mjs";
import { ALLOW_LOOKBACK, ALLOW_MARKER, PARSERS, READERS, formatsOf, parserFor, program, refusals, refusedIn } from "../structured-parse.mjs";

// A script names Node's functions by importing them, so each script here
// imports what it calls, on a first line of its own. A refusal's line is
// counted below it.
const IMPORTS = [
  'import { readFile, readFileSync, writeFileSync } from "node:fs";',
  'import { join, resolve } from "node:path";',
  'import { fileURLToPath } from "node:url";',
].join(" ");

/** The refusals in one script, written as lines below its imports. */
const refusedLines = (...lines) =>
  refusedIn("x.mjs", [IMPORTS, ...lines].join("\n")).map((refusal) => ({ ...refusal, line: refusal.line - 1 }));

/** The lines of a script's refusals. */
const linesOf = (...lines) => refusedLines(...lines).map((refusal) => refusal.line);

/** What the rail refuses in a set of scripts: each refusal's kind, and the formats it names. */
const kinds = (files) =>
  refusals(new Map(Object.entries(files)))
    .map((refusal) => (refusal.formats.length > 0 ? `${refusal.kind}:${refusal.formats.join("|")}` : refusal.kind))
    .sort();

/** Each case's refusals, as `kinds` says them. */
const holds = (cases) => {
  for (const [name, files, expected] of cases) assert.deepEqual(kinds(files), expected, name);
};

/** A script that imports the functions of Node's the cases call. */
const script = (...lines) => [
  'import { globSync, readFile, readFileSync, readdirSync, statSync } from "node:fs";',
  'import { extname, join, resolve } from "node:path";',
  'import { execFileSync } from "node:child_process";',
  ...lines,
].join("\n");

test("a pattern reads less of TOML than its parser, and says nothing of what it missed", () => {
  // The shape lint-binding-parity once read by pattern: wrangler declares
  // Durable Object bindings as inline tables.
  const text = '[durable_objects]\nbindings = [ { name = "BEAD_STORE", class_name = "BeadStore" } ]\n';
  const byPattern = [...text.matchAll(/^name = "([A-Z_]+)"$/gm)].map((m) => m[1]);
  const byParser = parseToml(text).durable_objects.bindings.map((b) => b.name);
  assert.deepEqual(byPattern, []);
  assert.deepEqual(byParser, ["BEAD_STORE"]);
});

test("each format the rail holds is one the tree parses, and the rail says with what", () => {
  assert.deepEqual(PARSERS.map((p) => p.ending), [".toml", ".json", ".yaml", ".yml"]);
  assert.equal(parserFor("wrangler.toml").format, "TOML");
  assert.equal(parserFor("gateway/gateway.json").format, "JSON");
  assert.equal(parserFor("cluster.compose.yaml").format, "YAML");
  assert.equal(parserFor("action.yml").format, "YAML");
  // No JavaScript parser reads capnp, and JSON Lines is parsed a line at a time.
  assert.equal(parserFor("config.capnp"), null);
  assert.equal(parserFor("events.jsonl"), null);
  // A name known only by its end is in each format whose ending ends in it,
  // and a file system may compare names without case.
  assert.deepEqual(formatsOf(".TOML").surely.map((p) => p.format), ["TOML"]);
  assert.deepEqual(formatsOf("ml"), { surely: [], maybe: PARSERS.filter((p) => p.ending !== ".json") });
  assert.deepEqual(formatsOf(".md"), { surely: [], maybe: [] });
});

// ── A read's text, matched ────────────────────────────────────────────────

test("the text of a file with a parser, matched by a pattern or cut by hand, is refused", () => {
  assert.deepEqual(linesOf(
    'const text = readFileSync("wrangler.toml", "utf8");',
    'for (const m of text.matchAll(/name = "([A-Z_]+)"/g)) names.add(m[1]);',
    'const name = readFileSync("server.json", "utf8").split(\'"name":\')[1];',
    'const doc = await readFile("compose.yaml", "utf8");',
    'if (doc.includes("services:")) found();',
    'assert.match(readFileSync("a.yml", "utf8"), /x/);',
    '/^\\[metadata\\]/m.test(readFileSync("cluster.toml", "utf8"));',
  ), [2, 3, 5, 6, 7]);
});

test("the refusal names the match, the file and the line it was read on, and the parser", () => {
  const [refusal] = refusedLines(
    'const text = readFileSync(resolve(ROOT, "wrangler.toml"), "utf8");',
    "",
    'const names = text.split("\\n");',
  );
  assert.equal(refusal.line, 3);
  assert.equal(refusal.column, 15);
  assert.equal(refusal.text, 'text.split("\\n")');
  assert.equal(refusal.kind, "format");
  assert.deepEqual(refusal.formats, ["TOML"]);
  assert.match(refusal.reason, /^\.split matches the text of a file whose name ends in "wrangler\.toml", read at line 2\. TOML has a parser here \(TOML's is smol-toml's parse\)/);
});

test("a match is found however far below the read it is", () => {
  // The rail read a window of twelve lines below a read, and passed this.
  assert.deepEqual(linesOf(
    'const text = readFileSync("cluster.toml", "utf8");',
    ...Array.from({ length: 30 }, () => "step();"),
    "const name = text.match(/name = (.*)/)[1];",
  ), [32]);
});

test("the path is read as far as the file names it without running", () => {
  assert.deepEqual(linesOf(
    'const FILE = resolve(ROOT, "gateway", "gateway.json");',
    "readFileSync(FILE, \"utf8\").split(\",\");",
    'readFileSync(join(dir, `${name}.toml`), "utf8").split("\\n");',
    'readFileSync(flag ? "a.txt" : "b.yaml", "utf8").split("\\n");',
    'readFileSync(other ?? "c.yml", "utf8").split("\\n");',
    'readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8").split("\\n");',
    'readFileSync(fileURLToPath(new URL("./x.json", import.meta.url)), "utf8").split("\\n");',
    'const files = { manifest: resolve(ROOT, "server.json") };',
    'readFileSync(files.manifest, "utf8").split("\\n");',
    'for (const f of ["a.toml", "b.txt"]) readFileSync(f, "utf8").split("\\n");',
    'const fixture = (name) => resolve(HERE, "fixtures", name);',
    'readFileSync(fixture("x.yaml"), "utf8").split("\\n");',
    'let p = "notes.txt"; p = "late.toml";',
    'readFileSync(p, "utf8").split("\\n");',
  ), [2, 3, 4, 5, 6, 7, 9, 10, 12, 14]);
});

test("the text is followed through what carries it", () => {
  assert.deepEqual(linesOf(
    'let text = readFileSync("a.toml", "utf8").trim().toLowerCase();',
    "const again = text;",
    "again.split(\"\\n\");",
    'const buffer = readFileSync("b.json");',
    "buffer.toString(\"utf8\").includes(\"x\");",
    'const joined = `${readFileSync("c.yaml", "utf8")}\\n`;',
    "joined.endsWith(\"\\n\");",
    'String(readFileSync("d.toml")).indexOf("[");',
    'const either = flag ? readFileSync("e.json", "utf8") : "";',
    "either.slice(1);",
  ), [3, 5, 7, 8, 10]);
});

test("into a function the file declares, and out of what it returns", () => {
  assert.deepEqual(linesOf(
    "function names(text) {",
    '  return text.split("\\n");',
    "}",
    'names(readFileSync("a.toml", "utf8"));',
    'const read = (p) => readFileSync(resolve(ROOT, p), "utf8");',
    'read("b.json").includes("x");',
    'read("notes.txt").includes("x");',
    "const strip = (t) => t.trim();",
    'strip(read("c.yaml")).split("\\n");',
    "function grep(p) { return read(p).match(/x/); }",
    'grep("d.yml");',
  ), [2, 6, 9, 10]);
});

test("a read handed to a parser, compared whole, hashed or written is not matched", () => {
  assert.deepEqual(linesOf(
    'const doc = parseToml(readFileSync("wrangler.toml", "utf8"));',
    "const names = Object.keys(doc.vars).filter((k) => k.match(/^[A-Z]/));",
    'const cluster = await parseTomlToCluster(readFileSync("cluster.toml", "utf8"));',
    "await main(process.argv.slice(2));",
    'const bytes = readFileSync("cluster.toml", "utf8");',
    "writeFileSync(dest, bytes);",
    'createHash("sha256").update(bytes).digest("hex").slice(0, 12);',
    'assert.equal(readFileSync("out.json", "utf8"), expected);',
    'const json = JSON.parse(readFileSync("server.json", "utf8"));',
    "json.name.split(\"/\");",
  ), []);
});

test("a file in a format with no parser here is matched as text", () => {
  assert.deepEqual(linesOf(
    'const text = readFileSync("config.capnp", "utf8");',
    'const names = [...text.matchAll(/name = "([A-Z_]+)"/g)];',
    'readFileSync("events.jsonl", "utf8").split("\\n").map((line) => JSON.parse(line));',
    'readFileSync("README.md", "utf8").includes("##");',
  ), []);
});

test("a match on a file whose name the program does not say is refused: the rail cannot say it has no parser", () => {
  const found = refusedLines(
    'readFileSync(process.argv[2], "utf8").split("\\n");',
    'readFileSync(0, "utf8").split("\\n");',
    'for (const f of trackedFiles(ROOT, "*.toml")) readFileSync(f, "utf8").split("\\n");',
    'export const handlers = { run: (f) => readFileSync(f, "utf8").split("\\n") };',
  );
  assert.deepEqual(found.map((refusal) => [refusal.line, refusal.kind]), [[1, "unnamed"], [2, "unnamed"], [3, "unnamed"], [4, "unnamed"]]);
  assert.match(found[0].reason, /whose name this program does not say, so the rail cannot say it has no parser: name the file/);
});

test("the program is the scripts the rail is given: a function none of them calls is given nothing", () => {
  // Every tracked script is read, so a function's callers are listed where
  // each is called by name; one exported and called by none reads no file.
  assert.deepEqual(linesOf('export function lint(path) { return readFileSync(path, "utf8").split("\\n"); }'), []);
  holds([
    ["called with a name with a parser", {
      "lib/a.mjs": script('export function lint(path) { return readFileSync(path, "utf8").split("\\n"); }'),
      "b.mjs": 'import { lint } from "./lib/a.mjs";\nlint("x.toml");',
    }, ["format:TOML"]],
    ["called with one without", {
      "lib/a.mjs": script('export function lint(path) { return readFileSync(path, "utf8").split("\\n"); }'),
      "b.mjs": 'import { lint } from "./lib/a.mjs";\nlint("x.md");',
    }, []],
  ]);
});

// ── What names a file ─────────────────────────────────────────────────────

test("a name is what the program says of it: a string, a path made from one, and what a condition on it says", () => {
  holds([
    ["a literal", { "a.mjs": script('readFileSync("cluster.toml", "utf8").split("\\n");') }, ["format:TOML"]],
    ["in capitals", { "a.mjs": script('readFileSync("CONFIG.TOML", "utf8").split("\\n");') }, ["format:TOML"]],
    ["a path with a slash after it", { "a.mjs": script('readFileSync(resolve(process.cwd(), "x.toml/"), "utf8").split("\\n");') }, ["format:TOML"]],
    ["a URL", { "a.mjs": script('readFileSync(new URL("./x.json", import.meta.url), "utf8").match(/x/);') }, ["format:JSON"]],
    ["a template's last part", { "a.mjs": script("const name = process.argv[2];", 'readFileSync(`${name}.yaml`, "utf8").split("\\n");') }, ["format:YAML"]],
    ["a template ending in a constant", {
      "a.mjs": script('const ext = ".md";', "const name = process.argv[2];", 'readFileSync(`${name}${ext}`, "utf8").split("\\n");'),
    }, []],
    ["an ending that may be a parser's", { "a.mjs": script('readFileSync(process.argv[2] + "ml", "utf8").split("\\n");') }, ["maybe:TOML|YAML"]],
    ["a condition that skips the rest", {
      "a.mjs": script('for (const f of process.argv.slice(2)) { if (!f.endsWith(".md")) continue; readFileSync(f, "utf8").match(/x/); }'),
    }, []],
    ["a pattern that ends in a parser's ending", {
      "a.mjs": script("const f = process.argv[2];", 'if (/\\.ya?ml$/.test(f)) readFileSync(f, "utf8").split("\\n");'),
    }, ["format:YAML"]],
    ["a pattern that ends in another", {
      "a.mjs": script("const f = process.argv[2];", 'if (/\\.md$/.test(f)) readFileSync(f, "utf8").split("\\n");'),
    }, []],
    ["a list's includes", {
      "a.mjs": script('const EXTS = [".md"];', "const f = process.argv[2];", 'if (EXTS.includes(extname(f))) readFileSync(f, "utf8").split("\\n");'),
    }, []],
    ["a set's has", {
      "a.mjs": script('const EXTS = new Set([".md", ".txt"]);', "const f = process.argv[2];", 'if (EXTS.has(extname(f))) readFileSync(f, "utf8").split("\\n");'),
    }, []],
    ["a case", {
      "a.mjs": script("const f = process.argv[2];", 'switch (extname(f)) { case ".md": readFileSync(f, "utf8").split("\\n"); break; }'),
    }, []],
    ["a name a pattern captures", {
      "a.mjs": script("const m = /^(.*\\.md)$/.exec(process.argv[2]);", 'if (m) readFileSync(m[1], "utf8").split("\\n");'),
    }, []],
    ["a condition on a name written again after it", {
      "a.mjs": script("let f = process.argv[2];", 'if (f.endsWith(".md")) { f = process.argv[3]; readFileSync(f, "utf8").split("\\n"); }'),
    }, ["unnamed"]],
  ]);
});

test("a list of files is named by what lists it", () => {
  const tracked = script(
    "export function trackedFiles(root, ...pathspecs) {",
    '  const args = ["ls-files", "-z", "--", ...pathspecs];',
    '  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).split("\\0").filter(Boolean);',
    "}",
  );
  holds([
    ["git ls-files, by its pathspecs", {
      "a.mjs": script('for (const f of execFileSync("git", ["ls-files", "-z", "--", "*.md"], { encoding: "utf8" }).split("\\0").filter(Boolean)) readFileSync(f, "utf8").split("\\n");'),
    }, []],
    ["a function that runs it, given a pathspec", {
      "t.mjs": tracked,
      "u.mjs": script('import { trackedFiles } from "./t.mjs";', 'for (const f of trackedFiles(".", "*.toml")) readFileSync(f, "utf8").split("\\n");'),
    }, ["format:TOML"]],
    ["given none", {
      "t.mjs": tracked,
      "u.mjs": script('import { trackedFiles } from "./t.mjs";', 'for (const f of trackedFiles(".")) readFileSync(f, "utf8").split("\\n");'),
    }, ["unnamed"]],
    ["given none, and filtered by ending", {
      "t.mjs": tracked,
      "u.mjs": script('import { trackedFiles } from "./t.mjs";', 'for (const f of trackedFiles(".").filter((f) => f.endsWith(".md"))) readFileSync(f, "utf8").split("\\n");'),
    }, []],
    ["globSync, by its pattern", { "a.mjs": script('for (const f of globSync("docs/**/*.md")) readFileSync(f, "utf8").split("\\n");') }, []],
    ["a walk, by its condition", {
      "a.mjs": script(
        "function walk(d) {",
        "  for (const e of readdirSync(d)) {",
        "    const p = join(d, e);",
        '    if (statSync(p).isDirectory()) walk(p); else if (p.endsWith(".md")) readFileSync(p, "utf8").split("\\n");',
        "  }",
        "}",
        'walk(".");',
      ),
    }, []],
    ["git show, which prints a file", { "a.mjs": script('const p = "a.toml";', 'execFileSync("git", ["show", `HEAD:${p}`], { encoding: "utf8" }).split("\\n");') }, ["format:TOML"]],
  ]);
});

// ── What carries a value ──────────────────────────────────────────────────

test("a value is followed through variables, lists, objects and maps", () => {
  holds([
    ["an element pushed", { "a.mjs": script("const list = [];", 'list.push("a.json");', 'for (const f of list) readFileSync(f, "utf8").includes("x");') }, ["format:JSON"]],
    ["pushed through a property", { "a.mjs": script("const o = { list: [] };", 'o.list.push("a.json");', 'for (const f of o.list) readFileSync(f).includes("x");') }, ["format:JSON"]],
    ["a property written", { "a.mjs": script("const o = {};", 'o.file = "a.yaml";', 'readFileSync(o.file, "utf8").split("\\n");') }, ["format:YAML"]],
    ["a map's value", { "a.mjs": script("const m = new Map();", 'm.set("k", "a.toml");', 'readFileSync(m.get("k"), "utf8").split("\\n");') }, ["format:TOML"]],
    ["an object's entries", { "a.mjs": script('for (const [k, v] of Object.entries({ a: "x.toml" })) readFileSync(v, "utf8").split("\\n");') }, ["format:TOML"]],
    ["a pattern's default", {
      "a.mjs": script('function g({ path = "x.toml" } = {}) { return readFileSync(path, "utf8").split("\\n"); }', 'g({ path: "y.md" });'),
    }, ["format:TOML"]],
    ["a pattern that exec matches", { "a.mjs": script('const t = readFileSync("a.toml", "utf8");', "/x/.exec(t);") }, ["format:TOML"]],
    ["an assertion that matches", {
      "a.mjs": script('import assert from "node:assert/strict";', 'assert.match(readFileSync("a.yaml", "utf8"), /x/);'),
    }, ["format:YAML"]],
    ["a parser's result", {
      "a.mjs": script('import { parse } from "smol-toml";', 'const doc = parse(readFileSync("cluster.toml", "utf8"));', 'String(doc.x).split(",");'),
    }, []],
  ]);
});

test("a value is followed into the functions it is given and out of what they return, in any file", () => {
  const lib = script(
    'export function readText(p) { return readFileSync(p, "utf8"); }',
    'export function count(p) { return readFileSync(p, "utf8").split("\\n").length; }',
  );
  holds([
    ["a function a function is given", {
      "a.mjs": script("function each(list, fn) { for (const x of list) fn(x); }", 'each(["a.toml"], (f) => readFileSync(f, "utf8").split("\\n"));'),
    }, ["format:TOML"]],
    ["a parameter given a text", {
      "a.mjs": script('function count(text) { return text.split("\\n").length; }', 'count(readFileSync("a.toml", "utf8"));'),
    }, ["format:TOML"]],
    ["a read's callback", { "a.mjs": script('readFile("x.toml", "utf8", (err, data) => data.split("\\n"));') }, ["format:TOML"]],
    ["a promise's then", {
      "a.mjs": 'import { readFile } from "node:fs/promises";\nreadFile("x.toml", "utf8").then((t) => t.split("\\n"));',
    }, ["format:TOML"]],
    ["a function another file imports", {
      "lib/a.mjs": lib,
      "b.mjs": 'import { readText } from "./lib/a.mjs";\nreadText("x.yaml").match(/y/);',
    }, ["format:YAML"]],
    ["destructured from a dynamic import", {
      "lib/a.mjs": lib,
      "b.mjs": 'const { readText } = await import("./lib/a.mjs");\nreadText("x.toml").split("\\n");',
    }, ["format:TOML"]],
    ["a property of a dynamic import", {
      "lib/a.mjs": lib,
      "b.mjs": '(await import("./lib/a.mjs")).readText("x.toml").split("\\n");',
    }, ["format:TOML"]],
    ["a namespace import", {
      "lib/a.mjs": lib,
      "b.mjs": 'import * as lib from "./lib/a.mjs";\nlib.readText("x.toml").split("\\n");\nlib.count("y.md");',
    }, ["format:TOML"]],
    ["a namespace loaded dynamically", {
      "lib/a.mjs": lib,
      "b.mjs": 'const lib = await import("./lib/a.mjs");\nlib.readText("x.toml").split("\\n");\nlib.count("y.md");',
    }, ["format:TOML"]],
    ["loaded by a URL it computes", {
      "lib/a.mjs": lib,
      "b.mjs": 'const lib = await import(new URL("./lib/a.mjs", import.meta.url).href);\nlib.readText("x.toml").split("\\n");\nlib.count("y.md");',
    }, ["format:TOML"]],
  ]);
});

// Functions that call one another, as lists: what each calls, and whether it
// gives a file of its own too, function i the file k<i>.json.

/** The files function `from` may give: its own, and each of those it reaches. */
const reached = (functions, from) => {
  const seen = new Set([from]);
  for (const at of seen) for (const callee of functions[at].calls) seen.add(callee);
  return [...seen].filter((at) => functions[at].gives).map((at) => `k${at}.json`).sort();
};

/**
 * The files the rail finds each of `asked` to give, in the order they are
 * asked, where a function gives a file's name, or its text.
 */
const followed = (functions, asked, give) => {
  const text = [
    IMPORTS,
    ...functions.map(({ calls, gives }, at) => {
      const given = [...calls.map((callee) => `f${callee}(n)`), ...(gives ? [give === "name" ? `"k${at}.json"` : `readFileSync("k${at}.json", "utf8")`] : [])];
      return `function f${at}(n) { return ${given.join(" || ") || "undefined"}; }`;
    }),
    ...asked.map((at) => (give === "name" ? `readFileSync(f${at}(1), "utf8").split("\\n");` : `f${at}(1).split("\\n");`)),
  ].join("\n");
  const { matches } = readFlow(new Map([["x.mjs", text]]));
  return asked.map((_, line) => [...new Set(matches
    .filter((match) => match.sinkLine === 2 + functions.length + line)
    .flatMap((match) => match.names))].sort());
};

test("functions that call one another give each file any of them reaches, whichever is asked first", () => {
  const cluster = fc.integer({ min: 1, max: 6 }).chain((size) => {
    const one = fc.nat({ max: size - 1 });
    return fc.record({
      functions: fc.array(fc.record({ calls: fc.array(one, { maxLength: 3 }), gives: fc.boolean() }), { minLength: size, maxLength: size }),
      asked: fc.array(one, { minLength: 1, maxLength: 4 }),
      give: fc.constantFrom("name", "text"),
    });
  });
  fc.assert(fc.property(cluster, ({ functions, asked, give }) => {
    assert.deepEqual(followed(functions, asked, give), asked.map((at) => reached(functions, at)));
  }), {
    numRuns: 400,
    examples: [
      // While the first is unsettled, the third comes through what was found of the second.
      [{ functions: [{ calls: [1, 2], gives: true }, { calls: [0], gives: false }, { calls: [1], gives: false }], asked: [0, 2], give: "name" }],
      // The third comes through the last, which rests on the second, which has itself come to rest on the first.
      [{ functions: [{ calls: [1, 2], gives: true }, { calls: [0, 3], gives: false }, { calls: [3], gives: false }, { calls: [1], gives: false }], asked: [0, 2], give: "name" }],
    ],
  });
});

test("many functions that all call one another are followed once a round, not along each path through them", () => {
  // There are more paths through these than could ever be followed.
  const every = Array.from({ length: 30 }, (_, at) => at);
  const functions = every.map(() => ({ calls: every, gives: true }));
  const run = () => followed(functions, [0, 29], "name");
  const found = runInNewContext("run()", { run }, { timeout: 20_000 });
  assert.deepEqual(found, [reached(functions, 0), reached(functions, 29)]);
});

test("a value found on the way to one that refers to itself settles with it, and answers for itself", () => {
  holds([
    ["a call of the function within it, which a match is given too", {
      "a.mjs": script(
        'import * as lib from "./b.mjs";',
        'f(1).split("\\n");',
        'function f(n) { return lib.test(f(n - 1)) || readFileSync("k.json", "utf8"); }',
      ),
      "b.mjs": "export function test(text) { return text; }",
    }, ["format:JSON", "format:JSON"]],
  ]);
});

test("a function whose callers the rail cannot list is given a name it does not say", () => {
  const lib = script(
    'export function readText(p) { return readFileSync(p, "utf8"); }',
    'export function count(p) { return readFileSync(p, "utf8").split("\\n").length; }',
  );
  holds([
    ["put in an object", { "a.mjs": script('export const handlers = { run: (f) => readFileSync(f, "utf8").split("\\n") };') }, ["unnamed"]],
    ["a namespace handed on", {
      "lib/a.mjs": lib,
      "b.mjs": 'import * as lib from "./lib/a.mjs";\nregister(lib);\nlib.count("y.md");',
    }, ["unnamed"]],
    ["a module loaded by a name it does not say, handed on", {
      "lib/a.mjs": lib,
      "b.mjs": "const lib = await import(process.argv[2]);\nrun(lib);",
    }, ["unnamed"]],
    ["a module loaded by a name it does not say, called by name", {
      "lib/a.mjs": lib,
      "b.mjs": 'const lib = await import(process.argv[2]);\nlib.count("y.md");',
    }, []],
  ]);
});

test("a module of Node's, and each of its functions, is known however a script reaches it", () => {
  holds([
    ["destructured from await import", {
      "a.mjs": 'const { readFileSync: read } = await import("node:fs");\nread("a.toml", "utf8").split("\\n");',
    }, ["format:TOML"]],
    ["destructured from require", {
      "a.cjs": 'const { readFileSync: read } = require("node:fs");\nread("a.yaml", "utf8").split("\\n");',
    }, ["format:YAML"]],
    ["a property of await import", { "a.mjs": '(await import("node:fs")).readFileSync("a.toml", "utf8").split("\\n");' }, ["format:TOML"]],
    ["fs/promises", {
      "a.mjs": 'const { readFile } = await import("node:fs/promises");\n(await readFile("a.toml", "utf8")).split("\\n");',
    }, ["format:TOML"]],
    ["a submodule imported", { "a.mjs": 'import { promises } from "node:fs";\n(await promises.readFile("a.toml", "utf8")).split("\\n");' }, ["format:TOML"]],
    ["a submodule destructured", {
      "a.mjs": 'import * as fs from "node:fs";\nconst { promises: { readFile } } = fs;\n(await readFile("a.yaml", "utf8")).split("\\n");',
    }, ["format:YAML"]],
    ["a namespace destructured", {
      "a.mjs": 'import * as fs from "node:fs";\nconst { readFileSync: r } = fs;\nr("a.json", "utf8").split("\\n");',
    }, ["format:JSON"]],
    ["a default import destructured", {
      "a.mjs": 'import fs from "node:fs";\nconst { readFileSync: r } = fs;\nr("a.json", "utf8").split("\\n");',
    }, ["format:JSON"]],
    ["a module held again", {
      "a.cjs": 'const fs = require("node:fs");\nconst again = fs;\nconst { readFileSync: r } = again;\nr("b.toml", "utf8").split("\\n");',
    }, ["format:TOML"]],
    ["a function held again", {
      "a.mjs": 'import { readFileSync } from "node:fs";\nconst read = readFileSync;\nread("a.toml", "utf8").split("\\n");',
    }, ["format:TOML"]],
    ["a property held", {
      "a.mjs": 'import * as fs from "node:fs";\nconst read = fs.promises.readFile;\n(await read("a.toml", "utf8")).split("\\n");',
    }, ["format:TOML"]],
    ["a let nothing writes again", {
      "a.mjs": 'let { readFileSync: read } = await import("node:fs");\nread("a.toml", "utf8").split("\\n");',
    }, ["format:TOML"]],
    ["node:path's join, destructured from await import", {
      "a.mjs": script(
        'const { join: j } = await import("node:path");',
        'readFileSync(j("dir", "x.toml"), "utf8").split("\\n");',
        'readFileSync(j("dir", "x.md"), "utf8").split("\\n");',
      ),
    }, ["format:TOML"]],
    ["a function of its name declared here, which reads nothing", {
      "a.mjs": 'function readFileSync(p) { return "x"; }\nreadFileSync("a.toml").split("\\n");',
    }, []],
    // The limit the header states: a binding written again may hold anything.
    ["a module held by a binding written again", {
      "a.cjs": 'let fs = require("node:fs");\nfs = other;\nconst { readFileSync: r } = fs;\nr("a.toml", "utf8").split("\\n");',
    }, []],
  ]);
});

test("a list's places, and a pair's key and value, are told apart where the program writes them", () => {
  holds([
    ["an entry's key, read as a name", {
      "a.mjs": script('for (const [k, v] of Object.entries({ "a.toml": "x.md" })) readFileSync(k, "utf8").split("\\n");'),
    }, ["format:TOML"]],
    ["an entry's value, read as a name", {
      "a.mjs": script('for (const [k, v] of Object.entries({ "a.md": "x.toml" })) readFileSync(v, "utf8").split("\\n");'),
    }, ["format:TOML"]],
    ["the key of an entry whose value is a text", {
      "a.mjs": script('const texts = { a: readFileSync("a.toml", "utf8") };', 'for (const [name, text] of Object.entries(texts)) name.split(".");'),
    }, []],
    ["the value of an entry whose value is a text", {
      "a.mjs": script('const texts = { a: readFileSync("a.toml", "utf8") };', 'for (const [name, text] of Object.entries(texts)) text.split("\\n");'),
    }, ["format:TOML"]],
    ["an entry a callback is given", {
      "a.mjs": script(
        'const texts = { a: readFileSync("a.toml", "utf8") };',
        'Object.entries(texts).map(([name, text]) => name.split("."));',
        'Object.entries(texts).map(([name, text]) => text.split("\\n"));',
      ),
    }, ["format:TOML"]],
    ["the keys of an object made from entries", {
      "a.mjs": script('const byName = Object.fromEntries(["a.toml"].map((f) => [f, readFileSync(f, "utf8")]));', 'for (const name of Object.keys(byName)) name.split("/");'),
    }, []],
    ["its values", {
      "a.mjs": script('const byName = Object.fromEntries(["a.toml"].map((f) => [f, readFileSync(f, "utf8")]));', 'for (const text of Object.values(byName)) text.split("\\n");'),
    }, ["format:TOML"]],
    ["one of its properties", {
      "a.mjs": script('const byName = Object.fromEntries(["a.toml"].map((f) => [f, readFileSync(f, "utf8")]));', 'byName["a.toml"].split("\\n");'),
    }, ["format:TOML"]],
    ["a map's values, however they are read", {
      "a.mjs": script(
        "const m = new Map();",
        'm.set("a.toml", readFileSync("a.toml", "utf8"));',
        'for (const [k, v] of m) v.split("\\n");',
        'for (const v of m.values()) v.split("\\n");',
        'm.get("a.toml").split("\\n");',
        'for (const [k, v] of m.entries()) v.trim().split("\\n");',
      ),
    }, ["format:TOML", "format:TOML", "format:TOML", "format:TOML"]],
    ["a map made from pairs", { "a.mjs": script('const m = new Map([["k", readFileSync("a.toml", "utf8")]]);', 'm.get("k").split("\\n");') }, ["format:TOML"]],
    ["the first place of a list written out", { "a.mjs": script('const [a, b] = ["x.md", readFileSync("y.json", "utf8")];', 'a.split(".");') }, []],
    ["its second", { "a.mjs": script('const [a, b] = ["x.md", readFileSync("y.json", "utf8")];', 'b.split("\\n");') }, ["format:JSON"]],
    ["a place past a hole", { "a.mjs": script('const [, b] = [readFileSync("y.json", "utf8"), "x.md"];', 'b.split(".");') }, []],
    ["a place past a spread", { "a.mjs": script('const [, b] = [...["x.md"], readFileSync("y.json", "utf8")];', 'b.split(".");') }, ["format:JSON"]],
    ["a place in a rest, which starts at the rest's place", {
      "a.mjs": script('const [, ...[y]] = ["a.md", readFileSync("y.json", "utf8")];', 'y.split("\\n");'),
    }, ["format:JSON"]],
    ["a place in a rest that holds no text", {
      "a.mjs": script('const [, ...[y]] = [readFileSync("y.json", "utf8"), "a.md"];', 'y.split("\\n");'),
    }, []],
    ["a rest a parameter declares", {
      "a.mjs": script('function f([, ...[t]]) { return t.split("\\n"); }', 'f(["a.md", readFileSync("y.yaml", "utf8")]);'),
    }, ["format:YAML"]],
    ["an object's rest, by its properties' names", {
      "a.mjs": script('const { a, ...others } = { a: "x", b: readFileSync("y.json", "utf8") };', 'others.b.split("\\n");'),
    }, ["format:JSON"]],
    ["a pair a callback swaps", {
      "a.mjs": script('const texts = { a: readFileSync("a.toml", "utf8") };', 'for (const [x] of Object.entries(texts).map(([k, v]) => [v, k])) x.split("\\n");'),
    }, ["format:TOML"]],
  ]);
});

test("through a variable or a call, whose list may be reordered in place, a place is read as any element", () => {
  holds([
    ["a list reversed in place", {
      "a.mjs": script('const pair = ["x.md", readFileSync("y.json", "utf8")];', "pair.reverse();", 'pair[0].split("\\n");'),
    }, ["format:JSON"]],
    ["a list a call returns reversed", { "a.mjs": script('["x.md", readFileSync("y.json", "utf8")].reverse()[0].split("\\n");') }, ["format:JSON"]],
    ["an element of a rest", { "a.mjs": script('const [a, ...rest] = ["a.md", readFileSync("y.json", "utf8")];', 'rest[0].split("\\n");') }, ["format:JSON"]],
  ]);
});

// ── The escape hatch ──────────────────────────────────────────────────────

test("a marker exempts a match whose read or call is within its lines, and says why", () => {
  assert.deepEqual(linesOf(
    `// ${ALLOW_MARKER} asserting on the emitted text, not reading what it holds —`,
    "// a parser would confirm what it means, and this checks what was written.",
    "// (a third line of reason)",
    'const text = readFileSync("cluster.toml", "utf8");',
    "",
    "",
    "",
    "",
    "",
    "",
    `// ${ALLOW_MARKER} the match itself, marked where it is`,
    "assert.match(text, /\\[metadata\\]/);",
    `assert.match(readFileSync("a.toml", "utf8"), /x/); // ${ALLOW_MARKER} on its own line`,
  ), []);
});

test("a comment without the marker exempts nothing, and a marker is a comment", () => {
  assert.deepEqual(linesOf(
    "// this is fine, trust me",
    'const text = readFileSync("cluster.toml", "utf8");',
    "assert.match(text, /\\[metadata\\]/);",
    `const note = "${ALLOW_MARKER} in a string";`,
    'readFileSync("b.toml", "utf8").split("\\n");',
  ), [3, 5]);
});

test("a marker more than its lines above the read and the match exempts neither, and is refused", () => {
  const found = refusedLines(
    `// ${ALLOW_MARKER} too far up`,
    ...Array.from({ length: ALLOW_LOOKBACK }, () => "step();"),
    'readFileSync("a.toml", "utf8").split("\\n");',
  );
  assert.deepEqual(found.map((refusal) => [refusal.line, refusal.kind]), [[1, "unused-marker"], [ALLOW_LOOKBACK + 2, "format"]]);
  assert.match(found[0].reason, /^this marker exempts nothing/);
});

test("a marker that exempts nothing, or gives no reason, is refused", () => {
  const found = refusedLines(
    `// ${ALLOW_MARKER} reading a script's text, which this rail does not hold`,
    'const code = readFileSync("cli/run.mjs", "utf8");',
    'code.includes("spawn");',
    `// ${ALLOW_MARKER}`,
    'readFileSync("a.toml", "utf8").split("\\n");',
  );
  assert.deepEqual(found.map((refusal) => [refusal.line, refusal.kind, refusal.reason.split(":")[0]]), [
    [1, "unused-marker", "this marker exempts nothing"],
    [4, "bare-marker", "a marker says why a parser will not do"],
  ]);
});

// ── One reader ────────────────────────────────────────────────────────────

const LOCK_READER = [
  'import { readFileSync } from "node:fs";',
  'import { parse as parseToml } from "smol-toml";',
  'export function readLock(path) { return readLockText(readFileSync(path, "utf8")); }',
  "export function readLockText(text) { return parseToml(text); }",
].join("\n");

test("a file with one reader is parsed there alone, whoever reads it, and a parse of it elsewhere is refused, a test's too", () => {
  const asks = [
    'import { readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { readLock, readLockText } from "../lib/cluster/lockfile.mjs";',
    'export const a = readLock(join("dir", "cluster.lock.toml"));',
    'export const b = readLockText(readFileSync("cluster.lock.toml", "utf8"));',
    // Another file that is TOML is no lock.
    'export const c = readLockText(readFileSync("cluster.toml", "utf8"));',
  ].join("\n");
  const own = [
    'import { readFileSync } from "node:fs";',
    'import TOML from "smol-toml";',
    'export const d = TOML.parse(readFileSync("dir/CLUSTER.LOCK.TOML", "utf8"));',
  ].join("\n");
  const files = new Map([
    ["cli/lib/cluster/lockfile.mjs", LOCK_READER],
    ["cli/commands/x.mjs", asks],
    ["cli/test/x.test.mjs", own],
  ]);
  const found = refusals(files);
  assert.deepEqual(found.map((refusal) => [refusal.file, refusal.line, refusal.kind]), [["cli/test/x.test.mjs", 3, "reader"]]);
  assert.equal(
    found[0].reason,
    'TOML.parse parses a file whose name ends in "dir/CLUSTER.LOCK.TOML", read at line 3, which cli/lib/cluster/lockfile.mjs ' +
      "parses alone, so every command reads it alike (ADR-0083, amended 2026-12-22): read it through " +
      "clusterLock (cli/lib/cluster/cluster-lock.mjs) where its cluster.toml is read too, else readLock or readLockText, " +
      "or previousLock to read a lock that is replaced as written",
  );
  // So is a command's own parse, by any parser.
  const json = 'import { readFileSync } from "node:fs";\nexport const e = JSON.parse(readFileSync("cluster.lock.toml", "utf8"));';
  assert.deepEqual(
    refusals(new Map([...files, ["cli/commands/y.mjs", json]])).map((refusal) => [refusal.file, refusal.kind]),
    [["cli/commands/y.mjs", "reader"], ["cli/test/x.test.mjs", "reader"]],
  );
});

test("a reader that parses no file of its name is refused, and over the whole tree, one that is not a tracked script", () => {
  const readers = [{ name: "x.lock", reader: "r.mjs", through: "readX", decision: "a decision" }];
  const reads = 'import { readFileSync } from "node:fs";\nexport const t = readFileSync("x.lock", "utf8");';
  const unread = (files, whole) =>
    refusals(new Map(Object.entries(files)), undefined, { readers, whole }).map((refusal) => [refusal.file, refusal.kind, refusal.reason]);
  assert.deepEqual(unread({ "r.mjs": reads }, false), [
    ["r.mjs", "unread", 'READERS names this script the reader of a file whose name ends in "x.lock", and it parses none: correct the row, or remove it'],
  ]);
  // A set of scripts that is not the tree says nothing of a reader not in it.
  assert.deepEqual(unread({ "s.mjs": reads }, false), []);
  assert.deepEqual(unread({ "s.mjs": reads }, true), [
    ["r.mjs", "unread", 'READERS names r.mjs the reader of a file whose name ends in "x.lock", and it is not a tracked script: correct the row, or remove it'],
  ]);
  assert.deepEqual(unread({ "r.mjs": `${reads}\nexport const u = JSON.parse(t);` }, true), []);
});

// ── The rail on the real tree ─────────────────────────────────────────────

test("the shipped tree parses every file with a parser it reads, or says why not, and the rail reads what it reads", () => {
  const files = program();
  const flow = readFlow(files);
  assert.deepEqual(refusals(files, flow, { whole: true }).map((p) => `${p.file}:${p.line}: ${p.reason}`), []);

  // The lock's reader parses it for the scripts that name it: the rail
  // follows a read from where the file is named into the module that parses
  // it. A command that acts on a cluster names its directory, and
  // `readResolvedCluster` (cli/lib/cluster/cluster-lock.mjs) names the file.
  const lock = READERS.find((row) => row.name === "cluster.lock.toml");
  const askers = new Set(flow.parses
    .filter((parse) => parse.sinkFile === lock.reader && parse.names.some((name) => name.toLowerCase().endsWith(lock.name)))
    .map((parse) => parse.readFile));
  for (const asker of ["cli/commands/cluster.mjs", "cli/commands/init.mjs", "cli/lib/cluster/cluster-lock.mjs", "lint/bundle-isolation.mjs"]) {
    assert.ok(askers.has(asker), `${asker} reads the lock through ${lock.reader}, and the rail does not follow it there`);
  }

  // Each directory that reads files reads some with a parser, and the rail
  // finds those reads: a rail that read none would pass on any tree.
  const parsedReads = new Map();
  for (const read of flow.reads) {
    if (!read.names.some((name) => formatsOf(name).surely.length > 0)) continue;
    const directory = read.file.split("/")[0];
    parsedReads.set(directory, (parsedReads.get(directory) ?? 0) + 1);
  }
  for (const directory of ["cli", "dev", "gen", "lint"]) {
    assert.ok((parsedReads.get(directory) ?? 0) > 0, `the rail reads no file with a parser in ${directory}/`);
  }

  // And it finds the matches it would refuse, each of which a marker
  // exempts with its reason, since none is refused above.
  const held = flow.matches.filter((match) => match.open || match.names.some((name) => {
    const formats = formatsOf(name);
    return formats.surely.length > 0 || formats.maybe.length > 0;
  }));
  assert.ok(held.length > 0, "the rail finds no match on the tree that a marker must exempt");
});
