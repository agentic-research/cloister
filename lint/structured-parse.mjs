#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:structured-parse — a file in a format with a parser is parsed, not
// matched by hand (cloister-2fb46a, cloister-ca2582).
//
// ── The bug this is made of ───────────────────────────────────────────────
//
// `lint-binding-parity` once read wrangler.toml's bindings with a
// line-anchored `name = "X"` pattern. It missed every Durable Object binding,
// because wrangler declares them as inline tables:
//
//     bindings = [ { name = "BEAD_STORE", class_name = "BeadStore" }, ... ]
//
// The rail then reported four violations that did not exist. That direction
// is the cheap one: a phantom finding gets investigated. The same mistake the
// other way round is the expensive one: a pattern that matches too little
// reports clean, and a phantom pass gets trusted. TOML, JSON and YAML have
// parsers in this tree, so a reader of one uses its parser.
//
// ── What it reads ─────────────────────────────────────────────────────────
//
// Every tracked script, with TypeScript's parser, as one program:
// lib/read-flow.mjs follows each file a script reads to each place its text
// is matched, the way a taint analysis follows a value (Semgrep's taint mode,
// CodeQL's data flow), and says what the program says of the file's name:
// the endings it may have, and whether it may be a name the program does not
// say. Its header says what it follows, and what it does not.
//
// A match is refused when the file may be in a format with a parser here
// (PARSERS): its name ends in a parser's ending, or what the program says of
// its end is part of one (a name known only to end in "ml" may be YAML). A
// file system may compare names without case, so endings are compared
// without it. `.capnp` has no JavaScript parser (`capnp eval` reads it,
// lib/workerd-config.mjs), and `.jsonl` is read line by line, which is how it
// is parsed.
//
// A match on the text of a file whose name the program does not say is
// refused as well: the rail cannot say the file has no parser, so the program
// names it, or a marker says why it reads text. A program names a file by a
// string or a path made from one, by a condition on its name (`endsWith`,
// `===`, `extname`, a list's `includes`, a `case`, a pattern anchored at its
// end), or by what lists it (`git ls-files` with pathspecs, `globSync` with a
// pattern).
//
// Followed so, a reason for an exemption is a property of the code, not of
// how near two lines are: what this rail read before, a read with a matching
// call within twelve lines of it, refused a read whose text was hashed beside
// an unrelated `.slice(`, passed a text matched thirteen lines down, and
// never read a file another function listed.
//
// ── The escape hatch ──────────────────────────────────────────────────────
//
// A comment that starts with `lint-allow-rawparse:` and says why a parser
// will not do exempts each match whose read, or whose matching call, is on
// its line or one of the ALLOW_LOOKBACK lines below it, with no nearer marker
// between: the same convention as `lint-allow-silent`. A marker that exempts
// nothing is refused, so one does not outlive the code it was for, and so is
// one that gives no reason.
//
// Exit 0 clean, 1 on problems.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { readFlow } from "./lib/read-flow.mjs";
import { trackedFiles } from "./lib/tracked-files.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PATHSPECS = ["*.mjs", "*.cjs", "*.js", "*.jsx", "*.ts", "*.mts", "*.cts", "*.tsx"];

export const ALLOW_MARKER = "lint-allow-rawparse:";

/** Lines below a marker whose read or matching call it exempts, besides its own. */
export const ALLOW_LOOKBACK = 5;

/** The formats this tree has a parser for, by the ending of a file's name. */
export const PARSERS = [
  { ending: ".toml", format: "TOML", parser: "smol-toml's parse" },
  { ending: ".json", format: "JSON", parser: "JSON.parse" },
  { ending: ".yaml", format: "YAML", parser: "the yaml package's parse, or parseAllDocuments for a file of several" },
  { ending: ".yml", format: "YAML", parser: "the yaml package's parse, or parseAllDocuments for a file of several" },
];

/** The parser for a file name, or null when its format has none here. */
export function parserFor(name) {
  const lower = name.toLowerCase();
  return PARSERS.find((p) => lower.endsWith(p.ending)) ?? null;
}

/**
 * The formats with a parser a file whose name ends in `ending` is in: each it
 * surely is in, and, when none, each it may be in, whose ending ends in it.
 */
export function formatsOf(ending) {
  const lower = ending.toLowerCase();
  const surely = PARSERS.filter((p) => lower.endsWith(p.ending));
  return { surely, maybe: surely.length > 0 ? [] : PARSERS.filter((p) => p.ending.endsWith(lower)) };
}

/** Every tracked script the rail reads, relative to `root`. */
export function scripts(root = ROOT) {
  return trackedFiles(root, ...PATHSPECS);
}

/** Whether a marker on `markerLine` exempts what is on `line`. */
const exempts = (markerLine, line) => markerLine <= line && line - markerLine <= ALLOW_LOOKBACK;

/**
 * Each marker in a parsed script. Comments are trivia beside tokens, so each
 * token's leading and trailing comments are read, by the parser's own
 * reckoning of where tokens are.
 */
function markersIn(source) {
  const text = source.text;
  const comments = new Map();
  const gather = (node) => {
    for (const range of [...(ts.getLeadingCommentRanges(text, node.pos) ?? []), ...(ts.getTrailingCommentRanges(text, node.end) ?? [])]) {
      comments.set(range.pos, range);
    }
    for (const child of node.getChildren(source)) gather(child);
  };
  gather(source);
  const list = [];
  for (const range of [...comments.values()].sort((a, b) => a.pos - b.pos)) {
    const raw = text.slice(range.pos, range.end);
    const body = (range.kind === ts.SyntaxKind.SingleLineCommentTrivia ? raw.slice(2) : raw.slice(2, -2)).replace(/^[\s*]+/, "");
    if (!body.startsWith(ALLOW_MARKER)) continue;
    const at = source.getLineAndCharacterOfPosition(range.pos);
    list.push({ line: at.line + 1, column: at.character + 1, text: raw.split("\n")[0].trim().slice(0, 100), reason: body.slice(ALLOW_MARKER.length).trim() });
  }
  return list;
}

const quoted = (names) => [...names].sort().map((name) => JSON.stringify(name)).join(" or ");
const formatNames = (formats) => [...new Set(formats.map((p) => p.format))];
const formatList = (formats) => {
  const names = formatNames(formats);
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
};
const parserList = (formats) => [...new Map(formats.map((p) => [p.format, p])).values()].map((p) => `${p.format}'s is ${p.parser}`).join("; ");

/**
 * Each refusal across a set of scripts: a match no marker exempts, and a
 * marker that exempts nothing or gives no reason. Its kind says which: a
 * match on a file in a format with a parser (`format`), on one whose name may
 * be (`maybe`), on one whose name the program does not say (`unnamed`), a
 * marker that exempts nothing (`unused-marker`) and one with no reason
 * (`bare-marker`); `formats` names the formats of the first two.
 *
 * @param {Map<string, string>} files
 * @param {ReturnType<typeof readFlow>} [flow]  what lib/read-flow.mjs says of `files`, when the caller has it
 * @returns {{file: string, line: number, column: number, text: string, kind: string, formats: string[], reason: string}[]}
 */
export function refusals(files, flow = readFlow(files)) {
  const { matches, sources } = flow;
  const markers = new Map([...sources].map(([path, source]) => [path, markersIn(source)]));
  const out = [];
  const used = new Set();
  // The marker that exempts what is on a line: the nearest on it or above it, within its lines.
  const nearest = (file, line) => (markers.get(file) ?? []).filter((m) => exempts(m.line, line)).at(-1);
  const exempted = (match) => {
    const exempting = [nearest(match.sinkFile, match.sinkLine), nearest(match.readFile, match.readLine)].filter(Boolean);
    for (const marker of exempting) used.add(marker);
    return exempting.length > 0;
  };
  const readAt = (match) => (match.readFile === match.sinkFile ? `line ${match.readLine}` : `${match.readFile}:${match.readLine}`);
  const escape = `say why a parser will not do in a comment that starts "${ALLOW_MARKER}" on the read's line or the match's, or up to ${ALLOW_LOOKBACK} lines above`;
  for (const match of matches) {
    const surely = new Map();
    const maybe = new Map();
    for (const name of match.names) {
      const formats = formatsOf(name);
      if (formats.surely.length > 0) surely.set(name, formats.surely);
      else if (formats.maybe.length > 0) maybe.set(name, formats.maybe);
    }
    if (surely.size === 0 && maybe.size === 0 && !match.open) continue;
    if (exempted(match)) continue;
    const at = { file: match.sinkFile, line: match.sinkLine, column: match.sinkColumn, text: match.sinkText };
    if (surely.size > 0) {
      const formats = [...surely.values()].flat();
      out.push({
        ...at, kind: "format", formats: formatNames(formats),
        reason: `${match.op} matches the text of a file whose name ends in ${quoted(surely.keys())}, read at ${readAt(match)}. ` +
          `${formatList(formats)} has a parser here (${parserList(formats)}): parse it, or ${escape}`,
      });
    } else if (maybe.size > 0) {
      const formats = [...maybe.values()].flat();
      out.push({
        ...at, kind: "maybe", formats: formatNames(formats),
        reason: `${match.op} matches the text of a file whose name ends in ${quoted(maybe.keys())}, read at ${readAt(match)}, so it may be ` +
          `${formatList(formats)}, which has a parser here (${parserList(formats)}): name the file by its ending, parse it, or ${escape}`,
      });
    } else {
      out.push({
        ...at, kind: "unnamed", formats: [],
        reason: `${match.op} matches the text of a file read at ${readAt(match)} whose name this program does not say, so the rail ` +
          `cannot say it has no parser: name the file, or select it by its name's ending (endsWith, ===, extname, a pattern ` +
          `anchored at its end), which the rail reads, or ${escape}`,
      });
    }
  }
  for (const [file, list] of markers) {
    for (const marker of list) {
      const at = { file, line: marker.line, column: marker.column, text: marker.text, formats: [] };
      if (marker.reason === "") {
        out.push({ ...at, kind: "bare-marker", reason: `a marker says why a parser will not do: give the reason after "${ALLOW_MARKER}"` });
      } else if (!used.has(marker)) {
        out.push({
          ...at,
          kind: "unused-marker",
          reason: `this marker exempts nothing: no read of a file this rail reads as text, or match of one, is on its line or the ` +
            `${ALLOW_LOOKBACK} below it. Remove it, or move it above the read or the match it is for`,
        });
      }
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
}

/** Each refusal in one script read alone. */
export function refusedIn(path, text) {
  return refusals(new Map([[path, text]])).map(({ file, ...refusal }) => refusal);
}

/** Every tracked script under `root`, as the set `refusals` reads. */
export function program(root = ROOT) {
  const files = new Map();
  for (const file of scripts(root)) {
    try {
      files.set(file, readFileSync(resolve(root, file), "utf8"));
    } catch (error) {
      // A tracked path deleted in the working tree holds no read; anything
      // else is reported.
      if (error.code !== "ENOENT") throw error;
    }
  }
  return files;
}

/** Every refusal across the tracked tree: [{file, line, column, text, reason}]. */
export function problems(root = ROOT) {
  return refusals(program(root));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = program();
  const found = refusals(files);
  if (found.length > 0) {
    console.error(`lint-structured-parse: ${found.length} problem(s):`);
    for (const p of found) console.error(`  ${p.file}:${p.line}:${p.column}: ${p.text}\n    ${p.reason}`);
    process.exit(1);
  }
  console.log(`lint-structured-parse: every file that ${files.size} tracked scripts read and match is named, and parsed where it has a parser, or matched where a marker says why ✓`);
}
