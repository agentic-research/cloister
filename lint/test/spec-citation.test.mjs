// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for lint:spec-citation (cloister-e83a33).
//
// The rail has two halves split by portability: the form check runs
// everywhere, and the existence check needs a ley-line-open checkout. These
// tests run the existence half against a checkout of their own, so both halves
// run wherever the tests do, and against the real checkout where there is one.
//
// A citation in this file is built from SPEC_ALIAS, never written out: the rail
// reads this file too.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { repository } from "./fixtures/repository.mjs";
import {
  ALLOW_MARKER,
  BEAD_STORE,
  SPEC_ALIAS,
  SPEC_REAL_SUBPATH,
  citationFormProblem,
  citationProblems,
  citationsIn,
  findCitations,
  lloRoot,
  resolveCitation,
} from "../spec-citation.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RAIL = join(ROOT, "lint/spec-citation.mjs");

/**
 * A ley-line-open checkout whose spec holds `files`, each written empty,
 * removed once the test ends.
 */
function checkout(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "llo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, SPEC_REAL_SUBPATH), { recursive: true });
  for (const file of files) {
    const at = join(dir, SPEC_REAL_SUBPATH, file);
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, "");
  }
  return dir;
}

/** A citation of `path` under the spec, at line 1 of a file the marker does not touch. */
function cited(path, { allowed = false } = {}) {
  return { file: "docs/x.md", line: 1, path: `${SPEC_ALIAS}${path}`, allowed };
}

/** Where no checkout is. */
function nowhere(t) {
  const dir = mkdtempSync(join(tmpdir(), "no-llo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "ley-line-open");
}

// ── What it reads ─────────────────────────────────────────────────────────

test("it reads every file git tracks as text, but the bead store", (t) => {
  // The rail read seven directories and three files from the disk, by their
  // endings: it missed the tests' citations and the changelog's, and read
  // files git does not track.
  const cite = (name) => `${SPEC_ALIAS}${name}/v1/`;
  const root = repository(
    t,
    {
      ".gitattributes": "*.bin -text\n",
      "CHANGELOG.md": `- conforms to \`${cite("changelog")}\`\n`,
      "changes/cloister-abc123.md": `### 2026-12 — x\n\n- ${cite("fragment")}\n`,
      "test/routes/x.test.ts": `// Spec: ${cite("test")}\n`,
      "recipes/r/README.md": `See ${cite("recipe")}.\n`,
      "lint/Taskfile.yml": `desc: "${cite("taskfile")}"\n`,
      "schema/x.json": `{ "description": "${cite("json")}" }\n`,
      "src/scratch.ts": `// ${cite("untracked")}\n`,
      [`${BEAD_STORE}beads.jsonl`]: `{"description":"${cite("bead")}"}\n`,
      "fixtures/blob.bin": `${cite("not-text")}\n`,
    },
    { untracked: ["src/scratch.ts"] },
  );
  assert.deepEqual(
    findCitations(root).map((c) => `${c.file}:${c.line} ${c.path}`).sort(),
    [
      `CHANGELOG.md:1 ${cite("changelog")}`,
      `changes/cloister-abc123.md:3 ${cite("fragment")}`,
      `lint/Taskfile.yml:1 ${cite("taskfile")}`,
      `recipes/r/README.md:1 ${cite("recipe")}`,
      `schema/x.json:1 ${cite("json")}`,
      `test/routes/x.test.ts:1 ${cite("test")}`,
    ],
  );
});

test("the shipped tree holds citations to check, each in normal form", () => {
  // Guards the vacuous pass: a rail reporting clean because it read nothing
  // is the failure mode this repository keeps finding.
  const citations = findCitations(ROOT);
  assert.ok(citations.length > 10, `found ${citations.length} citations, expected many`);
  assert.deepEqual(
    citations.flatMap((c) => {
      const problem = citationFormProblem(c.path);
      return problem ? [`${c.file}:${c.line}: ${c.path} ${problem}`] : [];
    }),
    [],
  );
});

// ── Reading a citation out of prose ───────────────────────────────────────

test("dots that end a citation are the text's: a sentence's end, or an ellipsis", () => {
  // One stripped dot read an ellipsis as a step out of the spec, to the
  // checkout's rs/ll-core, which exists whatever the citation meant.
  const text = [
    `Spec: ${SPEC_ALIAS}build-cache/v1/wire/digest-encoding.md.`,
    `The specs, \`${SPEC_ALIAS}...\`, are LLO's.`,
    `Under ${SPEC_ALIAS}execution/v1/..`,
  ].join("\n");
  assert.deepEqual(
    citationsIn("src/x.ts", text).map((c) => `${c.line} ${c.path}`),
    [
      `1 ${SPEC_ALIAS}build-cache/v1/wire/digest-encoding.md`,
      `2 ${SPEC_ALIAS}`,
      `3 ${SPEC_ALIAS}execution/v1/`,
    ],
  );
});

test("a citation ends at the first character no path holds", () => {
  const text = [
    `(\`${SPEC_ALIAS}a/v1/README.md\`)`,
    `${SPEC_ALIAS}a/v1/README.md:12, then`,
    `"${SPEC_ALIAS}a/v1/README.md#digest-encoding"`,
    `${SPEC_ALIAS}a/v1/README.md §"Digest encoding"`,
  ].join("\r\n");
  const paths = citationsIn("docs/x.md", text).map((c) => c.path);
  assert.deepEqual(paths, Array(4).fill(`${SPEC_ALIAS}a/v1/README.md`));
});

test("the allow marker allows a citation on its line or the line below, and no other", () => {
  const text = [
    `<!-- ${ALLOW_MARKER} planned, not shipped -->`,
    `(\`${SPEC_ALIAS}below/v1/\`)`,
    `(\`${SPEC_ALIAS}two-below/v1/\`)`,
    `${SPEC_ALIAS}same-line/v1/ <!-- ${ALLOW_MARKER} planned -->`,
  ].join("\n");
  assert.deepEqual(
    citationsIn("docs/plan.md", text).map((c) => [c.path, c.allowed]),
    [
      [`${SPEC_ALIAS}below/v1/`, true],
      [`${SPEC_ALIAS}two-below/v1/`, false],
      [`${SPEC_ALIAS}same-line/v1/`, true],
    ],
  );
});

// ── Form: portable, runs everywhere ───────────────────────────────────────

test("a citation is written in normal form, so none steps out of the spec", () => {
  for (const path of ["", "a/v1/", "a/v1", "a/v1/README.md"]) {
    assert.equal(citationFormProblem(`${SPEC_ALIAS}${path}`), null, path);
  }
  assert.equal(citationFormProblem(`${SPEC_ALIAS}a/./v1/`), `is not in normal form: cite it as ${SPEC_ALIAS}a/v1/`);
  assert.equal(citationFormProblem(`${SPEC_ALIAS}a//v1`), `is not in normal form: cite it as ${SPEC_ALIAS}a/v1`);
  assert.equal(citationFormProblem(`${SPEC_ALIAS}a/../b/`), `is not in normal form: cite it as ${SPEC_ALIAS}b/`);
  // Each of these resolves in a checkout, to a place that is no spec: a crate
  // beside the spec, and the workspace's manifest.
  assert.equal(citationFormProblem(`${SPEC_ALIAS}../core/`), "steps out of the spec: its normal form is core/");
  assert.equal(
    citationFormProblem(`${SPEC_ALIAS}a/../../../Cargo.toml`),
    "steps out of the spec: its normal form is ../Cargo.toml",
  );
});

test("the form is checked with or without a checkout, and the marker does not lift it", (t) => {
  const citations = [cited("a/v1/"), cited("a/../b/"), cited("c/./v1/", { allowed: true })];
  for (const required of [false, true]) {
    const { problems } = citationProblems(citations, { llo: nowhere(t), required });
    assert.deepEqual(problems, [
      `docs/x.md:1: ${SPEC_ALIAS}a/../b/ is not in normal form: cite it as ${SPEC_ALIAS}b/`,
      `docs/x.md:1: ${SPEC_ALIAS}c/./v1/ is not in normal form: cite it as ${SPEC_ALIAS}c/v1/`,
    ]);
  }
});

// ── Existence: against a checkout ─────────────────────────────────────────

test("each citation the marker does not allow resolves to a file or directory in the checkout", (t) => {
  const llo = checkout(t, ["a/v1/README.md"]);
  const report = citationProblems(
    [
      cited(""),
      cited("a/v1/"),
      cited("a/v1"),
      cited("a/v1/README.md"),
      cited("a/v1/README.md/"),
      cited("b/v1/"),
      cited("c/v1/", { allowed: true }),
      cited("a/v1/./README.md"),
    ],
    { llo, required: true },
  );
  assert.equal(report.existence, "checked");
  assert.equal(report.allowed, 1);
  assert.deepEqual(report.problems, [
    `docs/x.md:1: ${SPEC_ALIAS}a/v1/./README.md is not in normal form: cite it as ${SPEC_ALIAS}a/v1/README.md`,
    `docs/x.md:1: ${SPEC_ALIAS}a/v1/README.md/ resolves to nothing, at ${join(llo, SPEC_REAL_SUBPATH, "a/v1/README.md/")}`,
    `docs/x.md:1: ${SPEC_ALIAS}b/v1/ resolves to nothing, at ${join(llo, SPEC_REAL_SUBPATH, "b/v1/")}`,
  ]);
});

test("with no checkout the existence check is skipped, or missing when it is required", (t) => {
  const citations = [cited("b/v1/")];
  assert.deepEqual(citationProblems(citations, { llo: nowhere(t), required: false }), {
    problems: [],
    existence: "skipped",
    allowed: 0,
  });
  assert.deepEqual(citationProblems(citations, { llo: nowhere(t), required: true }), {
    problems: [],
    existence: "missing",
    allowed: 0,
  });
});

test("the rail fails on what it finds, and on a checkout CI requires and does not have", (t) => {
  const run = (env) => {
    const environment = { ...process.env, ...env };
    if (!("CLOISTER_LLO_REQUIRED" in env)) delete environment.CLOISTER_LLO_REQUIRED;
    const result = spawnSync(process.execPath, [RAIL], { cwd: ROOT, env: environment, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.error, undefined);
    return result;
  };
  const skipped = run({ CLOISTER_LLO_ROOT: nowhere(t) });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stdout, /existence check SKIPPED/);

  const missing = run({ CLOISTER_LLO_ROOT: nowhere(t), CLOISTER_LLO_REQUIRED: "1" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /CLOISTER_LLO_REQUIRED=1 and no ley-line-open checkout at /);

  // A checkout whose spec holds nothing: every citation but the root resolves
  // to nothing there.
  const empty = run({ CLOISTER_LLO_ROOT: checkout(t, []) });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /citation\(s\) to fix/);
  assert.match(empty.stderr, / resolves to nothing, at /);
});

test("every citation the marker does not allow resolves in the real checkout", (t) => {
  const llo = lloRoot();
  if (!existsSync(join(llo, SPEC_REAL_SUBPATH))) {
    t.skip(`no ley-line-open checkout at ${llo} (CI's llo-checked job runs the rail against one)`);
    return;
  }
  const report = citationProblems(findCitations(ROOT), { llo, required: true });
  assert.equal(report.existence, "checked");
  assert.deepEqual(report.problems, [], "a pointer to nothing reads as 'the spec is local' (ADR-0035)");
});

// ── Where the checkout is ─────────────────────────────────────────────────

test("citations resolve under LLO's real subpath, not a guessed one", () => {
  const abs = resolveCitation(`${SPEC_ALIAS}build-cache/v1/README.md`, "/x");
  assert.equal(abs, join("/x", SPEC_REAL_SUBPATH, "build-cache/v1/README.md"));
});

test("CLOISTER_LLO_ROOT overrides the default checkout location", () => {
  assert.equal(lloRoot({ CLOISTER_LLO_ROOT: "/somewhere/else" }), "/somewhere/else");
  assert.ok(lloRoot({}).startsWith(homedir()));
});
