// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/README.md has a row for each part of the gate.
//
// `task lint` is a list of tasks. What each holds was written by hand in
// CLAUDE.md, where nothing held the two together (ADR-0087, "Not done"), and 16
// of the 55 tasks were not there. The page is held to the list: each task `lint`
// depends on is named in the first cell of one row of a table headed `Rail`, and
// each name there, in a code span, is something there is:
//
//   - a task Task lists;
//   - a test the gate runs, or another file git tracks;
//   - a job of the CI workflow.
//
// So a rail added to the gate needs its row, and one renamed or removed takes
// its row with it. An ADR a row gives as its rail's origin is a decision in
// force. What a row says of its rail is for its reviewer.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { IN_FORCE, readAdrs } from "../../gen/adr-index.mjs";
import { ciWorkflow, gateRunners } from "../lib/evidence.mjs";
import { tablesHeaded, textOf } from "../lib/markdown.mjs";
import { taskGraph } from "../lib/taskfiles.mjs";
import { trackedFiles } from "../lib/tracked-files.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const PAGE = "lint/README.md";

/**
 * What is wrong with the page `text`: its rows against `parts`, the tasks the
 * gate depends on, and `unknown`, which says why a name is nothing there is, or
 * null.
 */
function problems(text, parts, unknown) {
  const found = [];
  const lineOf = new Map();
  for (const { line, pieces } of tablesHeaded(text, "Rail").flatMap((table) => table.rows.map(([cell]) => cell))) {
    const names = pieces.filter((piece) => piece.kind === "code").map((piece) => piece.text);
    if (!names.some((name) => unknown(name) === null)) found.push(`line ${line}: the row names no task, test, file or CI job`);
    for (const name of names) {
      const why = unknown(name);
      if (why !== null) found.push(`line ${line}: ${name} ${why}`);
      else if (parts.includes(name) && lineOf.has(name)) found.push(`line ${line}: ${name} has a row on line ${lineOf.get(name)} too`);
      else lineOf.set(name, line);
    }
  }
  for (const part of parts) if (!lineOf.has(part)) found.push(`\`task lint\` runs ${part}, which has no row`);
  return found;
}

/** Each ADR a row of the page `text` gives as its rail's origin and that is not in force, by `statuses`, each ADR's by its name. */
function notInForce(text, statuses) {
  return tablesHeaded(text, "Rail").flatMap((table) => table.rows.map((row) => row.at(-1))).flatMap(({ line, pieces }) =>
    [...textOf(pieces).matchAll(/ADR-\d{4}/g)]
      .map(([adr]) => ({ adr, status: statuses.get(adr) ?? "no ADR" }))
      .filter(({ status }) => !IN_FORCE.includes(status))
      .map(({ adr, status }) => `line ${line}: ${adr} is ${status}`));
}

/** Why `name` is none of this repository's tasks, tests, files or CI jobs, or null when it is one. */
function namesOf(root) {
  const tasks = taskGraph(root);
  const files = new Set(trackedFiles(root));
  const jobs = ciWorkflow(root).jobs ?? {};
  const runner = gateRunners(root);
  return (name) => {
    if (files.has(name)) return /\.test\.[^./]+$/.test(name) && runner(name) === null ? "is a test no gate runs" : null;
    return tasks.has(name) || Object.hasOwn(jobs, name) ? null : "is no task, no file git tracks and no CI job";
  };
}

test("each part of `task lint` has a row in lint/README.md, and each row names something there is", () => {
  const parts = taskGraph(REPO_ROOT).get("lint").deps;
  assert.ok(parts.includes("lint:layers"), "the gate's parts are read");
  assert.deepEqual(problems(readFileSync(join(REPO_ROOT, PAGE), "utf8"), parts, namesOf(REPO_ROOT)), []);
});

test("a part with no row or two, and a row that names nothing there is, are each named", () => {
  const page = [
    "| Rail | What it holds |", "|---|---|",
    "| `a:check` | one |",
    "| two names (`b:check`, `test/b.test.mjs`) | two |",
    "| `a:check` | again |",
    "| no name | three |",
    "| `gone` | four |",
    "| beside one there is, `gone` and `a-job` | five |",
    "",
    "| Directory | Holds |", "|---|---|",
    "| `elsewhere` | no rail |",
  ].join("\n");
  const there = new Set(["a:check", "b:check", "c:check", "test/b.test.mjs", "a-job"]);
  assert.deepEqual(problems(page, ["a:check", "b:check", "c:check"], (name) => (there.has(name) ? null : "is nothing")), [
    "line 5: a:check has a row on line 3 too",
    "line 6: the row names no task, test, file or CI job",
    "line 7: the row names no task, test, file or CI job",
    "line 7: gone is nothing",
    "line 8: gone is nothing",
    "`task lint` runs c:check, which has no row",
  ]);
});

test("an ADR a row gives as its rail's origin is a decision in force", () => {
  const page = [
    "| Rail | What it holds | Origin |", "|---|---|---|",
    "| `a:check` | what ADR-0003 says | ADR-0001, ADR-0002 |",
    "| `b:check` | two | ADR-0002 / ADR-0003 §4 |",
    "| `c:check` | three | `cloister-ca2582`, [ADR-0004](docs/adr/0004-d.md) |",
  ].join("\n");
  assert.deepEqual(notInForce(page, new Map([["ADR-0001", "Accepted"], ["ADR-0002", "Amended"], ["ADR-0003", "Proposed"]])), [
    "line 4: ADR-0003 is Proposed",
    "line 5: ADR-0004 is no ADR",
  ]);
  const statuses = new Map(readAdrs().map(({ number, status }) => [`ADR-${number}`, status]));
  assert.deepEqual(notInForce(readFileSync(join(REPO_ROOT, PAGE), "utf8"), statuses), []);
});

test("a name is read as a task, a file, a test the gate runs or a CI job", () => {
  const unknown = namesOf(REPO_ROOT);
  for (const name of ["lint:layers", "rs:audit", "lint/layers.mjs", "lint/test/layers.test.mjs", "test/router.test.ts", "ci-ok"]) {
    assert.equal(unknown(name), null, name);
  }
  assert.equal(unknown("lint:nothing"), "is no task, no file git tracks and no CI job");
  const unrun = trackedFiles(REPO_ROOT, "test/perf/*.test.ts")[0];
  assert.equal(unknown(unrun), "is a test no gate runs");
});
