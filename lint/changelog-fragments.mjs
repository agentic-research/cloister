#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:changelog-fragments — a change records itself in a file of its own
// (cloister-ca2582), as ley-line-open does (ley-line-open-465ce2).
//
// Every change added its entry at the top of CHANGELOG.md, so any two open
// changes conflicted there, and each merge sent the others back through a
// merge, the gate and CI. A change now adds one file,
//
//   changes/<bead-id>.md  or  changes/<bead-id>-<slug>.md
//
// which holds its entry as CHANGELOG.md will hold it:
//
//   ### 2026-12 — What changed, as a title
//
//   - What was wrong, and what a reader sees now.
//
// Two changes add two files, so they merge in either order. `task
// changelog:fold` (gen/changelog-fold.mjs) writes the files into their
// months' sections of CHANGELOG.md and deletes them.
//
// What this holds, over the tracked tree:
//
//   1. every file in changes/ but its README is named for a bead;
//   2. its first line is the entry's heading, `### YYYY-MM — <title>`;
//   3. an entry is beneath it, with no second heading, nothing that would
//      make one, and no code fence left open, so the file folds as one entry
//      and the entries beneath it read as they did;
//   4. CHANGELOG.md's [Unreleased] section holds no entry: one written there
//      is the conflict the files exist to prevent;
//   5. CHANGELOG.md's month sections are headed `## YYYY-MM`, newest first,
//      each holding its own month's entries, which is where the fold writes;
//   6. no file's heading is another file's, or one CHANGELOG.md already
//      holds: a fold that stopped before it deleted its files would otherwise
//      write them twice.
//
// Exit 0 clean, 1 on a problem.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { trackedFiles } from "./lib/tracked-files.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The directory a change adds its entry to. */
export const CHANGES_DIR = "changes";
/** The file that documents the directory, which is no entry. */
export const CHANGES_README = `${CHANGES_DIR}/README.md`;
export const CHANGELOG = "CHANGELOG.md";

/** A fragment's name: the bead the change is under, and a slug when two changes share one. */
export const FRAGMENT_NAME = /^cloister-[0-9a-f]{6}(-[a-z0-9][a-z0-9-]*)?\.md$/;
/** An entry's heading: its month, an em dash, its title. */
export const ENTRY_HEADING = /^### (\d{4}-(?:0[1-9]|1[0-2])) — \S.*$/;
/** A month's section of CHANGELOG.md. */
export const MONTH_HEADING = /^## (\d{4}-(?:0[1-9]|1[0-2]))$/;
/** The section a changelog keeps for what no release holds yet. */
export const UNRELEASED_HEADING = /^## \[Unreleased\]\s*$/;

/**
 * The fenced code blocks of a markdown text's lines, read: `outside`, the
 * lines in none of them, as `{ index, line }` with `index` 0-based, and
 * `open`, the index of the line that opens a fence nothing closes, or null.
 * A fence opens at three or more backticks or tildes indented at most three
 * spaces, and closes at a run of the same character, at least as long, alone
 * on its line (CommonMark §4.5). A fence left open runs to the end of the
 * text.
 */
export function readFences(lines) {
  const outside = [];
  let open = null;
  lines.forEach((line, index) => {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open === null) {
      // A backtick fence's info string holds no backtick: such a line is a
      // code span, not a fence.
      if (fence && !(fence[1][0] === "`" && fence[2].includes("`"))) {
        open = { index, char: fence[1][0], length: fence[1].length };
      } else {
        outside.push({ index, line });
      }
    } else if (fence && fence[1][0] === open.char && fence[1].length >= open.length && fence[2].trim() === "") {
      open = null;
    }
  });
  return { outside, open: open === null ? null : open.index };
}

/** The lines of a markdown text that are outside its fenced code blocks. */
export const linesOutsideFences = (lines) => readFences(lines).outside;

/** True when `line` is an ATX heading of level 1, 2 or 3 (CommonMark §4.2). */
const isSectionHeading = (line) => /^ {0,3}#{1,3}(?:[ \t]|$)/.test(line);
/**
 * True when `line` would turn a paragraph above it into a heading: a setext
 * underline, a run of `=` or of `-` (CommonMark §4.3).
 */
const isUnderline = (line) => /^ {0,3}(?:=+|-+)[ \t]*$/.test(line);

/**
 * One fragment, read: `{ month, heading, body, problems }`. `body` is the
 * entry's lines with no blank line first or last. `problems` are sentences
 * that begin with what is wrong, without the file's name.
 */
export function readFragment(text) {
  const lines = text.replace(/\n$/, "").split("\n");
  const problems = [];
  const heading = lines[0] ?? "";
  const headed = ENTRY_HEADING.exec(heading);
  if (!headed) {
    problems.push(
      `its first line must be the entry's heading, \`### YYYY-MM — <title>\` (a month, an em dash, a title), and is ${JSON.stringify(heading)}`,
    );
  }
  const rest = lines.slice(1);
  const { outside, open } = readFences(rest);
  if (open !== null) {
    problems.push(`line ${open + 2} opens a code fence that nothing closes: folded in, it would run on through the entries beneath it`);
  }
  for (const { index, line } of outside) {
    if (isSectionHeading(line)) {
      problems.push(`line ${index + 2} is a second heading (${JSON.stringify(line)}): a file is one entry, and a second change is a second file`);
    } else if (isUnderline(line) && index > 0 && rest[index - 1].trim() !== "") {
      problems.push(`line ${index + 2} (${JSON.stringify(line)}) would make the line above it a heading`);
    }
  }
  let first = 0;
  let last = rest.length;
  while (first < last && rest[first].trim() === "") first += 1;
  while (last > first && rest[last - 1].trim() === "") last -= 1;
  const body = rest.slice(first, last);
  if (body.length === 0) problems.push("it has no entry beneath its heading");
  return { month: headed ? headed[1] : null, heading, body, problems };
}

/** True when the tracked path `file` is an entry: any file in changes/ but its README. */
export const isFragment = (file) => file.startsWith(`${CHANGES_DIR}/`) && file !== CHANGES_README;

/**
 * The tracked fragments, by path, sorted. One the fold has deleted is still
 * tracked until the deletion is staged, and is no fragment of the tree.
 */
export function fragmentFiles(root = ROOT) {
  return trackedFiles(root, `${CHANGES_DIR}/`)
    .filter((file) => isFragment(file) && existsSync(join(root, file)))
    .sort();
}

/**
 * The tracked fragments, read: `{ file, name, month, heading, body }[]`, and
 * the problems found in them, as `<file>: <sentence>`.
 */
export function readFragments(root = ROOT) {
  const fragments = [];
  const problems = [];
  for (const file of fragmentFiles(root)) {
    const name = file.slice(CHANGES_DIR.length + 1);
    if (!FRAGMENT_NAME.test(name)) {
      problems.push(
        `${file}: its name must be <bead-id>.md or <bead-id>-<slug>.md (cloister-<6 hex>[-slug].md, the slug in lower case, digits and hyphens)`,
      );
      continue; // what it holds is read once its name says it is an entry
    }
    const fragment = readFragment(readFileSync(join(root, file), "utf8"));
    for (const problem of fragment.problems) problems.push(`${file}: ${problem}`);
    fragments.push({ file, name, month: fragment.month, heading: fragment.heading, body: fragment.body });
  }
  return { fragments, problems };
}

/**
 * The `## ` sections of a changelog's lines, in order: `{ index, heading,
 * month }` with `index` the heading's 0-based line and `month` set for a
 * month's section.
 */
export function changelogSections(lines) {
  return linesOutsideFences(lines)
    .filter(({ line }) => line.startsWith("## "))
    .map(({ index, line }) => ({ index, heading: line, month: MONTH_HEADING.exec(line)?.[1] ?? null }));
}

/** The problems in a changelog's text that a fold would trip on, as sentences with line numbers. */
export function changelogProblems(text) {
  const lines = text.split("\n");
  const sections = changelogSections(lines);
  const problems = [];
  const { open } = readFences(lines);
  if (open !== null) problems.push(`line ${open + 1}: a code fence opens that nothing closes, so everything beneath it is read as code`);
  const unreleased = sections.findIndex((section) => UNRELEASED_HEADING.test(section.heading));
  if (unreleased === -1) {
    problems.push("it has no `## [Unreleased]` section, which is where a reader is pointed to changes/");
    return problems;
  }
  const end = (at) => (at + 1 < sections.length ? sections[at + 1].index : lines.length);
  const within = (at) => linesOutsideFences(lines.slice(sections[at].index + 1, end(at)))
    .map(({ index, line }) => ({ number: sections[at].index + index + 2, line }));

  for (const { number, line } of within(unreleased)) {
    if (/^### /.test(line) || /^(?:[-*+]|\d+[.)])[ \t]/.test(line)) {
      problems.push(
        `line ${number}: [Unreleased] holds an entry (${JSON.stringify(line)}); it goes in ${CHANGES_DIR}/<bead-id>[-slug].md, which two open changes do not both edit`,
      );
    }
  }

  let newer = null;
  sections.forEach((section, at) => {
    if (section.month === null) return;
    if (at < unreleased) {
      problems.push(`line ${section.index + 1}: the month section ${section.heading} is above [Unreleased]`);
    }
    if (newer !== null && section.month >= newer) {
      problems.push(`line ${section.index + 1}: the month section ${section.heading} follows ## ${newer}; months run newest first, each once`);
    }
    newer = section.month;
    for (const { number, line } of within(at)) {
      if (!/^### /.test(line)) continue;
      const headed = ENTRY_HEADING.exec(line);
      if (!headed) {
        problems.push(`line ${number}: an entry under ${section.heading} is headed \`### ${section.month} — <title>\`, and this one is ${JSON.stringify(line)}`);
      } else if (headed[1] !== section.month) {
        problems.push(`line ${number}: an entry of ${headed[1]} is under ${section.heading}`);
      }
    }
  });
  return problems;
}

/** Every problem in the tracked tree, and how many fragments it holds. */
export function changelogFragmentProblems(root = ROOT) {
  const { fragments, problems } = readFragments(root);
  let changelog;
  try {
    changelog = readFileSync(join(root, CHANGELOG), "utf8");
  } catch (error) {
    return { fragments, problems: [...problems, `${CHANGELOG}: cannot be read: ${error.message}`] };
  }
  problems.push(...changelogProblems(changelog).map((problem) => `${CHANGELOG}: ${problem}`));

  const folded = new Set(linesOutsideFences(changelog.split("\n")).map(({ line }) => line));
  const first = new Map();
  for (const { file, heading } of fragments) {
    if (!ENTRY_HEADING.test(heading)) continue;
    if (folded.has(heading)) {
      problems.push(`${file}: ${CHANGELOG} already holds an entry headed ${JSON.stringify(heading)}; delete the file if it was folded, or give the entry its own title`);
    }
    if (first.has(heading)) {
      problems.push(`${file}: its heading is ${first.get(heading)}'s too (${JSON.stringify(heading)}); each entry has its own title`);
    } else {
      first.set(heading, file);
    }
  }
  return { fragments, problems };
}

function main() {
  const { fragments, problems } = changelogFragmentProblems(ROOT);
  if (problems.length > 0) {
    console.error(`lint-changelog-fragments: ${problems.length} problem(s):`);
    for (const problem of problems) console.error(`  ✘ ${problem}`);
    process.exit(1);
  }
  console.log(
    `lint-changelog-fragments: OK — ${fragments.length} entr${fragments.length === 1 ? "y" : "ies"} in ${CHANGES_DIR}/, each one a bead's, and ${CHANGELOG}'s [Unreleased] holds none`,
  );
}

if (startedAsScript(import.meta)) main();
