// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A compose file, written as compose reads it.
//
// Compose interpolates every value in a file it loads, though not a key:
// `$NAME` and `${NAME}` are taken from the environment `compose` runs in, and
// `$$` is one `$` (compose-spec, "Interpolation"). A value cloister writes is
// what the process is given, whatever environment runs compose, so every `$`
// in one is written doubled. Compose fills in two kinds of value on purpose,
// each written as it is: an `Interpolation`, the operator's workspace and who
// a bundle given it runs as (workspace.mjs, ADR-0078 §3), and a `Required`, a
// secret the gateway's host reads, which compose refuses to start without
// (emit-compose.mjs, ADR-0074 §4).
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

/** Whether `text` can name a variable of compose's environment. */
export const isVariableName = (text) => typeof text === "string" && NAME.test(text);

// The forms of `${…}` this file writes: `${NAME:-fallback}` and
// `${NAME:?message}`.
const VARIABLE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^$}]*)|:\?([^${}]*))\}/;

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

/** Compose's refusal to start without a variable the file requires. */
export class MissingVariable extends Error {
  constructor(variable, message) {
    super(`required variable ${variable} is missing a value: ${message}`);
    this.name = "MissingVariable";
    this.variable = variable;
  }
}

/**
 * A value compose must take from the environment it runs in:
 * `${variable:?message}`, the variable's value. Compose refuses to start when
 * the variable is unset or empty, and prints the message. So a secret reaches
 * a container with only its variable's name in the file (ADR-0074 §4,
 * amendment of 2026-12-09). The message is one line of printable ASCII with no
 * "$", "{" or "}", any of which would end it or be read as a variable.
 */
export class Required {
  constructor(variable, message) {
    if (!NAME.test(variable)) throw new Error(`compose-file: ${JSON.stringify(variable)} is not a variable name`);
    if (typeof message !== "string" || !/^[\x20-\x7e]+$/.test(message) || /[${}]/.test(message)) {
      throw new Error(`compose-file: the message of \${${variable}:?…} is a line of printable ASCII, with no "$", "{" or "}": ${JSON.stringify(message)}`);
    }
    this.variable = variable;
    this.message = message;
    Object.freeze(this);
  }

  /** The text written in the file. */
  get text() {
    return `\${${this.variable}:?${this.message}}`;
  }

  /** What compose reads it as, run in `env`: the variable's value, or a refusal to start. */
  resolve(env) {
    const value = env[this.variable];
    if (typeof value === "string" && value !== "") return value;
    throw new MissingVariable(this.variable, this.message);
  }
}

const fills = (part) => part instanceof Interpolation || part instanceof Required;

/** Text made of literal parts and values compose fills in, written double-quoted. */
class Joined {
  constructor(parts) {
    for (const part of parts) {
      if (typeof part !== "string" && !fills(part)) throw new Error(`compose-file: a part of joined text is a string, an Interpolation or a Required, not ${typeof part}`);
    }
    this.parts = Object.freeze([...parts]);
    Object.freeze(this);
  }
}

/**
 * `parts` as one string, written double-quoted: each string as written, with
 * its `$` doubled, and each `Interpolation` or `Required` as compose fills it
 * in. `joined("TOKEN=", new Required("TOKEN", "…"))` is an environment entry
 * whose value compose takes from its own environment.
 */
export function joined(...parts) {
  return new Joined(parts);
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
  if (fills(value)) return stringScalar(value.text, { quoted: true });
  if (value instanceof Joined) return stringScalar(value.parts.map((p) => (typeof p === "string" ? escaped(p) : p.text)).join(""), { quoted: true });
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
  if (fills(value)) return value.resolve(env);
  if (value instanceof Joined) return value.parts.map((p) => (typeof p === "string" ? p : p.resolve(env))).join("");
  if (value instanceof Quoted) return value.value;
  if (typeof value === "number") return BigInt(value);
  if (Array.isArray(value)) return value.map((item) => meaning(item, env));
  if (value instanceof ComposeMap) return Object.fromEntries(value.entries.map(({ key, value: v }) => [key, meaning(v, env)]));
  return value;
}

/**
 * A string as compose reads it, run in `env`: `$$` is one `$`;
 * `${NAME:-fallback}` is NAME's value when it is set and not empty, else the
 * fallback; and `${NAME:?message}` is NAME's value when it is set and not
 * empty, else compose refuses to start (`MissingVariable`). Any other `$` is
 * refused: it is a variable this file never writes.
 */
export function composeString(text, env = {}) {
  return pieces(text)
    .map((piece) => {
      if (typeof piece === "string") return piece;
      const value = env[piece.variable];
      if (typeof value === "string" && value !== "") return value;
      if (piece.fallback !== undefined) return piece.fallback;
      throw new MissingVariable(piece.variable, piece.message);
    })
    .join("");
}

/**
 * A string compose reads with no variable in it, as compose reads it: `$$` is
 * one `$`. Refuses one that takes a variable from compose's environment, for a
 * field this file writes none in.
 */
export function literalText(text) {
  return pieces(text)
    .map((piece) => {
      if (typeof piece === "string") return piece;
      throw new Error(`compose-file: ${JSON.stringify(text)} takes \${${piece.variable}} from compose's environment, in a field this file writes no variable in`);
    })
    .join("");
}

/**
 * `text` as compose reads it, in pieces: literal text, with `$$` as one `$`,
 * and each `${…}` as `{variable, fallback}` or `{variable, message}`. Any
 * other `$` is refused.
 */
function pieces(text) {
  const out = [];
  let at = 0;
  for (let i = text.indexOf("$"); i !== -1; i = text.indexOf("$", at)) {
    if (i > at) out.push(text.slice(at, i));
    if (text[i + 1] === "$") {
      out.push("$");
      at = i + 2;
      continue;
    }
    const m = VARIABLE.exec(text.slice(i));
    if (m === null) throw new Error(`compose would take ${JSON.stringify(text.slice(i, i + 24))} from its environment, in ${JSON.stringify(text)}`);
    out.push(m[2] !== undefined ? { variable: m[1], fallback: m[2] } : { variable: m[1], message: m[3] });
    at = i + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/**
 * The variables a compose file's text requires (`${NAME:?message}`), each
 * named once, in the order the file first names it. Compose reads the whole
 * file before any command, `down` among them, and refuses while one is unset
 * or empty.
 *
 * This file writes one only in an entry of a service's `environment`, where
 * its value is a variable of the process the service starts, and one written
 * anywhere else is refused: a command that starts nothing may then give the
 * variable a value it does not read, since what compose builds from the file
 * does not depend on it.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function requiredVariables(text) {
  const found = new Set();
  const walk = (value, path) => {
    if (typeof value === "string") {
      for (const piece of pieces(value)) {
        if (typeof piece === "string" || piece.fallback !== undefined) continue;
        const where = path.join(".");
        if (!(path.length === 4 && path[0] === "services" && path[2] === "environment")) {
          throw new Error(`compose-file: \${${piece.variable}:?…} is written at ${where}, and this file requires a variable only in a service's environment`);
        }
        found.add(piece.variable);
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, [...path, String(i)]));
    } else if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) walk(item, [...path, key]);
    }
  };
  walk(readYaml(text), []);
  return [...found];
}

/**
 * The environment to run compose in for a command that starts nothing
 * (`down`, `stop`, `kill`): `env`, with each variable the file requires set to
 * `placeholder`, a text that says it is not read. Compose refuses the whole
 * file while one is unset or empty, and what it builds from the file does not
 * depend on one (`requiredVariables`), so such a command is given no secret.
 *
 * @param {string} text  the compose file
 * @param {Record<string, string | undefined>} env
 * @param {string} placeholder
 * @returns {{env: Record<string, string | undefined>, required: string[]}}
 */
export function withoutSecrets(text, env, placeholder) {
  const required = requiredVariables(text);
  return { env: { ...env, ...Object.fromEntries(required.map((name) => [name, placeholder])) }, required };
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

/** The variables `value` has compose fill in, by kind. */
function variablesOf(value, found = { required: new Set(), optional: new Set() }) {
  if (value instanceof Required) found.required.add(value.variable);
  else if (value instanceof Interpolation) found.optional.add(value.variable);
  else if (value instanceof Joined) value.parts.forEach((part) => variablesOf(part, found));
  else if (Array.isArray(value)) value.forEach((item) => variablesOf(item, found));
  else if (value instanceof ComposeMap) value.entries.forEach(({ value: v }) => variablesOf(v, found));
  return found;
}

/**
 * The text of a compose file: `header`, one comment line per entry, then
 * `root`. Refuses, naming the first difference, a text that a YAML 1.1 or a
 * YAML 1.2 reader, interpolating as compose does, reads as anything other
 * than `root`. It is read in two environments: one that sets only what the
 * file requires, so each fallback is read, and one that sets every variable
 * it names. Each variable is given a value of its own, so a value written
 * under another variable's name is read as a difference.
 *
 * @param {string[]} header
 * @param {ComposeMap} root
 */
export function composeText(header, root) {
  const text = documentText(header, toNode(root));
  const { required, optional } = variablesOf(root);
  const set = (names) => Object.fromEntries([...names].map((name) => [name, `<${name}>`]));
  for (const env of [set(required), set([...required, ...optional])]) {
    assertReadAsWritten(text, meaning(root, env), {
      read: (t, version) => readCompose(t, { env, version }),
      what: "compose-file",
    });
  }
  return text;
}
