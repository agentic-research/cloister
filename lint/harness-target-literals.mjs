#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:harness-target-literals — provider strings live in ONE file.
//
// cloister-742e19 / ADR-0057. A harness is a lattice participant, not a target
// the substrate special-cases: Claude Code and Codex are two
// `[[gateway.harnessTargets]]` rows in cluster.toml — the operator surface —
// not two branches in the harness path. This rail keeps that true by failing
// when a provider literal reappears in code.
//
// The declaration lives in cluster.toml rather than a JS table on purpose: a
// table in a script is still a config surface an operator cannot reach without
// editing JavaScript, which is the same defect one file over. Adding a harness
// is writing TOML.
//
// Without it the declaration model decays the ordinary way — someone adds
// `?? "claude"` or reads `process.env.ANTHROPIC_API_KEY` "just here", the
// declaration stops being the source of truth, and adding a third harness
// becomes a code change again. That is the drift this repo keeps rediscovering:
// an invariant with no rail is a comment.
//
// What it reads is what git tracks under each scanned path, every script there
// whatever its ending (`trackedScripts`, lint/lib/scripts.mjs), and it reads each
// as TypeScript's parser does (`parseScript`): a pattern is matched against the
// script's tokens, so a comment, which is none, is never read.
//
// Exit 0 clean, 1 on violations.

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { parseScript, trackedScripts } from "./lib/scripts.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The one file allowed to name providers. */
export const DECLARATION_FILE = "cluster.toml ([[gateway.harnessTargets]] + [[gateway.vaultProxyServices]])";

/**
 * Paths scanned — files, or directories whose every tracked script is read,
 * at any depth. The harness path, where a literal would actually bite.
 * `cli/lib/harness` and `src/harness-shim` are DIRECTORIES on purpose: a rail
 * that enumerates files goes blind to the next one added beside them, as it
 * was when the harness logic moved into `cli/lib/harness` from
 * dev/harness-dev.mjs.
 *
 * The two commands are the doors to that path. `cloister skills` read one
 * provider's state directory by name, whatever harness was declared, and
 * nothing here read the file (ADR-0061, amended 2026-12-20).
 */
export const SCANNED = [
  "dev/harness-dev.mjs",
  "src/harness-shim",
  "cli/lib/harness",
  "cli/commands/run.mjs",
  "cli/commands/skills.mjs",
];

/**
 * The tracked scripts under SCANNED in `root`, as git lists them: each that
 * a path names, or that lies beneath one. A path that names no tracked script
 * reads none.
 * @param {string} root
 * @returns {string[]} paths relative to root
 */
export function scannedFiles(root = ROOT) {
  return trackedScripts(root).filter((path) => SCANNED.some((scanned) => path === scanned || path.startsWith(`${scanned}/`)));
}

// Provider-identifying substrings. Case-insensitive. Deliberately narrow:
// matching bare "claude" would fire on every mention of Claude Code in prose,
// and a rail that cries wolf gets suppressed. These are the tokens that only
// appear when code is hardcoding a provider rather than reading a declaration:
// a provider's name, its hosts and headers, a harness's variables, and the
// name of a harness written as a string literal, in each of JavaScript's
// three quotes.
export const PROVIDER_PATTERNS = [
  "anthropic",
  "openai",
  "api.anthropic.com",
  "api.openai.com",
  "x-api-key",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  '"claude"',
  "'claude'",
  "`claude`",
  '"codex"',
  "'codex'",
  "`codex`",
];

/**
 * @param {string} root
 * @returns {{file: string, line: number, pattern: string, text: string}[]}
 */
export function findViolations(root = ROOT) {
  const hits = [];
  for (const rel of scannedFiles(root)) {
    const raw = readFileSync(resolve(root, rel), "utf8");
    // Comments are exempt, deliberately. A comment cannot hardcode behavior,
    // and the useful thing operators read is usage examples naming both
    // harnesses ("Codex: OPENAI_BASE_URL=…"). Flagging those would force
    // deleting real documentation to satisfy a lint — which is how a rail
    // earns a blanket suppression and stops protecting anything.
    const rawLines = raw.split("\n");
    codeText(rel, raw).split("\n").forEach((text, i) => {
      if (!text.trim()) return;
      for (const pattern of PROVIDER_PATTERNS) {
        if (text.toLowerCase().includes(pattern.toLowerCase())) {
          hits.push({ file: rel, line: i + 1, pattern, text: rawLines[i].trim() });
          break; // one finding per line is enough to act on
        }
      }
    });
  }
  return hits;
}

/**
 * The text of the script `file`, each character that is no part of a token
 * blanked; a line ends where it ended, so line numbers hold.
 *
 * What is a token is the parser's to say, not a scan of the text's: the `//`
 * in `"https://api.anthropic.com"` is part of a string, and a scan that read
 * it as a comment let exactly the literal this rail exists for pass clean
 * (cloister-742e19). The tokens are the leaves of the tree the parser builds,
 * and what lies between them is whitespace and comments. A JSDoc comment the
 * parser keeps as a node of its own is a comment all the same.
 *
 * @param {string} file
 * @param {string} text
 * @returns {string}
 */
export function codeText(file, text) {
  const source = parseScript(file, text);
  const kept = new Uint8Array(text.length);
  const visit = (node) => {
    if (ts.isJSDoc(node)) return;
    const children = node.getChildren(source);
    if (children.length === 0) {
      const start = node.getStart(source);
      if (start < node.end) kept.fill(1, start, node.end);
      return;
    }
    for (const child of children) visit(child);
  };
  visit(source);
  let code = "";
  for (let at = 0; at < text.length; at += 1) code += kept[at] === 1 || text[at] === "\n" ? text[at] : " ";
  return code;
}

function main() {
  const violations = findViolations();
  if (violations.length === 0) {
    console.log(`lint-harness-target-literals: clean ✓`);
    console.log(`  ${scannedFiles().length} tracked script(s) scanned, ${PROVIDER_PATTERNS.length} provider pattern(s)`);
    console.log(`  provider literals confined to ${DECLARATION_FILE} (cloister-742e19)`);
    return 0;
  }
  console.error(`lint-harness-target-literals: ${violations.length} provider literal(s) outside ${DECLARATION_FILE}\n`);
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line}  matched ${JSON.stringify(v.pattern)}`);
    console.error(`    ${v.text}`);
  }
  console.error(`\n  Provider-specific values belong in cluster.toml as a`);
  console.error(`  [[gateway.harnessTargets]] row (or its [[gateway.vaultProxyServices]]`);
  console.error(`  entry), read through TARGET.<field> / SVC.<field>. Adding a harness must`);
  console.error(`  not require editing code (cloister-742e19, ADR-0057).`);
  return 1;
}

if (startedAsScript(import.meta)) {
  process.exit(main());
}
