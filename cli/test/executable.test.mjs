// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The file a command's name runs is found in one place, cli/lib/executable.mjs,
// and it is the file a process started by that name runs: each PATH below is
// asked of Node's spawn too, which asks the C library's execvp. The last two
// tests hold the tree to it: no script asks `which`, reads PATH's entries, or
// asks whether a file may be executed, anywhere else.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { parseScript, trackedScripts } from "../../lint/lib/scripts.mjs";
import { commandOnPath, isExecutableFile } from "../lib/executable.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MODULE = "cli/lib/executable.mjs";
/** A name no machine has a command of. */
const NAME = "cloister-stand-in";

/**
 * A directory of the test's own, which is the working directory while the test
 * runs, and what it holds: `program` writes one that prints a word.
 *
 * @param {import("node:test").TestContext} t
 */
function workingDirectory(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "executable-")));
  const before = process.cwd();
  t.after(() => {
    process.chdir(before);
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  /** @param {string} path beneath the directory @param {string} word @param {number} [mode] */
  const program = (path, word, mode = 0o755) => {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/sh\necho ${word}\n`, { mode });
    return file;
  };
  return { dir, program };
}

/**
 * What a process started as `command` with `env` prints, or null when no
 * program runs: none of the name, or none this process may execute.
 *
 * @param {string} command @param {Record<string, string>} env
 */
function started(command, env) {
  const run = spawnSync(command, [], { env, encoding: "utf8", timeout: 30_000 });
  if (run.error === undefined) return run.stdout.trim();
  const { code } = /** @type {NodeJS.ErrnoException} */ (run.error);
  if (code === "ENOENT" || code === "EACCES") return null;
  throw run.error;
}

test("the file found on PATH is the one a process started by the name runs", (t) => {
  const { dir, program } = workingDirectory(t);
  const words = new Map([
    [program(`first/${NAME}`, "first"), "first"],
    [program(`second/${NAME}`, "second"), "second"],
    [program(NAME, "here"), "here"],
  ]);
  const elsewhere = program("elsewhere/program", "elsewhere");
  // Each holds the name and no program of it.
  mkdirSync(join(dir, `directory/${NAME}`), { recursive: true });
  program(`unmarked/${NAME}`, "unmarked", 0o644);
  mkdirSync(join(dir, "dangling"));
  symlinkSync("nowhere", join(dir, `dangling/${NAME}`));
  // A link to a program, and a `..` after a link, which the kernel reads as
  // the directory above what the link names.
  mkdirSync(join(dir, "linked"));
  symlinkSync(elsewhere, join(dir, `linked/${NAME}`));
  words.set(join(dir, `linked/${NAME}`), "elsewhere");
  mkdirSync(join(dir, "far/target"), { recursive: true });
  words.set(program(`far/bin/${NAME}`, "far"), "far");
  program(`bin/${NAME}`, "near");
  symlinkSync(join(dir, "far/target"), join(dir, "link"));
  words.set(`${dir}/link/../bin/${NAME}`, "far");

  const at = (/** @type {string[]} */ ...entries) => entries.map((entry) => join(dir, entry)).join(":");
  /** @type {[name: string, PATH: string, found: string | null][]} */
  const rows = [
    ["the first of two", at("first", "second"), join(dir, `first/${NAME}`)],
    ["the one the order puts first", at("second", "first"), join(dir, `second/${NAME}`)],
    ["past a directory of the name", at("directory", "second"), join(dir, `second/${NAME}`)],
    ["past a file with no execute permission", at("unmarked", "second"), join(dir, `second/${NAME}`)],
    ["past a link to nothing", at("dangling", "second"), join(dir, `second/${NAME}`)],
    ["past a directory that is not there", at("absent", "second"), join(dir, `second/${NAME}`)],
    ["past an entry that is a file", at("elsewhere/program", "second"), join(dir, `second/${NAME}`)],
    ["a link to a program, by the link", at("linked", "second"), join(dir, `linked/${NAME}`)],
    ["a `..` after a link, as the kernel reads it", `${dir}/link/../bin`, `${dir}/link/../bin/${NAME}`],
    ["an entry that ends in a slash", `${dir}/first/`, join(dir, `first/${NAME}`)],
    ["a relative entry, against the working directory", "second", join(dir, `second/${NAME}`)],
    ["an empty entry first, the working directory", `:${at("first")}`, join(dir, NAME)],
    ["an empty entry last", `${at("absent")}:`, join(dir, NAME)],
    ["an empty entry between two", `${at("absent")}::${at("first")}`, join(dir, NAME)],
    ["an empty PATH, which is one empty entry", "", join(dir, NAME)],
    ["none", at("absent"), null],
    ["a directory of the name alone", at("directory"), null],
    ["a file with no execute permission alone", at("unmarked"), null],
  ];
  for (const [name, PATH, found] of rows) {
    assert.equal(commandOnPath(NAME, { PATH }), found, name);
    assert.equal(started(NAME, { PATH }), found === null ? null : words.get(found), `spawn, ${name}`);
  }
});

test("a command with a slash in it is a path, and PATH is not read for it", (t) => {
  const { dir, program } = workingDirectory(t);
  const here = program(NAME, "here");
  const PATH = dirname(program(`on-path/${NAME}`, "on PATH"));
  mkdirSync(join(dir, "a-directory"));
  program("unmarked", "unmarked", 0o644);
  /** @type {[command: string, found: string | null, word: string | null][]} */
  const rows = [
    [here, here, "here"],
    [`./${NAME}`, `${dir}/./${NAME}`, "here"],
    [`on-path/${NAME}`, join(dir, `on-path/${NAME}`), "on PATH"],
    [`absent/${NAME}`, null, null],
    [`./unmarked`, null, null],
    [`./a-directory`, null, null],
  ];
  for (const [command, found, word] of rows) {
    assert.equal(commandOnPath(command, { PATH }), found, command);
    assert.equal(started(command, { PATH }), word, `spawn, ${command}`);
  }
});

test("with PATH unset nothing is found, and a link that loops is passed over", (t) => {
  const { dir, program } = workingDirectory(t);
  // The two answers that are not execvp's. The C library's default path, which
  // Node does not name, holds a shell.
  assert.equal(commandOnPath("sh", {}), null);
  assert.equal(spawnSync("sh", ["-c", "echo ran"], { env: {}, encoding: "utf8", timeout: 30_000 }).stdout, "ran\n");

  mkdirSync(join(dir, "loop"));
  symlinkSync(NAME, join(dir, `loop/${NAME}`));
  const next = program(`next/${NAME}`, "next");
  const PATH = `${dir}/loop:${dir}/next`;
  assert.equal(commandOnPath(NAME, { PATH }), next);
  const shell = spawnSync("/bin/sh", ["-c", NAME], { env: { PATH }, encoding: "utf8", timeout: 30_000 });
  assert.equal(shell.stdout, "next\n", shell.stderr);
});

test("a file this process may run is a regular file it may execute, reached by a link or not", (t) => {
  const { dir, program } = workingDirectory(t);
  const file = program("program", "ran");
  symlinkSync(file, join(dir, "link"));
  symlinkSync("nowhere", join(dir, "dangling"));
  program("unmarked", "unmarked", 0o644);
  mkdirSync(join(dir, "directory"));
  /** @type {[path: string, may: boolean][]} */
  const rows = [
    ["program", true],
    ["link", true],
    ["unmarked", false],
    ["directory", false],
    ["dangling", false],
    ["absent", false],
    ["program/beneath", false],
  ];
  for (const [path, may] of rows) assert.equal(isExecutableFile(join(dir, path)), may, path);
});

/** The name a property access, an element access by a literal or an identifier gives, or null. */
const nameOf = (/** @type {ts.Node} */ node) =>
  ts.isIdentifier(node) ? node.text
    : ts.isPropertyAccessExpression(node) ? node.name.text
      : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text
        : null;

/** Whether `node`, or an expression it is made of, names PATH. */
function namesPath(/** @type {ts.Node} */ node) {
  return nameOf(node) === "PATH" || (ts.forEachChild(node, (child) => namesPath(child) || undefined) ?? false);
}

/**
 * Each place a script looks a command up for itself, read with TypeScript's
 * parser: a call given the program name `which`; `PATH`, or an expression made
 * from it, split into its entries; and a read of `X_OK`, the question whether
 * a file may be executed. A value read into a variable is not followed.
 *
 * @param {string} path @param {string} text
 * @returns {string[]} each as `line: what`
 */
function lookups(path, text) {
  const source = parseScript(path, text);
  /** @type {string[]} */
  const found = [];
  const visit = (/** @type {ts.Node} */ node) => {
    const at = (/** @type {string} */ what) =>
      found.push(`${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${what}`);
    if (ts.isCallExpression(node)) {
      const [first] = node.arguments;
      if (first !== undefined && ts.isStringLiteralLike(first) && first.text === "which") at("asks `which`");
      if ((ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression)) &&
        nameOf(node.expression) === "split" && namesPath(node.expression.expression)) at("splits PATH");
    } else if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === "X_OK") {
      at("reads X_OK");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("no tracked script looks a command up for itself", () => {
  // A declaration file says what a module holds, and looks nothing up; this
  // one spells each lookup it reads for.
  const scripts = trackedScripts(ROOT).filter((file) => !/\.d\.[cm]?ts$/.test(file) && file !== "cli/test/executable.test.mjs");
  const found = Object.fromEntries(scripts
    .map((file) => [file, lookups(file, readFileSync(resolve(ROOT, file), "utf8")).map((line) => line.replace(/^\d+: /, ""))])
    .filter(([, lines]) => lines.length > 0));
  assert.deepEqual(found, { [MODULE]: ["reads X_OK", "splits PATH"] },
    `ask commandOnPath or isExecutableFile instead (${MODULE})`);
});

test("each way of looking a command up is read, in code and not in text", () => {
  const found = (/** @type {string} */ text, path = "a.mjs") => lookups(path, text).map((line) => line.replace(/^\d+: /, ""));
  assert.deepEqual(found([
    'execFileSync("which", [name]);',
    "spawnSync(`which`, [name]);",
    'run("which", [name], { encoding: "utf8" }).trim();',
    'process.env.PATH.split(":");',
    '(process.env.PATH ?? "").split(delimiter);',
    'String(env["PATH"] || "").split(delimiter);',
    "env.PATH?.split(delimiter);",
    "accessSync(file, constants.X_OK);",
    'import { X_OK } from "node:constants";',
    'accessSync(file, constants["X_OK"]);',
  ].join("\n")), [
    "asks `which`", "asks `which`", "asks `which`",
    "splits PATH", "splits PATH", "splits PATH", "splits PATH",
    "reads X_OK", "reads X_OK", "reads X_OK",
  ]);
  assert.deepEqual(found("const first: string = env.PATH!.split(\":\")[0]!;", "a.ts"), ["splits PATH"]);
  assert.deepEqual(found([
    'commandOnPath("wrangler", { PATH: `${bin}:${process.env.PATH}` });',
    'const env = { PATH: "/usr/bin:/bin" };',
    'line.split(":");',
    'spawnSync("git", ["which"]);',
    '// execFileSync("which", [name]) and constants.X_OK, in a comment',
    'const text = "process.env.PATH.split(\':\')";',
  ].join("\n")), []);
});
