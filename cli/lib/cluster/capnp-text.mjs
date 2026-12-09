// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/capnp-text.mjs — reading a workerd config's text where no
// capnp compiler runs (ADR-0017, ADR-0090).
//
// The gateway image is built, and `cloister cluster generate` runs, with no
// capnp compiler, so config.capnp, the template of the gateway's Worker, is
// read here as text: which characters are code, comment or string, where a
// bracket closes, and which fields a struct literal sets. Nothing here
// evaluates a value, beyond reading a string literal a field holds. The
// build (gen/emit-workerd-code.mjs) and the render (gateway-config.mjs) both
// read the template through this module, and their tests hold what they
// write to `capnp eval` of it.
//
// The places it reads are found by marker comments the template writes on a
// line of their own (`# @cloister:built-modules`, ADR-0017), never by a
// field's place in the text: a config holds a `modules` list for each Worker.

export const CODE = 0;
export const COMMENT = 1;
export const STRING = 2;

/**
 * What each character of `src` is: code, part of a `#` comment, or part of
 * a string literal. Cap'n Proto has no other comment and no other quote: a
 * single-quoted string is a parse error, and so is a string that spans lines
 * (both observed on capnp 1.0.1).
 *
 * @param {string} src
 * @returns {Uint8Array}
 */
export function lex(src) {
  const kind = new Uint8Array(src.length);
  let i = 0;
  while (i < src.length) {
    if (src[i] === "#") {
      const start = i;
      while (i < src.length && src[i] !== "\n") i += 1;
      kind.fill(COMMENT, start, i);
      continue;
    }
    if (src[i] === '"') {
      const start = i;
      i += 1;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\") i += 1; // the escaped character
        i += 1;
      }
      i = Math.min(i + 1, src.length); // past the closing quote
      kind.fill(STRING, start, i);
      continue;
    }
    i += 1;
  }
  return kind;
}

/** The line `offset` is on, counted from 1. */
export function lineOf(src, offset) {
  return src.slice(0, offset).split("\n").length;
}

const CLOSES = Object.freeze({ "(": ")", "[": "]" });

/**
 * The offset one past the bracket that closes the `(` or `[` at `open`,
 * counting only brackets in code. Throws, by line, for a bracket closed by
 * the other kind and for one never closed.
 *
 * @param {string} src
 * @param {Uint8Array} kind what `lex(src)` returns
 * @param {number} open
 * @returns {number}
 */
export function closingBracket(src, kind, open) {
  if (kind[open] !== CODE || !(src[open] in CLOSES)) {
    throw new Error(`line ${lineOf(src, open)}: no "(" or "[" opens here`);
  }
  const expected = [CLOSES[src[open]]];
  let i = open + 1;
  while (i < src.length && expected.length > 0) {
    if (kind[i] === CODE) {
      const ch = src[i];
      if (ch in CLOSES) expected.push(CLOSES[ch]);
      else if (ch === ")" || ch === "]") {
        const want = expected.pop();
        if (ch !== want) throw new Error(`line ${lineOf(src, i)}: "${ch}" closes a bracket that "${want}" closes`);
      }
    }
    i += 1;
  }
  if (expected.length > 0) throw new Error(`line ${lineOf(src, open)}: this "${src[open]}" is never closed`);
  return i;
}

/**
 * The offset of the innermost `(` that is open at `offset`, or -1 when none
 * is: the struct literal that holds that place in the text.
 *
 * @param {string} src
 * @param {Uint8Array} kind
 * @param {number} offset
 * @returns {number}
 */
export function enclosingStruct(src, kind, offset) {
  const open = [];
  for (let i = 0; i < offset; i += 1) {
    if (kind[i] !== CODE) continue;
    if (src[i] in CLOSES) open.push(i);
    else if (src[i] === ")" || src[i] === "]") open.pop();
  }
  for (let j = open.length - 1; j >= 0; j -= 1) if (src[open[j]] === "(") return open[j];
  return -1;
}

/**
 * The fields the struct literal `( ... )` at `open` sets, in order: each
 * field's name, the offset of its name, and the offsets of its value, from
 * its first character to one past its last (comments and spaces around it
 * left out). Only the struct's own fields are read, not those of a value.
 *
 * Throws, by line, for text that is not `name = value` separated by commas.
 *
 * @param {string} src
 * @param {Uint8Array} kind
 * @param {number} open the offset of the struct's `(`
 * @returns {Array<{name: string, at: number, valueStart: number, valueEnd: number}>}
 */
export function structFields(src, kind, open) {
  if (src[open] !== "(") throw new Error(`line ${lineOf(src, open)}: no struct literal opens here`);
  const end = closingBracket(src, kind, open) - 1; // the struct's ")"
  const fields = [];
  let i = open + 1;
  const skip = () => {
    while (i < end && (kind[i] === COMMENT || (kind[i] === CODE && /\s/.test(src[i])))) i += 1;
  };
  for (;;) {
    skip();
    if (i >= end) return fields;
    const at = i;
    while (i < end && kind[i] === CODE && /[A-Za-z0-9_]/.test(src[i])) i += 1;
    const name = src.slice(at, i);
    if (!/^[A-Za-z_]/.test(name)) {
      throw new Error(`line ${lineOf(src, at)}: the struct at line ${lineOf(src, open)} holds text that is not a field's name`);
    }
    skip();
    if (kind[i] !== CODE || src[i] !== "=") throw new Error(`line ${lineOf(src, i)}: field "${name}" is not followed by "="`);
    i += 1;
    skip();
    const valueStart = i;
    let depth = 0;
    let valueEnd = valueStart;
    while (i < end) {
      if (kind[i] === CODE) {
        const ch = src[i];
        if (depth === 0 && ch === ",") break;
        if (ch in CLOSES) depth += 1;
        else if (ch === ")" || ch === "]") depth -= 1;
        if (!/\s/.test(ch)) valueEnd = i + 1;
      } else if (kind[i] === STRING) {
        valueEnd = i + 1;
      }
      i += 1;
    }
    if (valueEnd === valueStart) throw new Error(`line ${lineOf(src, valueStart)}: field "${name}" has no value`);
    fields.push({ name, at, valueStart, valueEnd });
    i += 1; // past the comma, or past the end
  }
}

/**
 * The struct literals the list `[ ... ]` at `open` holds, in order, as the
 * offset of each one's `(`. Comments, spaces and the commas between them are
 * skipped.
 *
 * Throws, by line, for an element that is not a struct literal: a constant
 * named there, say, whose fields the text does not hold.
 *
 * @param {string} src
 * @param {Uint8Array} kind
 * @param {number} open the offset of the list's `[`
 * @returns {number[]}
 */
export function listStructs(src, kind, open) {
  if (kind[open] !== CODE || src[open] !== "[") throw new Error(`line ${lineOf(src, open)}: no list opens here`);
  const end = closingBracket(src, kind, open) - 1; // the list's "]"
  const out = [];
  for (let i = open + 1; i < end; ) {
    if (kind[i] === COMMENT || (kind[i] === CODE && (/\s/.test(src[i]) || src[i] === ","))) {
      i += 1;
      continue;
    }
    if (kind[i] !== CODE || src[i] !== "(") {
      throw new Error(`line ${lineOf(src, i)}: the list at line ${lineOf(src, open)} holds something other than a struct literal`);
    }
    out.push(i);
    i = closingBracket(src, kind, i);
  }
  return out;
}

/**
 * The text a field holds when its value is one string literal with no escape
 * in it, or null for any other value. A binding's name and a variable's are
 * identifiers, so one written another way is not read here.
 *
 * @param {string} src
 * @param {Uint8Array} kind
 * @param {{valueStart: number, valueEnd: number}} field what `structFields` returns
 * @returns {string | null}
 */
export function plainString(src, kind, field) {
  const value = src.slice(field.valueStart, field.valueEnd);
  if (kind[field.valueStart] !== STRING || !/^"[^"\\\n]*"$/.test(value)) return null;
  return value.slice(1, -1);
}

/**
 * The lines that are `marker`, or `marker` and words after it, and nothing
 * else, whose `#` opens a comment: as the offset of the `#` and the words.
 *
 * @param {string} src
 * @param {Uint8Array} kind
 * @param {string} marker a comment, `#` included
 * @returns {Array<{at: number, rest: string}>}
 */
export function markerLines(src, kind, marker) {
  const out = [];
  let offset = 0;
  for (const line of src.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === marker || trimmed.startsWith(`${marker} `)) {
      const at = offset + line.indexOf("#");
      if (kind[at] === COMMENT) out.push({ at, rest: trimmed.slice(marker.length).trim() });
    }
    offset += line.length + 1;
  }
  return out;
}

/** The offset of the first character of the line `offset` is on. */
export function lineStart(src, offset) {
  return src.lastIndexOf("\n", offset - 1) + 1;
}
