#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:structured-parse — a file in a format with a parser is parsed, not
// matched by hand, and a file with one reader is parsed by it alone
// (cloister-2fb46a, cloister-ca2582).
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
// ── One reader ────────────────────────────────────────────────────────────
//
// Some files are parsed in one module, which every other module asks, so
// every command reads the file alike (READERS). The lock, cluster.lock.toml,
// is one: each command once parsed it itself, and read its rows its own way
// (ADR-0083, amended 2026-12-22). lib/read-flow.mjs also says where a read's
// text is parsed, by smol-toml, the yaml package or `JSON.parse`, and a
// parse of a file whose name the program says ends in a READERS name is
// refused anywhere but that name's reader, tests included: a test reads the
// file as a command does. So is a row whose reader parses no such file, and,
// over the whole tree, one whose reader is not a tracked script. No marker
// exempts a parse: a reader that hands on the text as written serves a
// caller that needs it so.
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

import { markersIn } from "./lib/markers.mjs";
import { readFlow } from "./lib/read-flow.mjs";
import { trackedScripts } from "./lib/scripts.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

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

/**
 * Files one module parses: a file whose name ends in `name` is parsed in
 * `reader` alone, and every other module reads it `through` the reader's
 * functions, so every command reads it alike. Names are compared without
 * case, as PARSERS' endings are.
 */
export const READERS = [
  {
    name: "cluster.lock.toml",
    reader: "cli/lib/cluster/lockfile.mjs",
    through:
      "clusterLock (cli/lib/cluster/cluster-lock.mjs) where its cluster.toml is read too, else readLock or readLockText, " +
      "or previousLock to read a lock that is replaced as written",
    decision: "ADR-0083, amended 2026-12-22",
  },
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

/** Whether a marker on `markerLine` exempts what is on `line`. */
const exempts = (markerLine, line) => markerLine <= line && line - markerLine <= ALLOW_LOOKBACK;

const quoted = (names) => [...names].sort().map((name) => JSON.stringify(name)).join(" or ");
const formatNames = (formats) => [...new Set(formats.map((p) => p.format))];
const formatList = (formats) => {
  const names = formatNames(formats);
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
};
const parserList = (formats) => [...new Map(formats.map((p) => [p.format, p])).values()].map((p) => `${p.format}'s is ${p.parser}`).join("; ");

/**
 * Each refusal across a set of scripts: a match no marker exempts, a marker
 * that exempts nothing or gives no reason, a parse of a file outside its one
 * reader, and a reader that parses no such file. Its kind says which: a
 * match on a file in a format with a parser (`format`), on one whose name may
 * be (`maybe`), on one whose name the program does not say (`unnamed`), a
 * marker that exempts nothing (`unused-marker`) and one with no reason
 * (`bare-marker`), a parse outside the reader (`reader`) and a READERS row
 * that holds nothing (`unread`); `formats` names the formats of the first
 * two.
 *
 * @param {Map<string, string>} files
 * @param {ReturnType<typeof readFlow>} [flow]  what lib/read-flow.mjs says of `files`, when the caller has it
 * @param {{readers?: typeof READERS, whole?: boolean}} [options]  the files with one reader, and whether
 *   `files` is every tracked script, so a reader that is not among them is not one
 * @returns {{file: string, line: number, column: number, text: string, kind: string, formats: string[], reason: string}[]}
 */
export function refusals(files, flow = readFlow(files), { readers = READERS, whole = false } = {}) {
  const { matches, parses, sources } = flow;
  const markers = new Map([...sources].map(([path, source]) => [path, markersIn(source, ALLOW_MARKER)]));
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
  // A file with one reader: each parse of it elsewhere, and a row that holds nothing.
  const parsing = new Set();
  for (const parse of parses) {
    for (const row of readers) {
      const named = parse.names.filter((name) => name.toLowerCase().endsWith(row.name));
      if (named.length === 0) continue;
      if (parse.sinkFile === row.reader) {
        parsing.add(row);
        continue;
      }
      out.push({
        file: parse.sinkFile, line: parse.sinkLine, column: parse.sinkColumn, text: parse.sinkText, kind: "reader", formats: [],
        reason: `${parse.op} parses a file whose name ends in ${quoted(named)}, read at ${readAt(parse)}, which ${row.reader} ` +
          `parses alone, so every command reads it alike (${row.decision}): read it through ${row.through}`,
      });
    }
  }
  for (const row of readers) {
    if (parsing.has(row) || (!whole && !files.has(row.reader))) continue;
    out.push({
      file: row.reader, line: 1, column: 1, text: row.name, kind: "unread", formats: [],
      reason: files.has(row.reader)
        ? `READERS names this script the reader of a file whose name ends in ${JSON.stringify(row.name)}, and it parses none: ` +
          "correct the row, or remove it"
        : `READERS names ${row.reader} the reader of a file whose name ends in ${JSON.stringify(row.name)}, and it is not a ` +
          "tracked script: correct the row, or remove it",
    });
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
  for (const file of trackedScripts(root)) {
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
  const files = program(root);
  return refusals(files, readFlow(files), { whole: true });
}

if (startedAsScript(import.meta)) {
  const files = program();
  const found = refusals(files, readFlow(files), { whole: true });
  if (found.length > 0) {
    console.error(`lint-structured-parse: ${found.length} problem(s):`);
    for (const p of found) console.error(`  ${p.file}:${p.line}:${p.column}: ${p.text}\n    ${p.reason}`);
    process.exit(1);
  }
  console.log(
    `lint-structured-parse: every file that ${files.size} tracked scripts read and match is named, and parsed where it has a parser, ` +
      `or matched where a marker says why, and ${READERS.map((row) => row.name).join(", ")} is parsed by its reader alone ✓`,
  );
}
