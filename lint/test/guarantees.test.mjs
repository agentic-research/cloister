// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:guarantees (ADR-0081 §2): each of core's guarantees names what holds
// it, in core and on every placement kind, and each citation names a check
// that runs. What makes a citation hold is lint/test/evidence.test.mjs's.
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
import { GUARANTEES, GUARANTEES_ADR, adrGuarantees, guaranteeProblems } from "../guarantees.mjs";
import { CI_WORKFLOW } from "../lib/evidence.mjs";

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
const SOURCE = 'import { test } from "node:test";\ntest("a", () => {});\n';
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

test("each citation is checked, and says which cell of the map makes it", () => {
  assert.deepEqual(problemsOf({ core: { checks: [A, { test: FILE, title: "b" }] } }), [
    `guarantee 1 in core cites "b" in ${FILE}, which registers no test and no group of that title`,
  ]);
  assert.deepEqual(problemsOf({ cell: { checks: [{ job: "nope", task: "smoke" }] } }), [
    `guarantee 1 on p cites CI job nope, which ${CI_WORKFLOW} does not declare`,
  ]);
  assert.deepEqual(problemsOf({ core: { checks: [A, { name: "a" }] } }), [
    'guarantee 1 in core cites {"name":"a"}, which is neither a test nor a CI job',
  ]);
});

test("what keeps every CI job from being evidence is said once, and only where a job is cited", () => {
  const workflow = { jobs: WORKFLOW.jobs };
  const trigger = `${CI_WORKFLOW} does not run on pull_request, so a change is not checked before it merges`;
  assert.deepEqual(problemsOf({ cell: { checks: [KIND, KIND] }, workflow }), [trigger]);
  assert.deepEqual(problemsOf({ cell: { checks: [A] }, workflow }), []);
});

test("a gap says what does not hold, and its exit names work", () => {
  const withGap = (g) => problemsOf({ cell: { gaps: [g] } });
  assert.deepEqual(withGap({ gap: "Not held.", exit: "ADR-0001" }), []);
  assert.deepEqual(withGap({ gap: " ", exit: "ADR-0001" }), ["guarantee 1 on p lists a gap that says nothing"]);
  assert.deepEqual(withGap({ gap: "Not held.", exit: "later" }), [
    "guarantee 1 on p lists a gap whose exit names no work: a bead, an issue in a named repository (repo#N) or an ADR",
  ]);
  assert.deepEqual(withGap({ gap: "Not held." }), [
    "guarantee 1 on p lists a gap whose exit names no work: a bead, an issue in a named repository (repo#N) or an ADR",
  ]);
});

// ── What the rail reads ─────────────────────────────────────────────────────

test("ADR-0081 §2's guarantees are its numbered items, each with the lines indented under it", () => {
  const adr = (list) => ({ [GUARANTEES_ADR]: `# ADR\n\n### 2. What core guarantees, in every deployment\n\nIntro.\n\n${list}\n### 3. Next\n\n1. Not this.\n` });
  fixture(adr("1. One\n   continued.\n2. Two.\n\nAfter the list.\n"), (dir) => assert.deepEqual(adrGuarantees(dir), ["One continued.", "Two."]));
  fixture(adr("1. One.\n3. Three.\n"), (dir) => assert.throws(() => adrGuarantees(dir), /§2 numbers an item 3 after 1/));
  fixture({ [GUARANTEES_ADR]: "# ADR\n" }, (dir) => assert.throws(() => adrGuarantees(dir), /has no heading/));
});
