// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A compose file, written as compose reads it.
//
// Compose interpolates every value in a file it loads, though not a key:
// `$NAME` and `${NAME}` are taken from the environment `compose` runs in, and
// `$$` is one `$` (compose-spec, "Interpolation"). A value cloister writes is
// what the process is given, whatever environment runs compose, so every `$`
// in one is written doubled. The one value compose is meant to fill in is an
// `Interpolation`, written as it is: the operator's workspace (workspace.mjs,
// ADR-0078).
//
// The file is a YAML document the `yaml` package serializes, not text put
// together line by line, so no value can end a quoted scalar, start a line of
// its own, or leave a comment. A string is written plain only where every
// reader reads it as itself (yaml-text.mjs).
//
// Before the text is returned it is read back, by a YAML 1.1 and a YAML 1.2
// reader and by compose's interpolation, and a text that does not mean the
// document it was built from is refused. So no value reaches compose other
// than as written.

import { Pair, Scalar, YAMLMap, YAMLSeq } from "yaml";

import { assertReadAsWritten, commentText, documentText, readYaml, stringScalar } from "../yaml-text.mjs";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A value compose takes from the environment it runs in, on purpose:
 * `${variable:-fallback}`, the variable's value when it is set and not empty,
 * else the fallback.
 */
export class Interpolation {
  constructor(variable, fallback) {
    if (!NAME.test(variable)) throw new Error(`compose-file: ${JSON.stringify(variable)} is not a variable name`);
    if (typeof fallback !== "string" || /[$}]/.test(fallback)) {
      throw new Error(`compose-file: the fallback of \${${variable}} is literal text, with no "$" or "}": ${JSON.stringify(fallback)}`);
    }
    this.variable = variable;
    this.fallback = fallback;
    Object.freeze(this);
  }

  /** The text written in the file. */
  get text() {
    return `\${${this.variable}:-${this.fallback}}`;
  }

  /** What compose reads it as, run in `env`. */
  resolve(env) {
    const value = env[this.variable];
    return typeof value === "string" && value !== "" ? value : this.fallback;
  }
}

/** A string written double-quoted however it reads. */
class Quoted {
  constructor(value) {
    this.value = String(value);
    Object.freeze(this);
  }
}

/** `value`, written double-quoted. */
export function quoted(value) {
  return new Quoted(value);
}

/**
 * A YAML mapping, built key by key in the order it is written, with the
 * comments a reader of the file needs.
 */
export class ComposeMap {
  #entries = [];
  #notes = [];

  /** Write `key: value`. `spaceBefore` puts an empty line before it. */
  set(key, value, { spaceBefore = false } = {}) {
    if (typeof key !== "string" || key === "") throw new Error(`compose-file: a key is a string that is not empty, not ${JSON.stringify(key)}`);
    if (this.#entries.some((e) => e.key === key)) throw new Error(`compose-file: key ${JSON.stringify(key)} is written twice`);
    this.#entries.push({ key, value, notes: this.#notes, spaceBefore });
    this.#notes = [];
    return this;
  }

  /** A comment, before the next key written, or at the end of the mapping when none is. */
  note(text) {
    this.#notes.push(String(text));
    return this;
  }

  get size() {
    return this.#entries.length;
  }

  /** @internal */
  get entries() {
    return this.#entries;
  }

  /** @internal */
  get trailingNotes() {
    return this.#notes;
  }
}

/** A value as compose reads it, with every `$` written doubled. */
function escaped(text) {
  return text.replaceAll("$", () => "$$");
}

function toNode(value) {
  if (value instanceof Interpolation) return stringScalar(value.text, { quoted: true });
  if (value instanceof Quoted) return stringScalar(escaped(value.value), { quoted: true });
  if (typeof value === "string") return stringScalar(escaped(value));
  if (typeof value === "boolean" || typeof value === "bigint") return new Scalar(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error(`compose-file: ${value} is not an integer this file writes exactly`);
    return new Scalar(value);
  }
  if (Array.isArray(value)) {
    const seq = new YAMLSeq();
    for (const item of value) seq.items.push(toNode(item));
    return seq;
  }
  if (value instanceof ComposeMap) {
    const map = new YAMLMap();
    for (const { key, value: v, notes, spaceBefore } of value.entries) {
      const k = stringScalar(key, { key: true });
      if (notes.length > 0) k.commentBefore = commentText(notes);
      if (spaceBefore) k.spaceBefore = true;
      map.items.push(new Pair(k, toNode(v)));
    }
    if (value.trailingNotes.length > 0) map.comment = commentText(value.trailingNotes);
    return map;
  }
  throw new Error(`compose-file: no value of this file is ${value === null ? "null" : typeof value}`);
}

/** The document a built value means, run in `env`: plain data, with every integer a BigInt. */
function meaning(value, env) {
  if (value instanceof Interpolation) return value.resolve(env);
  if (value instanceof Quoted) return value.value;
  if (typeof value === "number") return BigInt(value);
  if (Array.isArray(value)) return value.map((item) => meaning(item, env));
  if (value instanceof ComposeMap) return Object.fromEntries(value.entries.map(({ key, value: v }) => [key, meaning(v, env)]));
  return value;
}

/**
 * A string as compose reads it, run in `env`: `$$` is one `$`, and
 * `${NAME:-fallback}` is NAME's value when it is set and not empty, else the
 * fallback. Any other `$` is refused: it is a variable this file never writes.
 */
export function composeString(text, env = {}) {
  let out = "";
  let at = 0;
  for (let i = text.indexOf("$"); i !== -1; i = text.indexOf("$", at)) {
    out += text.slice(at, i);
    if (text[i + 1] === "$") {
      out += "$";
      at = i + 2;
      continue;
    }
    const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*):-([^$}]*)\}/.exec(text.slice(i));
    if (m === null) throw new Error(`compose would take ${JSON.stringify(text.slice(i, i + 24))} from its environment, in ${JSON.stringify(text)}`);
    const value = env[m[1]];
    out += typeof value === "string" && value !== "" ? value : m[2];
    at = i + m[0].length;
  }
  return out + text.slice(at);
}

function composeValues(value, env) {
  if (typeof value === "string") return composeString(value, env);
  if (Array.isArray(value)) return value.map((item) => composeValues(item, env));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, composeValues(v, env)]));
  }
  return value;
}

/**
 * A compose file's text as compose reads it, run in `env`: YAML at `version`,
 * with every value interpolated (`composeString`). Throws on text that is not
 * one YAML document of unique keys.
 */
export function readCompose(text, { env = {}, version = "1.2" } = {}) {
  return composeValues(readYaml(text, { version }), env);
}

/**
 * The text of a compose file: `header`, one comment line per entry, then
 * `root`. Refuses, naming the first difference, a text that a YAML 1.1 or a
 * YAML 1.2 reader, interpolating as compose does, reads as anything other
 * than `root`.
 *
 * @param {string[]} header
 * @param {ComposeMap} root
 */
export function composeText(header, root) {
  return assertReadAsWritten(documentText(header, toNode(root)), meaning(root, {}), {
    read: (text, version) => readCompose(text, { version }),
    what: "compose-file",
  });
}
