#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:spec-citation — a citation must resolve (cloister-e83a33).
//
// The tree cites the normative wire specs as `leyline-schema-spec/<path>`. No
// directory of that name exists in any checkout: the real location is
// ley-line-open's `rs/ll-core/schema-spec/`. The short root is an alias,
// declared once here (SPEC_ALIAS), and readable where the long path is not.
//
// That is not cosmetic. The citation is how a reader (human or agent) finds the
// contract a type is supposed to conform to. A root that resolves nowhere reads
// as "the spec is local", which is how a session nearly designed an Apache-2.0
// carveout in cloister for a contract ley-line-open already owns (ADR-0035). A
// bad pointer produced a bad ownership inference.
//
// ── What it reads ─────────────────────────────────────────────────────────
//
// Every file git tracks as text (lib/tracked-files.mjs), which is what a reader
// of the repository can open: the code and its tests, the docs, the changelog
// and its entries alike. A citation in a record is a pointer as much as one in
// a doc, and lint:doc-links holds a record's links the same way. The bead store
// (BEAD_STORE) is not read: bd writes it, never a person, and a bead names the
// work to be done, which is often a spec not written yet.
//
// A citation is the alias and the path characters after it. Dots that end one
// are the text's, a sentence's end or an ellipsis: `leyline-schema-spec/...`
// cites the root.
//
// ── Two checks, split by portability ─────────────────────────────────────
//
//   FORM (always):     a citation is written in normal form, as
//                      `path.posix.normalize` writes it: no `.`, `..` or empty
//                      segment. A step out of the spec would resolve to a place
//                      in the checkout that is no spec, and pass the existence
//                      check whatever it meant.
//   EXISTENCE (local): a citation resolves to a file or directory in the LLO
//                      checkout. Skipped when there is none, unless
//                      CLOISTER_LLO_REQUIRED=1: CI's llo-checked job clones LLO
//                      at the pinned tag for this check and sets it.
//
// The split matters. A rail whose only check needs a sibling checkout is
// vacuous exactly where it would be most useful, so the form half runs
// everywhere, and the tests run the existence half against a checkout of their
// own.
//
// Exit 0 clean, 1 on violations.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { trackedTextFiles } from "./lib/tracked-files.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The declared alias. Citations write the short root; it resolves to LLO's
 * schema-spec directory. Declared ONCE here so a move upstream is a one-line
 * change rather than one in every file that cites a spec, which is the whole
 * reason the alias is worth keeping instead of inlining the long path.
 */
export const SPEC_ALIAS = "leyline-schema-spec/";

/**
 * Escape hatch for a citation that points at a spec which does not exist YET —
 * a deliberate forward reference in a plan, not a rotted link. Same shape as
 * `lint:silent-swallow`'s `lint-allow-silent: <reason>`, and for the same
 * reason: an exemption should be explicit, reasoned, and greppable, never a
 * blanket directory carve-out that also hides the real breakage it was not
 * meant to cover. It exempts a citation from the existence check, never from
 * the form: a spec not written yet has a path all the same.
 *
 * Write it on the citation's line or the line above:
 *   lint-allow-unresolved: <why this path does not exist yet>
 */
export const ALLOW_MARKER = "lint-allow-unresolved:";
export const SPEC_REAL_SUBPATH = "rs/ll-core/schema-spec";

/** The bead store, which the rail does not read (see the header). */
export const BEAD_STORE = ".beads/";

/** The alias and the path characters after it, wherever it is written. */
const CITATION = new RegExp(`${SPEC_ALIAS}[A-Za-z0-9._/-]*`, "g");

/** Where ley-line-open is checked out, if it is. */
export function lloRoot(env = process.env) {
  const explicit = env.CLOISTER_LLO_ROOT;
  if (explicit) return explicit;
  return join(homedir(), "remotes/art/ley-line-open");
}

/**
 * The citations in one file's text, each with its line, its path, and whether
 * ALLOW_MARKER sits on its line or the one above: prose wraps, and forcing the
 * marker onto the citation's line would mangle the paragraph it documents.
 *
 * @param {string} file the file's path, relative to the repository's root
 * @param {string} text the file's text
 * @returns {{ file: string, line: number, path: string, allowed: boolean }[]}
 */
export function citationsIn(file, text) {
  const lines = text.split("\n");
  return lines.flatMap((line, at) =>
    [...line.matchAll(CITATION)].map((match) => ({
      file,
      line: at + 1,
      path: match[0].replace(/\.+$/, ""),
      allowed: line.includes(ALLOW_MARKER) || (lines[at - 1] ?? "").includes(ALLOW_MARKER),
    })),
  );
}

/**
 * Every citation in the tree: each file git tracks as text, the bead store
 * aside.
 *
 * @returns {{ file: string, line: number, path: string, allowed: boolean }[]}
 */
export function findCitations(root = ROOT) {
  return trackedTextFiles(root)
    .filter((file) => !file.startsWith(BEAD_STORE))
    .flatMap((file) =>
      // lint-allow-rawparse: a citation is prose, in a comment or a string alike, and a parser drops the comments.
      citationsIn(file, readFileSync(join(root, file), "utf8")),
    );
}

/**
 * Why `citation` is not in normal form, or null when it is.
 *
 * @param {string} citation
 * @returns {string | null}
 */
export function citationFormProblem(citation) {
  const normal = posix.normalize(citation);
  if (normal === citation) return null;
  return normal.startsWith(SPEC_ALIAS)
    ? `is not in normal form: cite it as ${normal}`
    : `steps out of the spec: its normal form is ${normal}`;
}

/**
 * Resolve a citation to its real location under the LLO checkout.
 * @returns {string} absolute path (may not exist)
 */
export function resolveCitation(citation, lloRootPath) {
  const rest = citation.slice(SPEC_ALIAS.length);
  return join(lloRootPath, SPEC_REAL_SUBPATH, rest);
}

/**
 * What the rail finds wrong with `citations`: each one not in normal form,
 * and, with an LLO checkout at `llo`, each one the marker does not allow that
 * resolves to nothing there. With no checkout the existence check is
 * `skipped`, or, when it is `required`, `missing`.
 *
 * @param {{ file: string, line: number, path: string, allowed: boolean }[]} citations
 * @param {{ llo?: string, required?: boolean }} [options]
 * @returns {{ problems: string[], existence: "checked" | "skipped" | "missing", allowed: number }}
 *   `allowed` is how many citations resolve to nothing and the marker let
 *   through.
 */
export function citationProblems(
  citations,
  { llo = lloRoot(), required = process.env.CLOISTER_LLO_REQUIRED === "1" } = {},
) {
  const problems = [];
  const normal = [];
  for (const c of citations) {
    const form = citationFormProblem(c.path);
    if (form) problems.push(`${c.file}:${c.line}: ${c.path} ${form}`);
    else normal.push(c);
  }
  if (!existsSync(join(llo, SPEC_REAL_SUBPATH))) {
    // CI's llo-checked job clones LLO for exactly this check; a missing
    // checkout there is a broken job, not a reason to skip.
    return { problems, existence: required ? "missing" : "skipped", allowed: 0 };
  }
  let allowed = 0;
  for (const c of normal) {
    const at = resolveCitation(c.path, llo);
    if (existsSync(at)) continue;
    if (c.allowed) allowed += 1;
    else problems.push(`${c.file}:${c.line}: ${c.path} resolves to nothing, at ${at}`);
  }
  return { problems, existence: "checked", allowed };
}

function main() {
  const citations = findCitations();
  const llo = lloRoot();
  const { problems, existence, allowed } = citationProblems(citations, { llo });
  if (existence === "missing") {
    console.error(`lint-spec-citation: CLOISTER_LLO_REQUIRED=1 and no ley-line-open checkout at ${llo}`);
  }
  if (problems.length > 0) {
    console.error(`lint-spec-citation: ${problems.length} citation(s) to fix\n`);
    for (const problem of problems) console.error(`  ${problem}`);
    console.error(`\n  A citation is how a reader finds the contract a type conforms to.`);
    console.error(`  One that resolves nowhere reads as "the spec is local", which is how`);
    console.error(`  ownership gets inferred wrongly (ADR-0035). Fix the path, or remove the`);
    console.error(`  citation if the spec no longer exists.`);
  }
  if (existence === "missing" || problems.length > 0) return 1;
  console.log(`lint-spec-citation: ${citations.length} citation(s), each in normal form`);
  if (existence === "checked") {
    console.log(`  ${citations.length - allowed} resolve under ${join(llo, SPEC_REAL_SUBPATH)}`);
    if (allowed > 0) console.log(`  ${allowed} forward reference(s) do not, which ${ALLOW_MARKER} allows`);
  } else {
    console.log(`  existence check SKIPPED — no ley-line-open checkout at ${llo}`);
    console.log(`  (set CLOISTER_LLO_ROOT to enable it)`);
  }
  return 0;
}

if (startedAsScript(import.meta)) {
  process.exit(main());
}
