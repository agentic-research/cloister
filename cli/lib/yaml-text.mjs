// SPDX-License-Identifier: AGPL-3.0-or-later
//
// YAML text that every reader of it reads as written.
//
// A placement is given a YAML file and reads it with a reader of its own.
// Compose reads with Go's yaml.v3, and kubectl and kind with the yaml.v2 fork
// in sigs.k8s.io/yaml. The `yaml` package writes YAML 1.2. They read a plain
// scalar differently:
//
//   - YAML 1.1 reads `no` and `on` as booleans and `1_000` as an integer, and
//     YAML 1.2 reads each as a string.
//   - Go's readers read a plain scalar that starts with a digit, a sign or a
//     dot with Go's number and time parsers, every `_` removed first, which
//     take forms that neither version names: `0X1F` and `0x_1F` are 31 to
//     them, and `1e_3` is 1000 (resolve.go in both).
//   - Go's readers, like any YAML 1.1 reader, take NEL, LS and PS as line
//     breaks, and they refuse DEL, the C1 controls, U+FFFE and U+FFFF.
//   - A plain `<<` key is a merge key to YAML 1.1 and to Go's readers.
//
// So a string is written plain only when it is printable ASCII, does not start
// with a digit, a sign or a dot, and a YAML 1.1 reader and a YAML 1.2 reader
// both read it as itself, as a key where it is one. Every other string is
// double-quoted, which every reader reads as a string, and every character a
// reader would not take as itself is written as its `\u` escape there and in a
// comment (`ESCAPED`).
//
// A file is read back by both versions before it is returned
// (`assertReadAsWritten`), and one that either version reads as anything other
// than what was built is refused, naming the first difference. Go's readers
// are held where they run: CI's compose-hold job reads each container's
// values back from the engine, and its lowered-kind job reads a container's
// command line and environment from /proc (dev/process-values.mjs). What a
// placement then does with a
// value it has read (compose interpolates `$`, kubelet expands `$(NAME)`) is
// the writer's own: compose-file.mjs and kubelet-values.mjs.

import { isDeepStrictEqual } from "node:util";
import { Document, Pair, Scalar, YAMLMap, YAMLSeq, parseAllDocuments, parseDocument } from "yaml";

/** The two versions a file is read back by. */
export const YAML_VERSIONS = Object.freeze(["1.1", "1.2"]);

/**
 * The characters written as their `\u` escape wherever a file holds one: the
 * C0 controls but tab and line feed, DEL and the C1 controls (NEL, a line
 * break to YAML 1.1, among them), LS and PS (line breaks to YAML 1.1), the
 * byte order mark, U+FFFE and U+FFFF (which Go's readers refuse), and a lone
 * surrogate, which has no UTF-8 encoding. JSON writes none of these but the C0
 * controls as an escape. A plain scalar holds none (`writtenPlain`), so each
 * is in a double-quoted scalar, where the escape is the character to every
 * reader, or in a comment, where it shows.
 */
const ESCAPED = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]|\p{Surrogate}/gu;

/** Every line break a YAML 1.1 reader takes, Go's among them. */
const LINE_BREAK = /\r\n|[\r\n\u0085\u2028\u2029]/;

/** Whether YAML version `version` reads `text`, written plain, as itself: as a scalar, or as the key of a map. */
function readsAsItself(text, version, key) {
  // A reader that warns or errs takes the text for something else: a
  // directive, a tag it does not know, an unclosed flow collection. The
  // document holds what it found, and nothing is printed.
  const doc = parseDocument(key ? `${text}: 0` : text, { version });
  if (doc.errors.length > 0 || doc.warnings.length > 0) return false;
  try {
    if (!key) return doc.toJS() === text;
    const read = doc.toJS({ mapAsMap: true });
    return read instanceof Map && read.size === 1 && read.get(text) === 0;
  } catch {
    // A merge key's value that is not a map, to YAML 1.1, is refused when it
    // is read, and is not written plain.
    return false;
  }
}

/**
 * Whether `text` is written plain: it is printable ASCII, does not start with
 * a digit, a sign or a dot (Go's readers read those with Go's number parser),
 * and a YAML 1.1 reader and a YAML 1.2 reader both read it as itself, as a
 * key when it is one.
 */
function writtenPlain(text, key) {
  return /^[\x20-\x7e]+$/.test(text) && !/^[0-9+\-.]/.test(text) && YAML_VERSIONS.every((version) => readsAsItself(text, version, key));
}

/**
 * A string scalar: plain where `writtenPlain` says so, double-quoted
 * otherwise, or when `quoted`. A string with a lone surrogate is refused: it
 * has no UTF-8 encoding, and Go's readers refuse its escape.
 */
export function stringScalar(text, { quoted = false, key = false } = {}) {
  if (/\p{Surrogate}/u.test(text)) throw new Error(`yaml-text: ${JSON.stringify(text)} holds a lone surrogate, which no file can hold`);
  const node = new Scalar(text);
  node.type = !quoted && writtenPlain(text, key) ? Scalar.PLAIN : Scalar.QUOTE_DOUBLE;
  return node;
}

/**
 * A text that a file holds line by line, so that an edit of one of its lines is
 * one line where two files are compared.
 */
export class TextBlock {
  /** @param {string} text */
  constructor(text) {
    this.text = text;
  }
}

/**
 * The scalar of a `TextBlock`: a literal block, whose lines are lines of the
 * file, where every reader takes each character of it as itself. Otherwise it is
 * double-quoted, as any string is.
 */
function blockScalar({ text }) {
  const node = stringScalar(text, { quoted: true });
  if (text.search(ESCAPED) === -1) node.type = Scalar.BLOCK_LITERAL;
  return node;
}

/**
 * A comment's text as the `yaml` package takes it: one comment line per line
 * of each entry, broken wherever any reader breaks a line, so text with a line
 * break in it stays a comment. The package writes `#` before each line, and an
 * empty line is a lone `#`.
 */
export function commentText(lines) {
  return lines.flatMap((line) => line.split(LINE_BREAK)).map((line) => ` ${line}`).join("\n");
}

/**
 * The node of plain data: a string (`stringScalar`, or a `TextBlock`), an
 * integer, a BigInt, a boolean, an array, or a plain object, its keys in order.
 * Anything else is refused, `null` and a number that is not a safe integer among
 * them.
 */
export function yamlNode(value) {
  if (typeof value === "string") return stringScalar(value);
  if (value instanceof TextBlock) return blockScalar(value);
  if (typeof value === "boolean" || typeof value === "bigint") return new Scalar(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error(`yaml-text: ${value} is not an integer a file writes exactly`);
    return new Scalar(value);
  }
  if (Array.isArray(value)) {
    const seq = new YAMLSeq();
    for (const item of value) seq.items.push(yamlNode(item));
    return seq;
  }
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const map = new YAMLMap();
    for (const [key, v] of Object.entries(value)) {
      if (key === "") throw new Error("yaml-text: a key is a string that is not empty");
      map.items.push(new Pair(stringScalar(key, { key: true }), yamlNode(v)));
    }
    return map;
  }
  throw new Error(`yaml-text: no value of a file is ${value === null ? "null" : typeof value}`);
}

/**
 * The text of one YAML document: `header`, one comment line per entry, then
 * `contents`, with no line folded, and each character in `ESCAPED` written as
 * its escape.
 */
export function documentText(header, contents) {
  const doc = new Document();
  if (header.length > 0) doc.commentBefore = commentText(header);
  doc.contents = contents;
  const text = doc.toString({ lineWidth: 0, doubleQuotedAsJSON: true });
  return text.replace(ESCAPED, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Plain data as a message shows it: each line of its YAML, indented. */
export const indentedYaml = (value) => documentText([], yamlNode(value)).trimEnd().replace(/^/gm, "  ");

const READ = Object.freeze({ uniqueKeys: true, intAsBigInt: true });

/** A document as plain data. An alias is refused: no file here writes one. */
function plainData(doc, what) {
  if (doc.errors.length > 0) throw new Error(`${what}: ${doc.errors[0].message}`);
  return doc.toJS({ maxAliasCount: 0 });
}

/**
 * The one document YAML `version` reads `text` as, as plain data with every
 * integer a BigInt. Throws on text that is not one YAML document, or has a key
 * written twice or an alias.
 */
export function readYaml(text, { version = "1.2" } = {}) {
  return plainData(parseDocument(text, { version, ...READ }), "not one YAML document");
}

/** Each document of a YAML stream, as `readYaml` reads one. */
export function readYamlDocuments(text, { version = "1.2" } = {}) {
  return [...parseAllDocuments(text, { version, ...READ })].map((doc) => plainData(doc, "not a YAML stream"));
}

/** The plain data a reader gives back for `value`: every integer a BigInt, and a `TextBlock` its text. */
export function asRead(value) {
  if (value instanceof TextBlock) return value.text;
  if (typeof value === "number") return BigInt(value);
  if (Array.isArray(value)) return value.map(asRead);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, asRead(v)]));
  return value;
}

/**
 * Refuses `text`, naming the first difference, unless `read(text, version)`
 * gives `meant` for a YAML 1.1 and a YAML 1.2 reader both.
 *
 * @param {string} text
 * @param {unknown} meant what the file means, as `asRead` gives it
 * @param {{read: (text: string, version: string) => unknown, what: string}} how
 */
export function assertReadAsWritten(text, meant, { read, what }) {
  for (const version of YAML_VERSIONS) {
    const got = read(text, version);
    if (!isDeepStrictEqual(got, meant)) {
      throw new Error(`${what}: a YAML ${version} reader does not read the file as written: ${firstDifference(got, meant) ?? "the documents differ"}`);
    }
  }
  return text;
}

/**
 * The text of a YAML stream: `header`, one comment line per entry, then each
 * of `objects` as a document of its own (`yamlNode`), read back by a YAML 1.1
 * and a YAML 1.2 reader before it is returned.
 *
 * @param {string[]} header
 * @param {object[]} objects at least one
 * @param {string} what the file, for a refusal
 */
export function yamlStreamText(header, objects, what) {
  if (objects.length === 0) throw new Error(`${what}: a stream of no documents`);
  const text = objects.map((object, i) => documentText(i === 0 ? header : [], yamlNode(object))).join("---\n");
  return assertReadAsWritten(text, objects.map(asRead), { read: (t, version) => readYamlDocuments(t, { version }), what });
}

/** The path to the first place two documents differ, and what each holds there. */
function firstDifference(read, meant, path = "") {
  if (isDeepStrictEqual(read, meant)) return null;
  const isObject = (v) => v !== null && typeof v === "object";
  if (isObject(read) && isObject(meant) && Array.isArray(read) === Array.isArray(meant)) {
    for (const key of new Set([...Object.keys(meant), ...Object.keys(read)])) {
      const found = firstDifference(read[key], meant[key], `${path}/${key}`);
      if (found !== null) return found;
    }
  }
  const show = (v) => (typeof v === "bigint" ? `${v}` : JSON.stringify(v));
  return `at ${path || "/"}, ${show(read)} where ${show(meant)} was written`;
}
