#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// changelog:fold — writes the entries under changes/ into CHANGELOG.md and
// deletes them (cloister-ca2582).
//
// A change adds its entry as a file of its own (lint/changelog-fragments.mjs
// says why, and holds each file's shape). This is the one writer of
// CHANGELOG.md's month sections:
//
//   - an entry goes to the top of the section its heading names, `## YYYY-MM`,
//     the files of one month in the order of their names;
//   - a month with no section yet gets one, placed so the months stay newest
//     first;
//   - each file folded is deleted.
//
// It reads the tracked files, as the rail does, and refuses, changing
// nothing, whatever the rail refuses. With nothing to fold it changes
// nothing, so a second run is a no-op.
//
//   node gen/changelog-fold.mjs

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CHANGELOG,
  CHANGES_DIR,
  UNRELEASED_HEADING,
  changelogFragmentProblems,
  changelogProblems,
  changelogSections,
} from "../lint/changelog-fragments.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** One entry as CHANGELOG.md holds it: its heading, a blank line, its body, a blank line. */
const entryLines = (fragment) => [fragment.heading, "", ...fragment.body, ""];

/**
 * The line a new section for `month` starts at: before the first month that is
 * older, else after the last month's section, else after [Unreleased]'s.
 */
function newSectionLine(lines, sections, month) {
  const older = sections.find((section) => section.month !== null && section.month < month);
  if (older) return older.index;
  const months = sections.filter((section) => section.month !== null);
  const last = months.length > 0 ? months[months.length - 1] : sections.find((section) => UNRELEASED_HEADING.test(section.heading));
  const after = sections[sections.indexOf(last) + 1];
  return after ? after.index : lines.length;
}

/**
 * A changelog's text with `fragments` folded in. `fragments` are as
 * `readFragments` returns them, in the order they are to stand within a month.
 * The text and the fragments are ones the rail passes.
 */
export function foldedChangelog(text, fragments) {
  const lines = text.split("\n");
  const months = [...new Set(fragments.map((fragment) => fragment.month))].sort().reverse();
  for (const month of months) {
    const entries = fragments.filter((fragment) => fragment.month === month).flatMap(entryLines);
    const sections = changelogSections(lines);
    const section = sections.find((candidate) => candidate.month === month);
    if (section) {
      // The heading, one blank line, the new entries, then what the section held.
      const start = section.index + 1;
      let next = start;
      while (next < lines.length && lines[next].trim() === "") next += 1;
      lines.splice(start, next - start, "", ...entries);
    } else {
      const at = newSectionLine(lines, sections, month);
      const blankAbove = at === 0 || lines[at - 1].trim() === "" ? [] : [""];
      lines.splice(at, 0, ...blankAbove, `## ${month}`, "", ...entries);
    }
  }
  return lines.join("\n");
}

/**
 * Folds the tracked entries under `root`'s changes/ into its CHANGELOG.md and
 * deletes them. Returns the files folded. Throws, having changed nothing,
 * when the rail refuses the tree.
 */
export function fold(root = ROOT) {
  const { fragments, problems } = changelogFragmentProblems(root);
  if (problems.length > 0) {
    throw new Error(`nothing is folded: lint:changelog-fragments refuses the tree\n${problems.map((problem) => `  ✘ ${problem}`).join("\n")}`);
  }
  if (fragments.length === 0) return [];
  const path = join(root, CHANGELOG);
  const folded = foldedChangelog(readFileSync(path, "utf8"), fragments);
  // What is written is a changelog the rail reads, with every entry in it.
  const wrong = changelogProblems(folded);
  const held = new Set(folded.split("\n"));
  for (const fragment of fragments) {
    if (!held.has(fragment.heading)) wrong.push(`the entry of ${fragment.file} is not in the result`);
  }
  if (wrong.length > 0) {
    throw new Error(`nothing is folded: the result would not be a changelog the rail reads\n${wrong.map((problem) => `  ✘ ${problem}`).join("\n")}`);
  }
  writeFileSync(path, folded);
  for (const fragment of fragments) rmSync(join(root, fragment.file));
  return fragments.map((fragment) => fragment.file);
}

function main() {
  let folded;
  try {
    folded = fold(ROOT);
  } catch (error) {
    console.error(`changelog-fold: ${error.message}`);
    process.exit(1);
  }
  if (folded.length === 0) {
    console.log(`changelog-fold: nothing to fold — ${CHANGES_DIR}/ holds no entry`);
    return;
  }
  console.log(`changelog-fold: wrote ${folded.length} entr${folded.length === 1 ? "y" : "ies"} into ${CHANGELOG} and deleted ${folded.length === 1 ? "its file" : "their files"}:`);
  for (const file of folded) console.log(`  ${file}`);
}

if (startedAsScript(import.meta)) main();
