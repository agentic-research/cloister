#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:origin-derivation — a Confidence is DERIVED, never declared (ADR-0065
// decision 3, cloister-16f81c), and an origin entry, which one is derived
// from, is written by the module that derives it (amended 2026-12-26).
//
// The ADR's claim is that confidence is a consequence of provenance rather than
// a value someone sets. A type alias cannot enforce that: `const c: Confidence =
// "attested"` type-checks perfectly and is exactly the defect — an artifact
// asserting a property of its own provenance that nothing verified.
//
// So the rule is locality, in the same shape as `lint:lease-gate-source` (the
// root pubkey is read only in its resolver) and `lint:trust-env-locality` (a
// trust secret is read only in its own resolver): the Confidence vocabulary
// lives in ONE module, and everywhere else obtains a value by calling it.
//
// An origin entry says who vouches for a source, and each of that module's
// constructors says it of the one thing it may be said of: a peer of what it
// declares, nobody of the sources a set does not name, cloister of the
// endpoint it asked, and then never alone (`upstreamOrigins`). So no other
// file of the gateway's code gives an object the field that says it, `vouchedBy`,
// and this half has no marker. A field given a value after its object is
// written is the type-check's to refuse, since an entry's are readonly, and an
// entry made of another (a spread, a parsed text) is not followed.
//
// Why this rail and not a propagation check: phase 1 has a single composing
// stage, so a "did you union your inputs' origin sets" check would have nothing
// to compare and would pass vacuously. This one has teeth on day one, and the
// propagation rail becomes checkable when phase 2 adds the second stage.
//
// What it reads is the gateway's code, as the gate's tsc reads it
// (`gatewayCode`, lint/lib/gateway-program.mjs): the string literals of each
// script, by the parser, so a literal is its value however it is quoted or
// escaped, and a comment, which holds none, is never read; and the name of
// each member an object literal or a class writes, a computed one by its type.
// A tracked script of the gateway's code that the program does not hold is
// refused rather than left unread.
//
// Exit 0 clean, 1 on violations.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { gatewayCode } from "./lib/gateway-program.mjs";
import { markersIn } from "./lib/markers.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The one module allowed to name the vocabulary. Everything else calls
 * `deriveConfidence` / `mayAttestFully`.
 */
export const OWNER = "src/wire/origin.ts";

/**
 * The Confidence values, deliberately PREFIXED.
 *
 * A first draft matched bare "attested"/"asserted"/"unknown" and fired seven
 * times on the shipped tree — author defaults, error codes, an HTTP fallback —
 * every one a false positive, because "unknown" is a word this codebase already
 * uses for unrelated things. A rail that cries wolf gets an allow-marker pasted
 * over it and stops meaning anything.
 *
 * Prefixing made the vocabulary distinctive instead of widening the exemption
 * list: when a check collides with ordinary usage, narrow what it OWNS rather
 * than enumerating what it forgives.
 */
export const CONFIDENCE_LITERALS = ["origin-attested", "origin-asserted", "origin-unknown"];

/** The field of an origin entry that says who vouches for it (`OriginEntry`, OWNER). */
export const VOUCHER = "vouchedBy";

/**
 * Same escape-hatch shape as `lint:silent-swallow`'s `lint-allow-silent:` —
 * explicit, reasoned, greppable, per-line rather than a directory carve-out.
 * Write it in a comment on the offending line or the one above; the marker's
 * words in a string are no marker (`markersIn`, lint/lib/markers.mjs).
 */
export const ALLOW_MARKER = "lint-allow-confidence-literal:";

/**
 * What the gateway's code at `root` writes outside OWNER: each Confidence
 * literal no marker exempts (`declared`), and each origin entry (`entries`),
 * a member named VOUCHER of an object literal or a class; and each script of
 * that code its program does not hold (`unread`).
 *
 * @param {string} root
 * @returns {Record<"declared" | "entries", { file: string, line: number, text: string }[]> & { unread: string[] }}
 */
export function findViolations(root = ROOT) {
  const { checker, files, unread } = gatewayCode(root);
  /** The text a member is named, a computed name by its type when that is one text. */
  const memberName = (name) => {
    if (!ts.isComputedPropertyName(name)) return name.text;
    const type = checker.getTypeAtLocation(name.expression);
    return type.isStringLiteral() ? type.value : undefined;
  };
  const declared = [];
  const entries = [];
  for (const { rel, sourceFile } of files) {
    if (rel === OWNER) continue;
    const exempt = new Set(markersIn(sourceFile, ALLOW_MARKER).flatMap(({ line }) => [line, line + 1]));
    const found = (node) => {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      return { file: rel, line, text: lineText(sourceFile, line) };
    };
    const visit = (node) => {
      if (ts.isStringLiteralLike(node) && CONFIDENCE_LITERALS.includes(node.text)) {
        const literal = found(node);
        if (!exempt.has(literal.line)) declared.push(literal);
      } else if ((ts.isObjectLiteralElementLike(node) || ts.isClassElement(node)) && node.name !== undefined
          && memberName(node.name) === VOUCHER) {
        entries.push(found(node));
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { declared, entries, unread };
}

/** The text of line `line` (from 1) of `sourceFile`, trimmed, by the parser's table of where each line starts. */
function lineText(sourceFile, line) {
  const starts = sourceFile.getLineStarts();
  return sourceFile.text.slice(starts[line - 1], starts[line] ?? sourceFile.text.length).trim();
}

/** What a run over the checkout at `root` prints, and the code it ends with. */
export function main(root = ROOT) {
  const { declared, entries, unread } = findViolations(root);
  if (declared.length === 0 && entries.length === 0 && unread.length === 0) {
    console.log(`lint-origin-derivation: OK — a Confidence and an origin entry are written only by ${OWNER}.`);
    return 0;
  }
  if (declared.length > 0) {
    console.error(
      `lint:origin-derivation: ${declared.length} declared Confidence value(s).\n` +
        `A Confidence must come from deriveConfidence() in ${OWNER} — a literal is a\n` +
        `claim about provenance that nothing verified, which is the defect ADR-0065\n` +
        `decision 3 exists to remove.\n`,
    );
    for (const v of declared) console.error(`  ${v.file}:${v.line}  ${v.text}`);
    console.error(
      `\nIf a literal is genuinely right here (a test fixture, a wire-format\n` +
        `constant), say why in a comment on the line or the one above:\n` +
        `  ${ALLOW_MARKER} <reason>`,
    );
  }
  if (entries.length > 0) {
    console.error(
      `lint:origin-derivation: ${entries.length} origin entry(ies) written outside ${OWNER}.\n` +
        `Take one from a constructor there: \`declaredOrigin\` for a source a peer\n` +
        `declares, \`upstreamOrigins\` for what an upstream answers, whose own sources\n` +
        `are not named (ADR-0065, amended 2026-12-26).\n`,
    );
    for (const v of entries) console.error(`  ${v.file}:${v.line}  ${v.text}`);
  }
  for (const rel of unread) {
    console.error(`  ${rel}: a script of the gateway's code that its program does not hold, so the rail cannot read it`);
  }
  return 1;
}

if (startedAsScript(import.meta)) {
  process.exit(main());
}
