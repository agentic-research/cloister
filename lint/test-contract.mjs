#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:test-contract — each row of the threat model's test contract cites what
// checks it, by name, and what it cites runs; and the contract's short version
// says of a row what the contract does.
//
// docs/security/threat-model.md lists what the trust surface must hold, one row
// each, and the `Test` column of each list says what checks the row. A row that
// describes its test in prose can be wrong, and nothing notices: rows named
// tests that had been renamed, tests that checked something else, and tests
// that did not exist. So a row cites:
//
//   - a test, by its file's path and its title:
//       `test/x.test.ts` (`a title`, `another` and `a third`)
//     A title is a test's or a group's, as the file writes it, alone or after
//     the titles of the groups around it, joined by ` > `. It names one, which
//     runs to its end;
//   - a rail, by its task, which `task lint` runs: `task lint:timing`;
//   - a CI job that runs on every pull request and that `ci-ok` fails on, by
//     its name and the task its step runs:
//       the `compose-hold` CI job (`task smoke:compose-hold`)
//   - or, where nothing checks it, or not all of it, **OPEN**, and the work
//     that closes it: a bead, an issue in a named repository or an ADR.
//
// Elsewhere in the document a test file is named by its path too, in a code
// span, and it is one the gate runs; a title after it, written as above, is
// held as a row's is.
//
// A section that opens with "Status update" says what held on its date, in the
// words of then, and is read for none of this.
//
// lint/lib/evidence.mjs checks the citations. It checks that each names a
// check that runs, not that the check is right.
//
// docs/security/load-bearing-claims.md is the short version, for a reader. It
// names a row by its ID, alone in a code span: `L.21` in the contract, or `15.4`
// where the row is a section headed `Row 15.4 — …`, whose table has its Status. A
// row that is OPEN, whole or in part, is named there under a heading `Open`, and
// no other row is. What it says of a row in words is for a reviewer.
//
// Run with no argument, it reads the threat model; with one, the document at that
// path, a draft of it say. The short version is held to the one it reads. Exit 0
// clean, 1 on problems.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { GATE_JOB, evidenceIn } from "./lib/evidence.mjs";
import { readMarkdown, textOf } from "./lib/markdown.mjs";
import { taskGraph, tasksRun } from "./lib/taskfiles.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DOCUMENT = "docs/security/threat-model.md";
export const SHORT_VERSION = "docs/security/load-bearing-claims.md";

const TEST_FILE = /[^\s`'"()[\],;]*\.test\.(?:ts|mjs)\b/;
/** A row's ID, as the short version names one: a letter or a section's number, and the row's own. */
const ROW_ID = /^(?:[A-Z]|\d+)\.\d+$/;
const isDated = (under) => under.some((heading) => heading.startsWith("Status update"));
/** How a row says that nothing checks it, or not all of it: the one word, in bold. */
const saysOpen = ({ kind, strong, text }) => kind === "text" && strong && text === "OPEN";

/**
 * The rows of the contract, each with the cell that cites: every row of a table
 * with a column headed `Test`, by its first cell's text, and every row whose
 * first cell is `Test ref`, in a table of a section's aspects, by the section's
 * number.
 */
function contractRows(tables) {
  const rows = [];
  for (const { header, rows: held, under } of tables) {
    if (isDated(under)) continue;
    const column = header.findIndex((cell) => textOf(cell.pieces) === "Test");
    for (const cells of held) {
      const first = textOf(cells[0].pieces);
      if (column !== -1) rows.push({ id: first, ...cells[column] });
      else if (first === "Test ref") rows.push({ id: `§${under.at(-1).split(" ")[0]}`, ...cells[1] });
    }
  }
  return rows;
}

/**
 * What a passage cites, read from its pieces: each test file with the titles in
 * the parentheses after it (`closed` when they are written as such), each task,
 * each CI job with its task, and each **OPEN** with what is said after it, up
 * to the next citation.
 */
function citationsIn(pieces) {
  const cited = [];
  const code = (at) => (pieces[at]?.kind === "code" ? pieces[at].text : undefined);
  // A passage's lines end where a space would stand.
  const text = (at) => (pieces[at]?.kind === "text" ? pieces[at].text.replace(/\s+/g, " ") : undefined);
  for (let at = 0; at < pieces.length; at += 1) {
    const named = code(at) ?? "";
    if (saysOpen(pieces[at])) {
      cited.push({ open: "" });
    } else if (TEST_FILE.test(named)) {
      const titles = [];
      let to = at + 1;
      if (text(to) === " (") {
        do {
          if (code(to + 1) === undefined) break;
          titles.push(code(to + 1));
          to += 2;
        } while (text(to) === ", " || text(to) === " and ");
      }
      const closed = titles.length > 0 && text(to)?.startsWith(")");
      cited.push({ file: named, titles, closed });
      if (closed) at = to;
    } else if (text(at + 1) === " CI job (" && code(at + 2)?.startsWith("task ") && text(at + 3)?.startsWith(")")) {
      cited.push({ job: named, task: code(at + 2).slice("task ".length) });
      at += 3;
    } else if (named.startsWith("task ")) {
      cited.push({ task: named.slice("task ".length) });
    } else if (cited.at(-1)?.open !== undefined) {
      cited.at(-1).open += pieces[at].text;
    }
  }
  return cited;
}

/**
 * Every way the document breaks the rules, one sentence each, and what its rows
 * cite. `world` is what the citations are checked against, in place of any part
 * of the repository's (`evidenceIn`).
 *
 * @returns {{ problems: string[], rows: number, tests: number, tasks: number, jobs: number, open: number }}
 */
export function contractProblems(root = ROOT, {
  document = readFileSync(resolve(root, DOCUMENT), "utf8"),
  gateTasks = tasksRun(taskGraph(root), "lint"),
  ...world
} = {}) {
  const evidence = evidenceIn(root, world);
  const { passages, tables } = readMarkdown(document);
  const problems = [];
  const counts = { rows: 0, tests: 0, tasks: 0, jobs: 0, open: 0 };
  const held = new Set();
  const ids = new Map();
  const testProblems = (file, titles) =>
    new Set(titles.length === 0 ? evidence.testFile(file) : titles.flatMap((title) => evidence.test(file, title)));

  for (const { id, line, pieces } of contractRows(tables)) {
    counts.rows += 1;
    const at = `line ${line}: ${id}`;
    held.add(pieces);
    if (ids.has(id)) problems.push(`${at} is the ID of the row at line ${ids.get(id)} too`);
    ids.set(id, line);
    const cited = citationsIn(pieces);
    if (pieces.some((piece) => piece.kind !== "code" && !saysOpen(piece) && /\bOPEN\b/.test(piece.text))) {
      problems.push(`${at} writes OPEN other than as **OPEN**, so what closes it is not read`);
    } else if (cited.length === 0) {
      problems.push(`${at} cites nothing that runs, and does not say OPEN`);
    }
    for (const { file, titles, closed, job, task, open } of cited) {
      if (file !== undefined) {
        if (!closed) {
          problems.push(`${at} names ${file} with no title after it, written as (\`title\`, \`title\`)`);
        }
        counts.tests += titles.length;
        for (const p of testProblems(file, titles)) problems.push(`${at} ${p}`);
      } else if (job !== undefined) {
        if (counts.jobs === 0) problems.push(...evidence.workflow());
        counts.jobs += 1;
        problems.push(...evidence.job(job, task).map((p) => `${at} ${p}`));
      } else if (task !== undefined) {
        counts.tasks += 1;
        if (!gateTasks.has(task)) problems.push(`${at} cites task ${task}, which \`task lint\` does not run`);
      } else {
        counts.open += 1;
        problems.push(...evidence.exit(open).map((p) => `${at} is OPEN, and ${p}`));
      }
    }
  }

  for (const { line, under, pieces } of passages) {
    if (isDated(under)) continue;
    for (const { kind, text } of pieces) {
      const named = kind === "code" ? undefined : TEST_FILE.exec(text)?.[0];
      if (named !== undefined) problems.push(`line ${line} names ${named} outside a code span`);
    }
    if (held.has(pieces)) continue;
    for (const { file, titles } of citationsIn(pieces)) {
      if (file !== undefined) for (const p of testProblems(file, titles)) problems.push(`line ${line} ${p}`);
    }
  }
  return { problems, ...counts };
}

/**
 * Whether each row of the document is open, whole or in part, by its ID: the
 * contract's rows, and each that is a section of its own, by its Status, which
 * says what holds now before what it said when the row was filed.
 */
function openById(tables) {
  const open = new Map(contractRows(tables).map(({ id, pieces }) => [id, pieces.some(saysOpen)]));
  for (const { rows, under } of tables) {
    if (isDated(under)) continue;
    const id = /^Row (\d+\.\d+) — /.exec(under.at(-1) ?? "")?.[1];
    const status = rows.find((cells) => textOf(cells[0].pieces) === "Status");
    if (id !== undefined && status !== undefined) open.set(id, saysOpen(status[1].pieces[0]));
  }
  return open;
}

/**
 * Every row the short version names other than as the document has it, one
 * sentence each, and how many times it names one.
 *
 * @returns {{ problems: string[], named: number }}
 */
export function shortVersionProblems(root = ROOT, {
  document = readFileSync(resolve(root, DOCUMENT), "utf8"),
  shortVersion = readFileSync(resolve(root, SHORT_VERSION), "utf8"),
} = {}) {
  const rows = openById(readMarkdown(document).tables);
  const problems = [];
  let named = 0;
  for (const { line, under, pieces } of readMarkdown(shortVersion).passages) {
    const underOpen = under.at(-1) === "Open";
    for (const { kind, text } of pieces) {
      if (kind !== "code") {
        for (const [id] of text.matchAll(/\b[A-Z]\.\d+\b/g)) problems.push(`line ${line} names ${id} outside a code span`);
      } else if (rows.has(text) || ROW_ID.test(text)) {
        named += 1;
        const open = rows.get(text);
        if (open === undefined) problems.push(`line ${line} names ${text}, which is no row of the contract`);
        else if (open && !underOpen) problems.push(`line ${line} names ${text}, which is OPEN, under no heading Open`);
        else if (!open && underOpen) problems.push(`line ${line} names ${text}, which is not OPEN, under a heading Open`);
      }
    }
  }
  return { problems, named };
}

function main() {
  const [path = DOCUMENT] = process.argv.slice(2);
  const document = readFileSync(resolve(ROOT, path), "utf8");
  const { problems, rows, tests, tasks, jobs, open } = contractProblems(ROOT, { document });
  const short = shortVersionProblems(ROOT, { document });
  const found = [...problems.map((p) => `${path} ${p}`), ...short.problems.map((p) => `${SHORT_VERSION} ${p}`)];
  if (found.length > 0) {
    for (const p of found) console.error(`lint:test-contract: ${p}`);
    console.error(`lint:test-contract: ${found.length} problem(s). A row cites a test by its path and title, a rail, a CI job, or says OPEN (lint/test-contract.mjs)`);
    process.exit(1);
  }
  console.log(
    `lint:test-contract: OK — ${rows} rows of ${path}: ${tests} test and group citation(s) that run, ${tasks} rail(s), ` +
      `${jobs} CI job citation(s) that ${GATE_JOB} fails on, and ${open} open, each naming its exit; ` +
      `${SHORT_VERSION} names a row ${short.named} times, each as it is`,
  );
}

if (startedAsScript(import.meta)) main();
