#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:media-type — a message's Content-Type is read by the MIME grammar, in
// one place (cloister-ca2582).
//
// A Content-Type names a MIME type, which WHATWG MIME Sniffing reads by its
// grammar ("parse a MIME type"): a type and a subtype, each a token compared
// without regard to case, then parameters. The gateway matched the header's
// text three ways instead: the proxy took a value that held
// `text/event-stream` anywhere as an event stream, the receipt emitter one
// that began with it, and the token endpoint one that began with
// `application/x-www-form-urlencoded`, so a longer type that starts the same,
// or the two types two headers combine into, read as a type they are not.
// `contentType` (src/wire/media-type.ts) reads the header by the grammar, and
// is its one reader.
//
// The rail reads each script of the gateway's code through its program
// (lint/lib/gateway-program.mjs), with TypeScript's checker. `Headers` is the
// type `contentType` takes, as @cloudflare/workers-types declares it, and each
// of its members is classified (HEADERS_MEMBERS): it reads the header a name
// names, says whether one is present, writes one, or reads every header. A
// member the class declares and the table does not classify is refused, and
// so is an entry the class no longer declares, so a workers-types that adds a
// way to read a header fails here until it is read.
//
// Outside the reader's file, the rail refuses a call of a member that reads
// the header a name names, from a value that may be a `Headers`, whose name's
// type is the text `content-type` in any case (the Fetch Standard compares a
// header's name so); such a member read other than called, by a property, an
// element or a destructuring, whose name is then given where the rail cannot
// see it; and an element read by a key that may name such a member. A name of
// no literal type (`string`) is not followed: the receipt's committed headers
// are read so, each value as written, which reads no MIME type. Nor is a read
// of every header, which takes no name, nor a value the checker types as
// `any`. A script beneath the gateway's directories that the program does not
// hold is refused, since the rail cannot read it.
//
// Exit 0 clean, 1 on problems.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { gatewayCode } from "./lib/gateway-program.mjs";
import { isScript } from "./lib/scripts.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The one reader of a Content-Type: its file, and the function whose first parameter is the platform's `Headers`. */
export const READER = Object.freeze({ file: "src/wire/media-type.ts", function: "contentType" });

/** The header's name, lowercased, as the Fetch Standard compares a header's name. */
export const HEADER = "content-type";

/**
 * What each member of `Headers` does with a header's name: reads the header
 * it names ("named"), says whether one is present ("presence"), writes one
 * ("writes"), or reads every header, taking no name ("every"). A member a
 * symbol keys is named as TypeScript writes it.
 */
export const HEADERS_MEMBERS = Object.freeze({
  get: "named",
  getAll: "named",
  has: "presence",
  set: "writes",
  append: "writes",
  delete: "writes",
  forEach: "every",
  entries: "every",
  keys: "every",
  values: "every",
  "[Symbol.iterator]": "every",
});

export const FIX = `read it with \`${READER.function}\` (${READER.file}), which reads the MIME type it names`;

/**
 * The platform's `Headers` class in the program: the type of the reader's
 * first parameter; or why the rail cannot find it.
 */
function headersClass(checker, files) {
  const reader = files.find(({ rel }) => rel === READER.file);
  const declaration = reader?.sourceFile.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === READER.function);
  const parameter = declaration?.parameters[0];
  const symbol = parameter === undefined ? undefined : checker.getTypeAtLocation(parameter).getSymbol();
  const classDeclaration = symbol?.declarations?.find((node) => ts.isClassDeclaration(node));
  if (classDeclaration === undefined || symbol.getName() !== "Headers") {
    return {
      problem: `${READER.file}: the rail reads the platform's \`Headers\` class as the type of \`${READER.function}\`'s first parameter, and found ` +
        (parameter === undefined ? "no such parameter" : `\`${checker.typeToString(checker.getTypeAtLocation(parameter))}\``),
    };
  }
  return { symbol, classDeclaration };
}

/**
 * What the rail finds in the gateway's code at `root`: each read it refuses,
 * what keeps it from reading (no `Headers` to anchor on, a member the table
 * does not classify), and each script the program does not hold.
 *
 * @param {string} [root]
 * @returns {{ reads: { rel: string, line: number, column: number, why: string }[], problems: string[], unread: string[] }}
 */
export function collectContentTypeReads(root = ROOT) {
  const { checker, files, unread } = gatewayCode(root);
  const anchor = headersClass(checker, files);
  if ("problem" in anchor) return { reads: [], problems: [anchor.problem], unread };
  const { symbol: headers } = anchor;

  const problems = [];
  const members = checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(headers)).map((member) => checker.symbolToString(member));
  for (const name of members) {
    if (!Object.hasOwn(HEADERS_MEMBERS, name)) {
      problems.push(
        `\`Headers\` declares \`${name}\`, which HEADERS_MEMBERS does not classify: ` +
          "say whether it reads the header a name names, says whether one is present, writes one, or reads every header",
      );
    }
  }
  for (const name of Object.keys(HEADERS_MEMBERS)) {
    if (!members.includes(name)) problems.push(`HEADERS_MEMBERS classifies \`${name}\`, which \`Headers\` no longer declares`);
  }
  const named = new Set(members.filter((name) => HEADERS_MEMBERS[name] === "named"));

  /** Whether a value of `type` may be a `Headers`: one, or a union that holds one. */
  const mayBeHeaders = (type) => (type.isUnion() ? type.types : [type]).some((member) => member.getSymbol() === headers);
  /** The texts a value of `type` may be; `null` when it may be any. */
  const texts = (type) => {
    const parts = type.isUnion() ? type.types : [type];
    return parts.every((part) => part.isStringLiteral()) ? parts.map((part) => part.value) : null;
  };
  /** The member names a key of `type` reads: its texts, none for a symbol, or `null` for any. */
  const keyNames = (type) => {
    const parts = type.isUnion() ? type.types : [type];
    if (parts.every((part) => (part.getFlags() & ts.TypeFlags.ESSymbolLike) !== 0)) return [];
    return texts(type);
  };
  /** The member names a property name in a pattern reads. */
  const namesOf = (name) => (ts.isComputedPropertyName(name) ? keyNames(checker.getTypeAtLocation(name.expression)) : [name.text]);

  const reads = [];
  for (const { rel, sourceFile } of files) {
    if (rel === READER.file || !isScript(rel)) continue;
    const refuse = (node, why) => {
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      reads.push({ rel, line: line + 1, column: character + 1, why });
    };
    /** A read of the members `names` (`null`: any) from a value of `type`, at `node`. */
    const read = (node, type, names) => {
      if (!mayBeHeaders(type)) return;
      if (names === null) {
        refuse(node, "reads a member of `Headers` by a key that may name any, so it may read a header by a name the rail cannot see");
        return;
      }
      const reader = names.find((name) => named.has(name));
      if (reader === undefined) return;
      const call = node.parent;
      if (!(ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) || !ts.isCallExpression(call) || call.expression !== node) {
        refuse(node, `reads \`Headers.${reader}\` other than to call it, so the name it is given is where the rail cannot see it`);
        return;
      }
      const [name] = call.arguments;
      const given = name === undefined ? null : texts(checker.getTypeAtLocation(name));
      if (given?.some((text) => text.toLowerCase() === HEADER)) refuse(node, `reads the Content-Type with \`Headers.${reader}\`: ${FIX}`);
    };
    const visit = (node) => {
      if (ts.isPropertyAccessExpression(node)) {
        read(node, checker.getTypeAtLocation(node.expression), [node.name.text]);
      } else if (ts.isElementAccessExpression(node)) {
        read(node, checker.getTypeAtLocation(node.expression), keyNames(checker.getTypeAtLocation(node.argumentExpression)));
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken) {
        read(node, checker.getTypeAtLocation(node.parent), namesOf(node.propertyName ?? node.name));
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { reads, problems, unread };
}

/**
 * The rail's refusals in the checkout at `root`, each a line to print.
 *
 * @param {string} [root]
 * @returns {string[]}
 */
export function problems(root = ROOT) {
  const { reads, problems: found, unread } = collectContentTypeReads(root);
  return [
    ...found,
    ...reads.map((r) => `${r.rel}:${r.line}:${r.column}: ${r.why}`),
    ...unread.map((rel) => `${rel}: the gateway's code, and outside the gateway's program (tsconfig.json), so this rail cannot read it`),
  ];
}

if (startedAsScript(import.meta)) {
  const found = problems();
  if (found.length > 0) {
    console.error(`lint-media-type: ${found.length} problem(s):`);
    for (const line of found) console.error(`  ✘ ${line}`);
    process.exit(1);
  }
  console.log(`lint-media-type: the gateway reads a Content-Type only with ${READER.function} (${READER.file}) ✓`);
}
