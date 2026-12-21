// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests of lint:harness-target-literals (cloister-742e19, ADR-0057): a
// provider's literal in the harness path's code is refused, and one in a
// comment is not. The rail reads the scripts git tracks, so each case is a
// repository of its own (./fixtures/repository.mjs), and the shipped tree is
// read as it is.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { codeText, findViolations, PROVIDER_PATTERNS, SCANNED, scannedFiles } from "../harness-target-literals.mjs";
import { isScript, SCRIPT_PATHSPECS } from "../lib/scripts.mjs";
import { trackedFiles } from "../lib/tracked-files.mjs";
import { repository } from "./fixtures/repository.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// ── The shipped tree ──────────────────────────────────────────────────────

test("the shipped tree has no provider literals in code", () => {
  assert.deepEqual(findViolations(ROOT), []);
});

test("it actually scans something, and for real patterns", () => {
  // Guards the vacuous-pass failure mode: a rail that looked at nothing.
  assert.ok(scannedFiles(ROOT).length > 0);
  assert.ok(PROVIDER_PATTERNS.length > 0);
  for (const rel of scannedFiles(ROOT)) {
    assert.ok(readFileSync(resolve(ROOT, rel), "utf8").length > 0, `${rel} is non-empty`);
  }
});

test("every scanned path names a tracked script", () => {
  // A path that names none reads nothing, and passes: a file renamed or
  // removed would leave the rail looking where nothing is.
  for (const path of SCANNED) {
    assert.ok(trackedFiles(ROOT, path).some(isScript), `${path} names a tracked script`);
  }
});

test("the shipped scan reads cli/lib/harness's modules", () => {
  const scanned = new Set(scannedFiles(ROOT));
  for (const f of ["launch.mjs", "skills.mjs", "targets.mjs"]) {
    assert.ok(scanned.has(`cli/lib/harness/${f}`), `cli/lib/harness/${f} is scanned`);
  }
});

// ── Code and comments ─────────────────────────────────────────────────────

test("a provider literal in CODE is caught after each scanned file's own text", (t) => {
  // Each scanned file is copied into a repository of its own with the literal
  // after its text, so whatever a file ends with, what follows it is read as
  // code. The file is never written in place: a run stopped before the
  // restore leaves a tracked file changed, and a test that reads it meanwhile
  // reads the change.
  for (const rel of scannedFiles(ROOT)) {
    const text = readFileSync(resolve(ROOT, rel), "utf8");
    const root = repository(t, { [rel]: `${text}\nconst LEAK = process.env.ANTHROPIC_API_KEY;\n` });
    const hits = findViolations(root);
    assert.equal(hits.length, 1, `${rel}: one finding`);
    assert.equal(hits[0].pattern.toLowerCase(), "anthropic");
    assert.equal(hits[0].line, text.split("\n").length + 1, `${rel}: the finding is the line added`);
  }
});

test("a provider name in a COMMENT is exempt after each scanned file's own text", (t) => {
  // Usage examples naming both harnesses are documentation worth keeping; a
  // rail that forced deleting them would earn a blanket suppression. A JSDoc
  // comment, which the parser keeps as a node of its own, is a comment too.
  const comments = [
    "// example: export ANTHROPIC_BASE_URL=...",
    "/* openai too */",
    "/** Codex reads CODEX_HOME. */",
    "const documented = 1;",
    "",
  ].join("\n");
  for (const rel of scannedFiles(ROOT)) {
    const text = readFileSync(resolve(ROOT, rel), "utf8");
    const root = repository(t, { [rel]: `${text}\n${comments}` });
    assert.deepEqual(findViolations(root), [], rel);
  }
});

test("a provider URL in a STRING is caught — its `//` is not a comment", (t) => {
  // The pre-#204 constant, verbatim. A per-line indexOf("//") cut the line at
  // `https:` and the literal this rail exists for passed clean.
  const root = repository(t, {
    "dev/harness-dev.mjs": 'const UPSTREAM = "https://api.anthropic.com";\n',
  });
  const hits = findViolations(root);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].file, "dev/harness-dev.mjs");
  assert.equal(hits[0].line, 1);
});

test("a comment beside a string, a regex, a division or a template is a comment, and they are code", (t) => {
  // A scan of the text guesses whether a `/` opens a regex, and after `++`
  // it guessed one: the regex ran to the comment's first slash, and the
  // comment's words were read as code. Where a template's expression holds a
  // comment, it read the comment as part of the template.
  const root = repository(t, {
    "dev/harness-dev.mjs": [
      "const URL_RE = /^https?:\\/\\//; // export OPENAI_BASE_URL=… is documentation",
      'const sep = "//"; /* anthropic, in a block comment */',
      "const tpl = `${sep}`; // codex",
      "let count = 0;",
      "const half = count++ / 2; // anthropic, after a division",
      "const inner = `${/* openai, inside a template's expression */ sep}`;",
      "/*",
      "  CODEX_HOME=~/.codex   (multi-line block comment)",
      "*/",
      "",
    ].join("\n"),
  });
  assert.deepEqual(findViolations(root), []);
});

test("a harness's name written as a template is caught, as it is in either quote", (t) => {
  const root = repository(t, {
    "cli/lib/harness/launch.mjs": ["const a = `claude`;", "const b = `codex`;", 'const c = "codex";', "const d = 'claude';", ""].join("\n"),
  });
  assert.deepEqual(
    findViolations(root).map((hit) => `${hit.line} ${hit.pattern}`),
    ["1 `claude`", "2 `codex`", '3 "codex"', "4 'claude'"],
  );
});

test("codeText keeps each token and each line's end, and blanks the rest", () => {
  const text = 'const a = "x"; // b\n/* c\n */ let d = `e${f}`;\n';
  const code = codeText("cli/lib/harness/launch.mjs", text);
  assert.equal(code.length, text.length);
  assert.deepEqual(code.split("\n").map((line) => line.trimEnd()), ['const a = "x";', "", "    let d = `e${f}`;", ""]);
});

// ── What it reads ─────────────────────────────────────────────────────────

test("cli/lib/harness/* is scanned — the harness logic lives there now", (t) => {
  // The rail used to list two files; the harness moved, and a key read in
  // launch.mjs passed clean because nothing looked at it.
  const root = repository(t, {
    "cli/lib/harness/launch.mjs": "const key = process.env.ANTHROPIC_API_KEY;\n",
    "cli/lib/harness/a-file-added-later.mjs": 'export const ENV = "CODEX_HOME";\n',
  });
  const hits = findViolations(root).map((h) => `${h.file}:${h.line}`);
  assert.deepEqual(hits, [
    "cli/lib/harness/a-file-added-later.mjs:1",
    "cli/lib/harness/launch.mjs:1",
  ]);
});

test("a directory beside a scanned one is not read, though its name begins with the scanned one's", (t) => {
  const root = repository(t, {
    "cli/lib/harness/launch.mjs": "export const ok = 1;\n",
    "cli/lib/harness-notes/key.mjs": 'const key = "anthropic";\n',
  });
  assert.deepEqual(findViolations(root), []);
});

test("every script under a scanned directory is read, whatever its ending, and no other file", (t) => {
  // The rail read three endings, so a `.cjs` or `.mts` module beside the
  // harness passed clean. A script is what lint/lib/scripts.mjs says one is.
  const files = { "cli/lib/harness/notes.md": "The anthropic service.\n" };
  for (const spec of SCRIPT_PATHSPECS) files[`cli/lib/harness/later${spec.slice(1)}`] = 'export const service = "anthropic";\n';
  const root = repository(t, files);
  assert.deepEqual(findViolations(root).map((hit) => hit.file), Object.keys(files).filter(isScript).sort());
});

test("a file git does not track is not read", (t) => {
  // The rail reads the tree, what git tracks: a scratch file beside the
  // harness is no part of it until it is added.
  const files = {
    "cli/lib/harness/launch.mjs": "export const ok = 1;\n",
    "cli/lib/harness/scratch.mjs": 'const key = "anthropic";\n',
  };
  assert.deepEqual(findViolations(repository(t, files, { untracked: ["cli/lib/harness/scratch.mjs"] })), []);
  assert.deepEqual(findViolations(repository(t, files)).map((hit) => hit.file), ["cli/lib/harness/scratch.mjs"]);
});

test("the commands that are the doors to the harness path are scanned", (t) => {
  // `cloister skills` read one provider's state directory whatever harness
  // the cluster declared, in a file the rail did not read.
  const root = repository(t, {
    "cli/commands/skills.mjs": "const dir = process.env.CLAUDE_CONFIG_DIR;\n",
    "cli/commands/run.mjs": 'const bin = "codex";\n',
    "cli/commands/another.mjs": 'const service = "anthropic";\n',
  });
  assert.deepEqual(findViolations(root).map((h) => `${h.file}:${h.line}`), [
    "cli/commands/run.mjs:1",
    "cli/commands/skills.mjs:1",
  ]);
  const scanned = new Set(scannedFiles(ROOT));
  for (const f of ["run.mjs", "skills.mjs"]) {
    assert.ok(scanned.has(`cli/commands/${f}`), `cli/commands/${f} is scanned`);
  }
});
