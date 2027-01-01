// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Terraform's language, as `cluster lower` writes it for a bundle placed on
// Cloud Run (ADR-0070 §2, amendment of 2027-01-01).
//
// A file is written once and is then its operator's, so it is laid out as
// `terraform fmt` lays one out: an editor that formats on save changes nothing
// in it. CI runs `tofu fmt -check` over what this writes.
//
// Each text reaches the program as cluster.toml declares it. In this language
// `${` and `%{` begin an expression within a text, so each is written doubled,
// and a control character or a line separator is written as its escape.

import { commentText } from "../yaml-text.mjs";

/** An expression, written as it stands: a reference, or a call over one. */
class Expression {
  constructor(code) { this.code = code; }
}
export const expression = (code) => new Expression(code);

/** A text with expressions in it: strings and `Expression`s, in order, with no string empty or beside another. */
class Template {
  constructor(pieces) { this.pieces = pieces; }
}
export function template(pieces) {
  const joined = [];
  for (const piece of pieces) {
    if (typeof piece !== "string" || typeof joined.at(-1) !== "string") joined.push(piece);
    else joined.push(joined.pop() + piece);
  }
  return new Template(joined.filter((piece) => piece !== ""));
}

/** Why `text` cannot be written, or null: Terraform rewrites a text whose characters are not composed (Unicode's NFC). */
export const textProblem = (text) => text.normalize("NFC") === text
  ? null
  : "is not in Unicode's composed form (NFC), and Terraform would change it to that";

const SHORT = Object.freeze({ '"': '\\"', "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t" });
const ESCAPED = /["\\\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g;

/** A text's characters as they stand between the quotes of a string. */
const characters = (text) => text
  .replace(ESCAPED, (c) => SHORT[c] ?? `\\u${c.codePointAt(0).toString(16).padStart(4, "0")}`)
  .replace(/[$%](?=\{)/g, (c) => c + c);

/** A text that stands right before an expression: a `$` at its end is an expression too, or it would make an escape of the `${` that follows. */
function charactersBefore(text) {
  const [dollars] = /\$*$/.exec(text);
  return characters(text.slice(0, text.length - dollars.length)) + (dollars === "" ? "" : `\${"${dollars}"}`);
}

/** A value's text, one entry a line. */
function valueLines(value, indent) {
  if (typeof value === "string") return [`"${characters(value)}"`];
  if (typeof value === "number" || typeof value === "boolean") return [String(value)];
  if (value instanceof Expression) return [value.code];
  if (value instanceof Template) {
    const { pieces } = value;
    // A text that is one expression alone is that expression.
    if (pieces.length < 2) return valueLines(pieces[0] ?? "", indent);
    const last = pieces.length - 1;
    return [`"${pieces.map((piece, i) => (piece instanceof Expression ? `\${${piece.code}}` : i < last ? charactersBefore(piece) : characters(piece))).join("")}"`];
  }
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    const items = value.map((item) => valueLines(item, inner).join("\n"));
    const line = `[${items.join(", ")}]`;
    return line.length <= 80 ? [line] : ["[", ...items.map((item) => `${inner}${item},`), `${indent}]`];
  }
  return ["{", ...bodyLines(Object.entries(value), inner), `${indent}}`];
}

/**
 * The lines of a body: its arguments, each `[name, value]`, and its blocks. The
 * `=` of arguments that stand one under another, each on one line, are aligned,
 * and a blank line stands between a block and what is beside it.
 */
function bodyLines(body, indent) {
  const lines = [];
  let aligned = [];
  const align = () => {
    const width = Math.max(...aligned.map(([name]) => name.length));
    lines.push(...aligned.map(([name, text]) => `${indent}${name.padEnd(width)} = ${text}`));
    aligned = [];
  };
  let afterBlock = false;
  for (const entry of body) {
    const argument = Array.isArray(entry);
    const [first, ...rest] = argument ? valueLines(entry[1], indent) : [];
    if (!argument || rest.length > 0) align();
    if (afterBlock || (!argument && lines.length > 0)) lines.push("");
    afterBlock = !argument;
    if (!argument) lines.push(...blockLines(entry, indent));
    else if (rest.length > 0) lines.push(`${indent}${entry[0]} = ${first}`, ...rest);
    else aligned.push([entry[0], first]);
  }
  align();
  return lines;
}

const comment = (lines, indent) => commentText(lines).split("\n").map((line) => `${indent}#${line}`.trimEnd());

function blockLines({ type, labels = [], note = [], body }, indent) {
  const begins = `${indent}${[type, ...labels.map((label) => `"${label}"`)].join(" ")} {`;
  return [
    ...(note.length > 0 ? comment(note, indent) : []),
    ...(body.length > 0 ? [begins, ...bodyLines(body, `${indent}  `), `${indent}}`] : [`${begins}}`]),
  ];
}

/**
 * A file: its header, a comment line each, and its blocks. A block is `{type,
 * labels, note, body}`: `note` is a comment above it, and `body` holds
 * arguments, `[name, value]`, and blocks, in order.
 *
 * @param {string[]} header
 * @param {object[]} blocks
 * @returns {string}
 */
export const terraformText = (header, blocks) =>
  `${[comment(header, "").join("\n"), ...blocks.map((block) => blockLines(block, "").join("\n"))].join("\n\n")}\n`;
