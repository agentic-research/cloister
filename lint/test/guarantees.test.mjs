// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:guarantees (ADR-0081 §2): each of core's guarantees names what holds
// it, in core and on every placement kind, and each citation names a check
// that runs.
//
// Run with: node --test lint/test/guarantees.test.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { PLACEMENT_KINDS } from "../../cli/lib/cluster/connections.mjs";
import {
  CI_WORKFLOW,
  GUARANTEES,
  GUARANTEES_ADR,
  adrGuarantees,
  adrNumbers,
  ciWorkflow,
  gateRunners,
  guaranteeProblems,
  triggerProblem,
  vitestGlobs,
} from "../guarantees.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function fixture(files, run) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-guarantees-"));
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

test("the shipped map holds: every guarantee ADR-0081 states, in core and on every placement kind, cited to checks that run", () => {
  const { problems, tests, jobs, gaps } = guaranteeProblems(ROOT);
  assert.deepEqual(problems, []);
  assert.ok(tests > 0 && jobs > 0 && gaps > 0, JSON.stringify({ tests, jobs, gaps }));
  assert.deepEqual(GUARANTEES.map((g) => g.guarantee), adrGuarantees(ROOT));
  for (const g of GUARANTEES) assert.deepEqual(Object.keys(g.placements).sort(), [...PLACEMENT_KINDS].sort(), g.guarantee);
});

test("the rail runs as `task lint` runs it, and says what it read", () => {
  const out = execFileSync(process.execPath, [join(ROOT, "lint/guarantees.mjs")], { cwd: ROOT, encoding: "utf8" });
  assert.match(out, /^lint:guarantees: OK — 5 guarantees across core and \d+ placements: \d+ test citation\(s\) that run, \d+ CI job citation\(s\) that ci-ok fails on, and \d+ gap\(s\), each naming its exit\n$/);
});

// ── The map's rules, each broken once in a world the test states ────────────

const FILE = "t/a.test.mjs";
const SOURCE = [
  'import { test } from "node:test";',
  'test("a", () => {});',
  'test("skipped", { skip: true }, () => {});',
  'test("twice", () => {});',
  'test("twice", () => {});',
  "",
].join("\n");
const WORKFLOW = {
  on: { pull_request: { branches: ["main"] } },
  jobs: {
    "ci-ok": { needs: ["kind"] },
    kind: { steps: [{ uses: "actions/checkout" }, { run: "task smoke" }] },
  },
};
const A = { test: FILE, title: "a" };
const KIND = { job: "kind", task: "smoke" };

/** A one-guarantee, one-placement world, with `overrides` in place of any part of it. */
function check({ core = { checks: [A] }, cell = { checks: [KIND] }, placements, ...overrides } = {}) {
  return guaranteeProblems("/no/such/root", {
    guarantees: [{ guarantee: "One.", core, placements: placements ?? { p: cell } }],
    placements: ["p"],
    stated: ["One."],
    tracked: new Set([FILE]),
    runnerOf: (file) => (file === FILE ? "node" : null),
    workflow: WORKFLOW,
    tasks: new Set(["smoke"]),
    adrs: new Set(["ADR-0001"]),
    read: () => SOURCE,
    ...overrides,
  });
}
const problemsOf = (world) => check(world).problems;
const withJobs = (jobs) => ({ ...WORKFLOW, jobs: { ...WORKFLOW.jobs, ...jobs } });

test("a world that keeps every rule has no problems, and is counted", () => {
  assert.deepEqual(check(), { problems: [], tests: 1, jobs: 1, gaps: 0 });
});

test("the map states ADR-0081's guarantees word for word, and as many of them", () => {
  assert.deepEqual(problemsOf({ stated: ["Other."] }), [`guarantee 1 reads "One.", and ${GUARANTEES_ADR} §2 states "Other."`]);
  assert.deepEqual(problemsOf({ stated: ["One.", "Two."] }), [`GUARANTEES holds 1 guarantees, and ${GUARANTEES_ADR} §2 states 2`]);
});

test("core cites a test, and every placement kind says how it keeps the guarantee or what it does not yet", () => {
  assert.deepEqual(problemsOf({ core: { checks: [], gaps: [{ gap: "None yet.", exit: "ADR-0001" }] } }), [
    "guarantee 1 in core cites no test: what core's code makes true is checked by a test of that code",
  ]);
  assert.deepEqual(problemsOf({ cell: {} }), [
    "guarantee 1 on p has neither a check nor a gap: every placement says how it keeps the guarantee, or what it does not yet",
  ]);
  assert.deepEqual(problemsOf({ placements: { p: { checks: [KIND] }, q: { checks: [KIND] } } }), [
    "guarantee 1 maps q, which is not a placement kind (p)",
  ]);
});

test("a cited test is a tracked file a gate runs, registering one test of that title, which runs to its end", () => {
  assert.deepEqual(problemsOf({ tracked: new Set() }), [`guarantee 1 in core cites ${FILE}, which is not a tracked file`]);
  assert.deepEqual(problemsOf({ runnerOf: () => null }), [
    `guarantee 1 in core cites ${FILE}, which no gate runs: the Node runner does not discover it, and vitest.config.ts does not include it`,
  ]);
  assert.deepEqual(problemsOf({ core: { checks: [{ test: FILE, title: "b" }] } }), [
    `guarantee 1 in core cites "b" in ${FILE}, which registers no test of that title`,
  ]);
  assert.deepEqual(problemsOf({ core: { checks: [{ test: FILE, title: "twice" }] } }), [
    `guarantee 1 in core cites "twice" in ${FILE}, which registers 2 tests of that title, at lines 4, 5`,
  ]);
  assert.deepEqual(problemsOf({ core: { checks: [{ test: FILE, title: "skipped" }] } }), [
    `guarantee 1 in core cites "skipped" at ${FILE}:3, which may not run, or may end without failing: its options set skip`,
  ]);
  assert.deepEqual(problemsOf({ core: { checks: [A, { name: "a" }] } }), [
    'guarantee 1 in core cites {"name":"a"}, which is neither a test nor a CI job',
  ]);
});

test("a cited CI job runs on every pull request, ci-ok fails when it fails, and a step of it runs exactly the cited task", () => {
  assert.deepEqual(problemsOf({ cell: { checks: [{ job: "nope", task: "smoke" }] } }), [
    `guarantee 1 on p cites CI job nope, which ${CI_WORKFLOW} does not declare`,
  ]);
  assert.deepEqual(problemsOf({ workflow: withJobs({ kind: { ...WORKFLOW.jobs.kind, if: "github.event_name == 'push'" } }) }), [
    `guarantee 1 on p cites CI job kind, which runs only if "github.event_name == 'push'"`,
  ]);
  assert.deepEqual(problemsOf({ workflow: withJobs({ kind: { ...WORKFLOW.jobs.kind, "continue-on-error": true } }) }), [
    "guarantee 1 on p cites CI job kind, which sets continue-on-error",
  ]);
  assert.deepEqual(problemsOf({ workflow: withJobs({ "ci-ok": { needs: ["lint"] } }) }), [
    "guarantee 1 on p cites CI job kind, which ci-ok does not need, so ci-ok passes when it fails",
  ]);
  assert.deepEqual(problemsOf({ tasks: new Set() }), ["guarantee 1 on p cites task smoke, which Task does not list"]);
  assert.deepEqual(problemsOf({ workflow: withJobs({ kind: { steps: [{ run: "task smoke -- --fast" }] } }) }), [
    "guarantee 1 on p cites CI job kind for task smoke, and none of its steps runs exactly `task smoke`",
  ]);
  for (const step of [{ if: "always()" }, { "continue-on-error": true }, { "working-directory": "rs" }]) {
    assert.deepEqual(problemsOf({ workflow: withJobs({ kind: { steps: [{ run: "task smoke", ...step }] } }) }), [
      "guarantee 1 on p cites CI job kind for task smoke, whose step runs only on a condition, may fail, or runs from another directory",
    ]);
  }
  assert.deepEqual(problemsOf({ workflow: withJobs({ kind: { ...WORKFLOW.jobs.kind, defaults: { run: { "working-directory": "rs" } } } }) }), [
    'guarantee 1 on p cites CI job kind, whose steps run from "rs", not the root',
  ]);
});

test("ci-ok's needs are read as GitHub reads them: one name written alone is a list of one, never a substring", () => {
  assert.deepEqual(problemsOf({ workflow: withJobs({ "ci-ok": { needs: "kind" } }) }), []);
  assert.deepEqual(problemsOf({ workflow: withJobs({ "ci-ok": { needs: "kind-extra" } }) }), [
    "guarantee 1 on p cites CI job kind, which ci-ok does not need, so ci-ok passes when it fails",
  ]);
});

test("a CI citation needs the ci-ok job, and a workflow that runs on every pull request into main", () => {
  const { "ci-ok": _gate, ...rest } = WORKFLOW.jobs;
  assert.deepEqual(problemsOf({ workflow: { ...WORKFLOW, jobs: rest } }), [
    `${CI_WORKFLOW} declares no ci-ok job, the one that fails when a job it needs fails`,
  ]);
  assert.deepEqual(problemsOf({ workflow: { ...WORKFLOW, on: { push: { branches: ["main"] } } } }), [
    `${CI_WORKFLOW} does not run on pull_request, so a change is not checked before it merges`,
  ]);
  // A map that cites no CI job does not need the workflow.
  assert.deepEqual(problemsOf({ cell: { checks: [A] }, workflow: {} }), []);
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

test("a gap says what does not hold, and names its exit: a bead, an issue in a named repository, or an ADR docs/adr/ holds", () => {
  const withGap = (g) => problemsOf({ cell: { gaps: [g] } });
  assert.deepEqual(withGap({ gap: "Not held.", exit: "ADR-0001" }), []);
  assert.deepEqual(withGap({ gap: "Not held.", exit: "cloister-1569a0 declares it" }), []);
  assert.deepEqual(withGap({ gap: "Not held.", exit: "ley-line-open#600" }), []);
  assert.deepEqual(withGap({ gap: " ", exit: "ADR-0001" }), ["guarantee 1 on p lists a gap that says nothing"]);
  assert.deepEqual(withGap({ gap: "Not held.", exit: "later" }), [
    "guarantee 1 on p lists a gap whose exit names no work: a bead, an issue in a named repository (repo#N) or an ADR",
  ]);
  assert.deepEqual(withGap({ gap: "Not held.", exit: "ADR-9999" }), [
    "guarantee 1 on p lists a gap whose exit names ADR-9999, which docs/adr/ does not hold",
  ]);
});

// ── What the rail reads ─────────────────────────────────────────────────────

test("ADR-0081 §2's guarantees are its numbered items, each with the lines indented under it", () => {
  const adr = (list) => ({ [GUARANTEES_ADR]: `# ADR\n\n### 2. What core guarantees, in every deployment\n\nIntro.\n\n${list}\n### 3. Next\n\n1. Not this.\n` });
  fixture(adr("1. One\n   continued.\n2. Two.\n\nAfter the list.\n"), (dir) => assert.deepEqual(adrGuarantees(dir), ["One continued.", "Two."]));
  fixture(adr("1. One.\n3. Three.\n"), (dir) => assert.throws(() => adrGuarantees(dir), /§2 numbers an item 3 after 1/));
  fixture({ [GUARANTEES_ADR]: "# ADR\n" }, (dir) => assert.throws(() => adrGuarantees(dir), /has no heading/));
});

test("the ADRs are the numbered files in docs/adr/", () => {
  fixture({ "docs/adr/0001-a.md": "", "docs/adr/0042-b.md": "", "docs/adr/README.md": "", "docs/adr/INDEX.md": "" }, (dir) =>
    assert.deepEqual([...adrNumbers(dir)].sort(), ["ADR-0001", "ADR-0042"]));
});

test("vitest's include and exclude are read from its config as written lists, and nothing else is guessed at", () => {
  const config = (body) => ({ "vitest.config.ts": `import { defineConfig } from "vitest/config";\n${body}\n` });
  fixture(config('export default defineConfig({ test: { include: ["a/**/*.test.ts"], exclude: ["a/perf/**"] } });'), (dir) =>
    assert.deepEqual(vitestGlobs(dir), { include: ["a/**/*.test.ts"], exclude: ["a/perf/**"] }));
  fixture(config('export default { test: { include: ["a/**"] } };'), (dir) => assert.deepEqual(vitestGlobs(dir), { include: ["a/**"], exclude: [] }));
  fixture(config("const INCLUDE = [];\nexport default defineConfig({ test: { include: INCLUDE } });"), (dir) =>
    assert.throws(() => vitestGlobs(dir), /are not lists of strings written out/));
  fixture(config("export default defineConfig({});"), (dir) => assert.throws(() => vitestGlobs(dir), /exports no test object/));
  assert.ok(vitestGlobs(ROOT).include.length > 0);
});

test("a file is run by the Node runner if it discovers it, by vitest if its config includes the file and does not exclude it", () => {
  const runnerOf = gateRunners("/no/such/root", { node: ["lint/test/a.test.mjs"], globs: { include: ["test/**/*.test.ts"], exclude: ["test/perf/**"] } });
  assert.equal(runnerOf("lint/test/a.test.mjs"), "node");
  assert.equal(runnerOf("test/routes/b.test.ts"), "vitest");
  assert.equal(runnerOf("test/perf/c.test.ts"), null);
  assert.equal(runnerOf("lint/d.test.mjs"), null);
  const shipped = gateRunners(ROOT);
  assert.equal(shipped("lint/test/guarantees.test.mjs"), "node");
  assert.equal(shipped("test/mcp-auth.test.ts"), "vitest");
  assert.equal(shipped("test/perf/lease-pipeline.test.ts"), null);
});
