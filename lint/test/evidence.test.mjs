// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/lib/evidence.mjs: what a rail may cite as evidence. A cited test is one
// the gate runs to its end, a cited CI job one `ci-ok` fails on, and an exit
// names work. Each rule is broken once in a world the test states, and the
// readers of the repository's own files are held to them.
//
// Run with: node --test lint/test/evidence.test.mjs

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { CI_WORKFLOW, adrNumbers, ciWorkflow, evidenceIn, gateRunners, triggerProblem, vitestGlobs } from "../lib/evidence.mjs";
import { taskGraph, tasksRun } from "../lib/taskfiles.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function fixture(files, run) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-evidence-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const FILE = "t/a.test.mjs";
const HELPER = "t/helper.mjs";
const SOURCES = {
  [FILE]: [
    'import { describe, test } from "node:test";',
    'import { needsDocker } from "./helper.mjs";',
    'test("a", () => {});',
    'test("skipped", { skip: true }, () => {});',
    'test("twice", () => {});',
    'test("twice", () => {});',
    'describe("g", () => { test("b", () => {}); test("c", () => {}); });',
    'describe("h", () => { test("b", () => {}); });',
    'test("d", (t) => { needsDocker(t); });',
    "test(`of ${KINDS.length} kinds`, () => {});",
    'describe(NAME, () => { test("e", () => {}); });',
    "",
  ].join("\n"),
  [HELPER]: 'export function needsDocker(t) { t.skip("no docker"); }\n',
};
const WORKFLOW = {
  on: { pull_request: { branches: ["main"] } },
  jobs: {
    "ci-ok": { needs: ["kind"] },
    kind: { steps: [{ uses: "actions/checkout" }, { run: "task smoke" }] },
  },
};

/** The checks of a world of one test file and one CI job, with `overrides` in place of any part of it. */
const world = (overrides = {}) => evidenceIn("/no/such/root", {
  tracked: new Set(Object.keys(SOURCES)),
  runnerOf: (file) => (file === FILE ? "node" : null),
  workflow: WORKFLOW,
  tasks: new Set(["smoke"]),
  adrs: new Set(["ADR-0001"]),
  read: (file) => SOURCES[file],
  ...overrides,
});
const withJobs = (jobs) => ({ workflow: { ...WORKFLOW, jobs: { ...WORKFLOW.jobs, ...jobs } } });

test("a cited test is in a tracked file a gate runs", () => {
  const { testFile } = world();
  assert.deepEqual(testFile(FILE), []);
  assert.deepEqual(world({ tracked: new Set() }).testFile(FILE), [`cites ${FILE}, which is not a tracked file`]);
  assert.deepEqual(testFile(HELPER), [
    `cites ${HELPER}, which no gate runs: the Node runner does not discover it, and vitest.config.ts does not include it`,
  ]);
  assert.deepEqual(world().test("t/none.test.mjs", "a"), ["cites t/none.test.mjs, which is not a tracked file"]);
});

test("a cited title is one test's or one group's, alone or after the groups around it, and it runs to its end", () => {
  const { test: cites } = world();
  for (const title of ["a", "g", "h", "c", "g > b", "h > b", "g > c", "of ${KINDS.length} kinds"]) assert.deepEqual(cites(FILE, title), [], title);
  assert.deepEqual(cites(FILE, "z"), [`cites "z" in ${FILE}, which registers no test and no group of that title`]);
  // A group whose title its file computes is named by none, and its tests by their own.
  assert.deepEqual(cites(FILE, "e"), []);
  for (const title of ["", " > e"]) {
    assert.deepEqual(cites(FILE, title), [`cites ${JSON.stringify(title)} in ${FILE}, which registers no test and no group of that title`]);
  }
  assert.deepEqual(cites(FILE, "of 3 kinds"), [`cites "of 3 kinds" in ${FILE}, which registers no test and no group of that title`]);
  assert.deepEqual(cites(FILE, "twice"), [`cites "twice" in ${FILE}, which registers 2 of that title, at lines 5, 6`]);
  assert.deepEqual(cites(FILE, "b"), [`cites "b" in ${FILE}, which registers 2 of that title, at lines 7, 8`]);
  assert.deepEqual(cites(FILE, "skipped"), [
    `cites "skipped" at ${FILE}:4, which may not run, or may end without failing: its options set skip`,
  ]);
  assert.deepEqual(cites(FILE, "d"), [
    `cites "d" at ${FILE}:9, which may not run, or may end without failing: it hands its context to needsDocker at line 9, where it reads t.skip at line 1 of ${HELPER}`,
  ]);
  assert.deepEqual(world({ tracked: new Set([FILE]) }).test(FILE, "d"), [
    `cites "d" at ${FILE}:9, which may not run, or may end without failing: it hands its context to needsDocker at line 9, which this reader does not follow`,
  ]);
});

test("a cited CI job runs on every pull request, ci-ok fails when it fails, and a step of it runs exactly the cited task", () => {
  const job = (overrides, name = "kind") => world(overrides).job(name, "smoke");
  assert.deepEqual(job(), []);
  assert.deepEqual(job({}, "nope"), [`cites CI job nope, which ${CI_WORKFLOW} does not declare`]);
  const { kind } = WORKFLOW.jobs;
  assert.deepEqual(job(withJobs({ kind: { ...kind, if: "github.event_name == 'push'" } })), [
    `cites CI job kind, which runs only if "github.event_name == 'push'"`,
  ]);
  assert.deepEqual(job(withJobs({ kind: { ...kind, "continue-on-error": true } })), ["cites CI job kind, which sets continue-on-error"]);
  assert.deepEqual(job(withJobs({ "ci-ok": { needs: ["lint"] } })), [
    "cites CI job kind, which ci-ok does not need, so ci-ok passes when it fails",
  ]);
  assert.deepEqual(job({ tasks: new Set() }), ["cites task smoke, which Task does not list"]);
  assert.deepEqual(job(withJobs({ kind: { steps: [{ run: "task smoke -- --fast" }] } })), [
    "cites CI job kind for task smoke, and none of its steps runs exactly `task smoke`",
  ]);
  for (const step of [{ if: "always()" }, { "continue-on-error": true }, { "working-directory": "rs" }]) {
    assert.deepEqual(job(withJobs({ kind: { steps: [{ run: "task smoke", ...step }] } })), [
      "cites CI job kind for task smoke, whose step runs only on a condition, may fail, or runs from another directory",
    ]);
  }
  // One step that always runs it is enough, and a block of one line is that line.
  assert.deepEqual(job(withJobs({ kind: { steps: [{ run: "task smoke", if: "always()" }, { run: "task smoke\n" }] } })), []);
  const elsewhere = { defaults: { run: { "working-directory": "rs" } } };
  for (const overrides of [withJobs({ kind: { ...kind, ...elsewhere } }), { workflow: { ...WORKFLOW, ...elsewhere } }]) {
    assert.deepEqual(job(overrides), ['cites CI job kind, whose steps run from "rs", not the root']);
  }
});

test("ci-ok's needs are read as GitHub reads them: one name written alone is a list of one, never a substring", () => {
  assert.deepEqual(world(withJobs({ "ci-ok": { needs: "kind" } })).job("kind", "smoke"), []);
  assert.deepEqual(world(withJobs({ "ci-ok": { needs: "kind-extra" } })).job("kind", "smoke"), [
    "cites CI job kind, which ci-ok does not need, so ci-ok passes when it fails",
  ]);
});

test("a CI job is evidence where the workflow runs on every pull request into main and holds the ci-ok job", () => {
  assert.deepEqual(world().workflow(), []);
  const { "ci-ok": _gate, ...rest } = WORKFLOW.jobs;
  assert.deepEqual(world({ workflow: { ...WORKFLOW, jobs: rest } }).workflow(), [
    `${CI_WORKFLOW} declares no ci-ok job, the one that fails when a job it needs fails`,
  ]);
  assert.deepEqual(world({ workflow: { ...WORKFLOW, on: { push: { branches: ["main"] } } } }).workflow(), [
    `${CI_WORKFLOW} does not run on pull_request, so a change is not checked before it merges`,
  ]);
  assert.deepEqual(evidenceIn(ROOT).workflow(), []);
});

test("a pull_request trigger may name branches, one of them main, and filter on nothing else", () => {
  assert.equal(triggerProblem(ciWorkflow(ROOT)), null);
  for (const on of ["pull_request", ["push", "pull_request"], { pull_request: null }, { pull_request: { branches: ["main", "release"] } }]) {
    assert.equal(triggerProblem({ on }), null, JSON.stringify(on));
  }
  assert.equal(triggerProblem({ on: { pull_request: { branches: ["release"] } } }),
    `${CI_WORKFLOW} runs on a pull request only into ["release"], which does not name main`);
  assert.equal(triggerProblem({ on: { pull_request: { branches: ["main"], paths: ["src/**"] } } }),
    `${CI_WORKFLOW} runs on a pull request only as its paths filter allows, so not on every change`);
  assert.equal(triggerProblem({ on: { pull_request: { types: ["opened"], "paths-ignore": ["docs/**"] } } }),
    `${CI_WORKFLOW} runs on a pull request only as its types, paths-ignore filter allows, so not on every change`);
  assert.equal(triggerProblem({ on: ["push"] }), `${CI_WORKFLOW} does not run on pull_request, so a change is not checked before it merges`);
  assert.equal(triggerProblem({}), `${CI_WORKFLOW} does not run on pull_request, so a change is not checked before it merges`);
});

test("an exit names work: a bead, an issue in a named repository, or an ADR docs/adr/ holds", () => {
  const { exit } = world();
  for (const text of ["ADR-0001", "cloister-1569a0 declares it", "ley-line-open#600"]) assert.deepEqual(exit(text), [], text);
  for (const text of ["", "later", "#262", "PR 262"]) {
    assert.deepEqual(exit(text), ["names no work: a bead, an issue in a named repository (repo#N) or an ADR"], text);
  }
  assert.deepEqual(exit("ADR-9999, or ADR-0001"), ["names ADR-9999, which docs/adr/ does not hold"]);
});

// ── What it reads ───────────────────────────────────────────────────────────

test("the ADRs are the numbered files in docs/adr/", () => {
  fixture({ "docs/adr/0001-a.md": "", "docs/adr/0042-b.md": "", "docs/adr/README.md": "", "docs/adr/INDEX.md": "" }, (dir) =>
    assert.deepEqual([...adrNumbers(dir)].sort(), ["ADR-0001", "ADR-0042"]));
});

test("vitest's include and exclude are read from its config as written lists, and nothing else is guessed at", () => {
  const config = (body) => ({ "vitest.config.ts": `import { defineConfig } from "vitest/config";\n${body}\n` });
  const refused = (body, message) => fixture(config(body), (dir) => assert.throws(() => vitestGlobs(dir), message, body));
  fixture(config('export default defineConfig({ test: { include: ["a/**/*.test.ts"], exclude: ["a/perf/**"] } });'), (dir) =>
    assert.deepEqual(vitestGlobs(dir), { include: ["a/**/*.test.ts"], exclude: ["a/perf/**"] }));
  fixture(config('export default { test: { include: ["a/**"] } };'), (dir) => assert.deepEqual(vitestGlobs(dir), { include: ["a/**"], exclude: [] }));
  refused("const INCLUDE = [];\nexport default defineConfig({ test: { include: INCLUDE } });", /are not lists of strings written out/);
  refused("export default defineConfig({});", /exports no test object/);
  refused('export default defineConfig({ test: { include: ["a/**"], ...shared } });', /each of its settings written as one/);
  refused('export default defineConfig({ test: { include: ["a/**"], passWithNoTests: true } });', /sets test\.passWithNoTests/);
  assert.ok(vitestGlobs(ROOT).include.length > 0);
});

test("a file is run by the Node runner if it discovers it, by vitest if its config includes the file and does not exclude it", () => {
  const runnerOf = gateRunners("/no/such/root", { node: ["lint/test/a.test.mjs"], globs: { include: ["test/**/*.test.ts"], exclude: ["test/perf/**"] } });
  assert.equal(runnerOf("lint/test/a.test.mjs"), "node");
  assert.equal(runnerOf("test/routes/b.test.ts"), "vitest");
  assert.equal(runnerOf("test/perf/c.test.ts"), null);
  assert.equal(runnerOf("lint/d.test.mjs"), null);
  const shipped = gateRunners(ROOT);
  assert.equal(shipped("lint/test/evidence.test.mjs"), "node");
  assert.equal(shipped("test/mcp-auth.test.ts"), "vitest");
  assert.equal(shipped("test/perf/lease-pipeline.test.ts"), null);
});

test("the gate runs vitest once, on every test its config includes: no filter, no shard, no flag", () => {
  const graph = taskGraph(ROOT);
  const commands = [...tasksRun(graph, "lint")].flatMap((name) => graph.get(name)?.cmds ?? []);
  assert.deepEqual(commands.filter((c) => /\bvitest\b/.test(c)), ["pnpm exec vitest run"]);
});
