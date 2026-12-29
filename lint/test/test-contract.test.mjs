// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/test-contract.mjs: the shipped threat model and its short version hold,
// and each rule of either is broken once in a world the test states. What a
// citation must be to count is lint/lib/evidence.mjs's, whose tests break it.
//
// Run with: node --test lint/test/test-contract.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { DOCUMENT, SHORT_VERSION, contractProblems, shortVersionProblems } from "../test-contract.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

test("the shipped threat model holds: each row of its contract cites checks that run, or is open and names what closes it", () => {
  const { problems, rows, tests, tasks, jobs, open } = contractProblems(ROOT);
  assert.deepEqual(problems, []);
  assert.ok(rows > 0 && tests > 0 && tasks > 0 && jobs > 0 && open > 0, JSON.stringify({ rows, tests, tasks, jobs, open }));
});

test("the shipped short version holds: each row it names is one of the threat model's, an open one under a heading Open and no other there", () => {
  const { problems, named } = shortVersionProblems(ROOT);
  assert.deepEqual(problems, []);
  assert.ok(named > 0);
});

test("the rail runs as `task lint` runs it, and says what it read", () => {
  const out = execFileSync(process.execPath, [join(ROOT, "lint/test-contract.mjs")], { cwd: ROOT, encoding: "utf8" });
  assert.match(out, new RegExp(`^lint:test-contract: OK — \\d+ rows of ${DOCUMENT}: \\d+ test and group citation\\(s\\) that run, \\d+ rail\\(s\\), \\d+ CI job citation\\(s\\) that ci-ok fails on, and \\d+ open, each naming its exit; ${SHORT_VERSION} names a row \\d+ times, each as it is\\n$`));
});

test("the rail fails on a document that breaks a rule, or that the short version says otherwise of, naming the line", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cloister-contract-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "draft.md");
  const shipped = readFileSync(join(ROOT, DOCUMENT), "utf8");
  // The short version names W.1, as a row that holds.
  const named = readFileSync(join(ROOT, SHORT_VERSION), "utf8").split("`W.1`").length - 1;
  assert.ok(named > 0);
  writeFileSync(path, `${shipped}\n| ID | Test |\n|---|---|\n| X.1 | a test |\n| W.1 | **OPEN**: the rest (ADR-0001) |\n`);
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(ROOT, "lint/test-contract.mjs"), path], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
  assert.deepEqual({ status, stdout }, { status: 1, stdout: "" });
  const said = stderr.split("\n");
  const added = shipped.split("\n").length + 3;
  assert.equal(said[0], `lint:test-contract: ${path} line ${added}: X.1 cites nothing that runs, and does not say OPEN`);
  assert.deepEqual(said.slice(1).map((line) => line.replace(/ line \d+/g, " line N")), [
    `lint:test-contract: ${path} line N: W.1 is the ID of the row at line N too`,
    ...Array(named).fill(`lint:test-contract: ${SHORT_VERSION} line N names W.1, which is OPEN, under no heading Open`),
    `lint:test-contract: ${2 + named} problem(s). A row cites a test by its path and title, a rail, a CI job, or says OPEN (lint/test-contract.mjs)`,
    "",
  ]);
});

// ── The rules, each broken once in a world the test states ──────────────────

const FILE = "t/a.test.mjs";
const SOURCES = {
  [FILE]: [
    'import { describe, test } from "node:test";',
    'test("a", () => {});',
    'test("b, and c", () => {});',
    'describe("g", () => { test("d", () => {}); });',
    'test("skipped", { skip: true }, () => {});',
    'test("task none, as x.test.ts has it", () => {});',
    "",
  ].join("\n"),
};
const WORLD = {
  tracked: new Set(Object.keys(SOURCES)),
  runnerOf: () => "node",
  workflow: {
    on: { pull_request: { branches: ["main"] } },
    jobs: { "ci-ok": { needs: ["kind"] }, kind: { steps: [{ run: "task smoke" }] } },
  },
  tasks: new Set(["smoke", "lint:x"]),
  gateTasks: new Set(["lint:x"]),
  adrs: new Set(["ADR-0001"]),
  read: (file) => SOURCES[file],
};

/** What the rail says of a document, in that world with `overrides` in place of any part of it. */
const check = (document, overrides = {}) => contractProblems("/no/such/root", { document, ...WORLD, ...overrides });
/** A contract of one row, X.1 at line 5, whose Test cell is `cell`. */
const row = (cell) => `## Contract\n\n| ID | Invariant | Test |\n|---|---|---|\n| X.1 | what holds | ${cell} |\n`;
const problemsOf = (cell, overrides) => check(row(cell), overrides).problems;

test("a row cites tests by path and title, a rail, a CI job, or several of these, and the rail counts them", () => {
  const counted = (cell) => {
    const { problems, ...counts } = check(row(cell));
    assert.deepEqual(problems, [], cell);
    return counts;
  };
  const none = { rows: 1, tests: 0, tasks: 0, jobs: 0, open: 0 };
  assert.deepEqual(counted(`\`${FILE}\` (\`a\`)`), { ...none, tests: 1 });
  assert.deepEqual(counted(`\`${FILE}\` (\`a\`, \`b, and c\` and \`g > d\`), and more is said of it (\`x\`)`), { ...none, tests: 3 });
  assert.deepEqual(counted(`One: \`${FILE}\` (\`a\`). Another: \`${FILE}\` (\`g\`)`), { ...none, tests: 2 });
  assert.deepEqual(counted(`\`${FILE}\` (\`task none, as x.test.ts has it\`)`), { ...none, tests: 1 });
  assert.deepEqual(counted("`task lint:x`"), { ...none, tasks: 1 });
  assert.deepEqual(counted("the `kind` CI job (`task smoke`), which starts two"), { ...none, jobs: 1 });
  assert.deepEqual(counted("**OPEN**: nothing tests it (ADR-0001)"), { ...none, open: 1 });
  assert.deepEqual(counted(`\`${FILE}\` (\`a\`) and \`task lint:x\`. **OPEN**: the rest (\`cloister-ca2582\`)`), { ...none, tests: 1, tasks: 1, open: 1 });
});

test("a row that cites nothing that runs, and does not say **OPEN**, is refused", () => {
  const nothing = ["line 5: X.1 cites nothing that runs, and does not say OPEN"];
  for (const cell of [
    "", "—", "a test holds it", "`OPEN`: ADR-0001", "**`OPEN`**: ADR-0001", "OPENED: ADR-0001",
    "`lint:x`", "the `kind` CI job", "the `kind` CI job (`smoke`)",
  ]) {
    assert.deepEqual(problemsOf(cell), nothing, cell);
  }
});

test("a row that writes OPEN any other way is refused, whatever else it cites, since its exit would not be read", () => {
  const written = ["line 5: X.1 writes OPEN other than as **OPEN**, so what closes it is not read"];
  for (const open of ["OPEN", "OPEN: ADR-0001", "**OPEN:** ADR-0001", "_OPEN_: ADR-0001", "**OPEN** (ADR-0001), and OPEN still"]) {
    for (const cell of [open, `\`${FILE}\` (\`a\`); ${open}`]) assert.deepEqual(problemsOf(cell), written, cell);
  }
});

test("a test file with no title after it, in the one form a title is written in, is refused", () => {
  const unwritten = `line 5: X.1 names ${FILE} with no title after it, written as (\`title\`, \`title\`)`;
  for (const after of ["", " \"a\"", " (a)", ": `a`", " (`a`", " (`a`; `g`)", " (`a`, and `g`)", " (`a` `g`)"]) {
    assert.deepEqual(problemsOf(`\`${FILE}\`${after}`), [unwritten], after);
  }
});

test("each title, rail, CI job and exit a row cites is held, and a problem two titles share is said once", () => {
  assert.deepEqual(problemsOf(`\`${FILE}\` (\`a\`, \`z\` and \`skipped\`)`), [
    `line 5: X.1 cites "z" in ${FILE}, which registers no test and no group of that title`,
    `line 5: X.1 cites "skipped" at ${FILE}:5, which may not run, or may end without failing: its options set skip`,
  ]);
  assert.deepEqual(problemsOf("`t/none.test.mjs` (`a` and `b`)"), ["line 5: X.1 cites t/none.test.mjs, which is not a tracked file"]);
  assert.deepEqual(problemsOf("`task smoke`"), ["line 5: X.1 cites task smoke, which `task lint` does not run"]);
  assert.deepEqual(problemsOf("the `none` CI job (`task smoke`)"), [
    "line 5: X.1 cites CI job none, which .github/workflows/ci.yml does not declare",
  ]);
  assert.deepEqual(problemsOf("the `kind` CI job (`task smoke`, and more)"), ["line 5: X.1 cites task smoke, which `task lint` does not run"]);
  assert.deepEqual(problemsOf("**OPEN**: later"), [
    "line 5: X.1 is OPEN, and names no work: a bead, an issue in a named repository (repo#N) or an ADR",
  ]);
});

test("an **OPEN** names its own exit: one another part of the cell names is not its", () => {
  const unnamed = "line 5: X.1 is OPEN, and names no work: a bead, an issue in a named repository (repo#N) or an ADR";
  assert.deepEqual(problemsOf(`ADR-0001. **OPEN**: a part. **OPEN**: the rest (ADR-0001)`), [unnamed]);
  assert.deepEqual(problemsOf("**OPEN**: a part. `t/adr.test.mjs` (`ADR-0001 holds`)", {
    tracked: new Set(["t/adr.test.mjs"]),
    read: () => 'import { test } from "node:test";\ntest("ADR-0001 holds", () => {});\n',
  }), [unnamed]);
  assert.deepEqual(problemsOf(`**OPEN**: a part. \`${FILE}\` (\`a\`), as \`x\` and ADR-0001 have it`), [unnamed]);
  assert.deepEqual(problemsOf("**OPEN**: `a part` of it, _until_ `ADR-0001` is built"), []);
});

test("the workflow is held when a row cites a CI job of it, and what is wrong with it is said once", () => {
  const { workflow } = WORLD;
  const onPush = { workflow: { ...workflow, on: ["push"] } };
  const cell = "the `kind` CI job (`task smoke`) and the `kind` CI job (`task smoke`)";
  assert.deepEqual(problemsOf(cell, onPush), [
    ".github/workflows/ci.yml does not run on pull_request, so a change is not checked before it merges",
  ]);
  assert.deepEqual(problemsOf(`\`${FILE}\` (\`a\`)`, onPush), []);
});

test("the contract is every table with a column headed Test, wherever the column is, and each section's Test ref", () => {
  const ref = (section) => `### ${section} Name\n\n| Aspect | Detail |\n|---|---|\n| **Attack** | one |\n| **Test ref** | said |\n`;
  assert.deepEqual(check(`${row("said")}\n${ref("1.2")}\n${ref("1.3")}`).problems, [
    "line 5: X.1 cites nothing that runs, and does not say OPEN",
    "line 12: §1.2 cites nothing that runs, and does not say OPEN",
    "line 19: §1.3 cites nothing that runs, and does not say OPEN",
  ]);
  assert.deepEqual(check("| ID | Test | Invariant |\n|---|---|---|\n| X.1 | said | what holds |\n").problems, [
    "line 3: X.1 cites nothing that runs, and does not say OPEN",
  ]);
  assert.deepEqual(check("## 4 Name\n\n| Aspect | Detail | Note |\n|---|---|---|\n| Test ref | said | |\n").problems, [
    "line 5: §4 cites nothing that runs, and does not say OPEN",
  ]);
  assert.equal(check("| ID | Status |\n|---|---|\n| X.1 | Held |\n").rows, 0);
});

test("a row's ID is its own: two rows of the contract that share one are refused", () => {
  const cell = `\`${FILE}\` (\`a\`)`;
  assert.deepEqual(check(`${row(cell)}\n${row(cell)}`).problems, ["line 11: X.1 is the ID of the row at line 5 too"]);
});

test("a section that says what held on its date is read for none of it, whatever its depth, and the one after it is read", () => {
  const dated = `## Status update 2026-01-01\n\nold.test.ts and \`gone.test.ts\`\n\n### Rows\n\n${row("then").replace("## Contract", "#### Contract")}`;
  assert.deepEqual(check(dated), { problems: [], rows: 0, tests: 0, tasks: 0, jobs: 0, open: 0 });
  assert.deepEqual(check("# T\n\n### Status update 2026-01-01\n\nold.test.ts\n\n## After the Status update\n\nnew.test.ts\n").problems, [
    "line 9 names new.test.ts outside a code span",
  ]);
});

test("elsewhere a test file is named by its path in a code span, one the gate runs, and a title after it is held", () => {
  assert.deepEqual(check(`See \`${FILE}\`, and \`${FILE}\` (\`a\` and \`g\`), and \`${FILE}\` (the shape alone).\n`).problems, []);
  assert.deepEqual(check(`See \`${FILE}\` (\`z\`).\n`).problems, [`line 1 cites "z" in ${FILE}, which registers no test and no group of that title`]);
  // A citation is the same one wherever its lines end.
  assert.deepEqual(check(`See \`${FILE}\`\n(\`a\`,\n\`y\`\nand \`z\`).\n`).problems, [
    `line 1 cites "y" in ${FILE}, which registers no test and no group of that title`,
    `line 1 cites "z" in ${FILE}, which registers no test and no group of that title`,
  ]);
  assert.deepEqual(check(`See \`${FILE}:12-20\`.\n`).problems, [`line 1 cites ${FILE}:12-20, which is not a tracked file`]);
  assert.deepEqual(check("See `a.test.mjs`.\n").problems, ["line 1 cites a.test.mjs, which is not a tracked file"]);
  assert.deepEqual(check(`See ${FILE}.\n`).problems, [`line 1 names ${FILE} outside a code span`]);
  assert.deepEqual(check(`See \`${FILE}\`.\n`, { runnerOf: () => null }).problems, [
    `line 1 cites ${FILE}, which no gate runs: the Node runner does not discover it, and vitest.config.ts does not include it`,
  ]);
  assert.deepEqual(check("See <!-- new.test.ts --> it.\n").problems, ["line 1 names new.test.ts outside a code span"]);
  // A cell of the contract is held as a row, and its text as any other's.
  assert.deepEqual(problemsOf(`\`task lint:x\`, as ${FILE} says`), [`line 5 names ${FILE} outside a code span`]);
  // What a fenced example holds names nothing.
  assert.deepEqual(check("```\nnew.test.ts\n```\n").problems, []);
});

// ── The short version, held to a document the test states ───────────────────

/** X.1 holds and X.2 is open in part; 1.1 holds and 1.2 is open, each a section of its own. */
const MODEL = `${row(`\`${FILE}\` (\`a\`)`)}| X.2 | what holds | \`${FILE}\` (\`a\`). **OPEN**: the rest (ADR-0001) |

### Row 1.1 — One thing

| | |
|---|---|
| **Invariant** | what holds |
| **Status** | **CLOSED**. When it was filed: "**OPEN** — a gap" |

### Row 1.2 — Another

| | |
|---|---|
| **Status** | **OPEN** until ADR-0001 is built |
`;
const short = (shortVersion) => shortVersionProblems("/no/such/root", { document: MODEL, shortVersion });

test("the short version names an open row under a heading Open, whole or in part open, and any other row elsewhere", () => {
  assert.deepEqual(short("# Claims\n\n## One\n\nHeld by `X.1`.\n\n| By |\n|---|\n| `1.1` |\n\n### Open\n\n- `X.2` waits, and `1.2`.\n"), { problems: [], named: 4 });
  for (const open of ["X.2", "1.2"]) {
    for (const under of ["", "## Opened\n", "## Open\n\n### After\n"]) {
      const text = `${under}\nHeld by \`${open}\`.\n`;
      const line = text.split("\n").length - 1;
      assert.deepEqual(short(text).problems, [`line ${line} names ${open}, which is OPEN, under no heading Open`], text);
    }
  }
  for (const held of ["X.1", "1.1"]) {
    assert.deepEqual(short(`## Open\n\n- a part, \`${held}\`\n`).problems, [`line 3 names ${held}, which is not OPEN, under a heading Open`]);
  }
});

test("a row the short version names is one of the document's, by its ID in a code span", () => {
  assert.deepEqual(short("`X.3`, `2.1`\n\n## Open\n\n`X.3`\n").problems, [
    "line 1 names X.3, which is no row of the contract",
    "line 1 names 2.1, which is no row of the contract",
    "line 5 names X.3, which is no row of the contract",
  ]);
  assert.deepEqual(short("Held by X.1, and **X.2**.\n").problems, ["line 1 names X.1 outside a code span", "line 1 names X.2 outside a code span"]);
  // What only looks like one names nothing: a version, a section, a figure.
  assert.deepEqual(short("`0.2.0`, §1.2, 1.2 ms, `X.1 and more` and `task lint:x`\n"), { problems: [], named: 0 });
  // An ID of a version's form is one where a row has it.
  const document = `${MODEL}\n${row("**OPEN**: ADR-0001").replace("X.1", "1.2.3")}`;
  assert.deepEqual(shortVersionProblems("/no/such/root", { document, shortVersion: "`1.2.3` and `1.2.4`\n" }), {
    problems: ["line 1 names 1.2.3, which is OPEN, under no heading Open"],
    named: 1,
  });
});

test("a section that says what held on its date has no row the short version may name", () => {
  const document = `## Status update 2026-01-01\n\n${MODEL.replace("## Contract", "### Contract")}`;
  assert.deepEqual(shortVersionProblems("/no/such/root", { document, shortVersion: "`X.1` and `1.1`\n" }).problems, [
    "line 1 names X.1, which is no row of the contract",
    "line 1 names 1.1, which is no row of the contract",
  ]);
});
