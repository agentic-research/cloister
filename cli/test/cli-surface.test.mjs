// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The CLI surface declaration is the single source for `cloister --help` AND
// docs/reference/cli.md. These assert the properties that make that true — and
// that the declaration describes the CLI that actually exists.
//
// Why this file exists: `cloister run` shipped while printHelp hardcoded the
// command list and docs/reference/ had no CLI page at all. The verb was
// documented nowhere. A declaration only fixes that if something checks it
// still matches reality.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { COMMANDS, GLOBAL_OPTIONS, renderHelp } from "../surface.mjs";
import { render as renderReference } from "../../gen/cli-docs.mjs";
import { readImports } from "../../lint/lib/script-imports.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// That every declared command is dispatched is held by cli/test/flags.test.mjs,
// which runs each one through the real entry point: a command documented but
// not routed is a promise the tool does not keep.

test("`run` is declared, and names --repo as required", () => {
  // Non-vacuity plus the specific regression: this is the verb whose absence
  // from the docs prompted the declaration.
  const run = COMMANDS.find((c) => c.name === "run");
  assert.ok(run, "the run verb must be declared");
  const repo = run.flags?.find((f) => f.flag === "--repo");
  assert.ok(repo?.required, "--repo is the security boundary and must be marked required");
  assert.match(repo.summary, /absolute/i, "must say why a relative path is refused");
});

test("the rendered help lists every declared command", () => {
  const help = renderHelp();
  const missing = COMMANDS.filter((c) => !help.includes(`cloister ${c.name} `)).map((c) => c.name);
  assert.deepEqual(missing, [], `declared but absent from --help: ${missing}`);
});

test("the committed docs page matches the declaration", () => {
  // Same property the cli:docs:check gate enforces, asserted here too so a
  // developer sees it in the test run rather than only from the task. It used
  // to check only that each command had a section, so a stale flag, default or
  // summary passed here and failed only in the gate.
  const page = readFileSync(resolve(ROOT, "docs/reference/cli.md"), "utf8");
  const missing = COMMANDS.filter((c) => !page.includes(`## cloister ${c.name}`)).map((c) => c.name);
  assert.deepEqual(missing, [], `declared but absent from docs/reference/cli.md: ${missing}`);
  assert.equal(page, renderReference(), "docs/reference/cli.md is stale; regenerate it with `task cli:docs`");
});

test("global color controls appear in both terminal help and generated docs", () => {
  const help = renderHelp();
  const page = readFileSync(resolve(ROOT, "docs/reference/cli.md"), "utf8");
  for (const option of GLOBAL_OPTIONS) {
    assert.match(help, new RegExp(option.flag.replaceAll("-", "\\-")));
    assert.ok(page.includes(`\`${option.flag}\``), `${option.flag} is absent from the CLI docs`);
  }
});

test("the declaration carries no ANSI colour — colour belongs to the renderer", () => {
  // Colour in the help renderer is fine. Colour in the DECLARATION would leak
  // escape codes into the generated markdown, which is the one place they must
  // never appear. The CLI colours text with Node's util.styleText, through
  // cli/lib/output.mjs, and the declaration imports neither.
  const raw = readFileSync(resolve(ROOT, "cli/surface.mjs"), "utf8");
  const ESC = String.fromCharCode(27);
  assert.ok(!raw.includes(ESC), "escape sequences must not appear in the declaration");
  const colouring = readImports("cli/surface.mjs", raw).specifiers.filter((specifier) =>
    specifier === "node:util" || specifier === "util" ||
    resolve(ROOT, "cli", specifier) === resolve(ROOT, "cli/lib/output.mjs"));
  assert.deepEqual(colouring, [], "the declaration must not import what colours text");
});

test("cloister run calls the launch in its own process, and starts no program to read its flags again", () => {
  // A run handed to another program travels as text, in variables or
  // arguments: the shape of the confinement would rest on a name two programs
  // must agree on, and every test of the request would still pass.
  const file = "cli/commands/run.mjs";
  const { specifiers } = readImports(file, readFileSync(resolve(ROOT, file), "utf8"));
  assert.ok(specifiers.includes("../lib/harness/launch.mjs"), "it calls the launch");
  assert.deepEqual(specifiers.filter((specifier) => /^(node:)?child_process$/.test(specifier)), []);
});
