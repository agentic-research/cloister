// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A fixture changed as data, and a written file read as data, for a test
// (cloister-ca2582).
//
// A test that changed a fixture's text depended on its layout: a `replace`
// whose text no longer matched returned its input unchanged, and the test ran
// the fixture as committed, so each such edit carried an assertion that it
// had applied. Parsed, an edit names the field it changes, and a row the
// fixture does not hold once is refused by name. The text these write holds
// no comments: a test reads what a file declares, never how it is laid out.
//
// What a file cloister writes says in a comment is read through the parser
// too: the YAML parser keeps the comment before a document, so a test reads
// a header as the lines it was written as, wherever the writer breaks them.

import { isDeepStrictEqual } from "node:util";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { CST, Lexer, isCollection, isPair, parseAllDocuments, stringify as stringifyYaml } from "yaml";

/**
 * TOML `text`, parsed, changed by `change`, and written back. `change` is
 * handed the document and changes it in place; what it returns is not read.
 */
export function editToml(text, change) {
  const doc = parseToml(text);
  change(doc);
  return stringifyToml(doc);
}

/** Each document of the YAML stream `text`, parsed: a stream the parser refuses is refused. */
function yamlDocuments(text) {
  return parseAllDocuments(text).map((doc) => {
    if (doc.errors.length > 0) throw doc.errors[0];
    return doc;
  });
}

/**
 * The YAML stream `text`, each document parsed, changed by `change`, and
 * written back, one document each. `change` is handed the list of documents
 * and changes it in place: a document may be changed, added or removed. A
 * document that holds nothing is not handed over.
 */
export function editYaml(text, change) {
  const docs = yamlDocuments(text).map((doc) => doc.toJS()).filter((doc) => doc !== null);
  change(docs);
  return docs.map((doc) => stringifyYaml(doc)).join("---\n");
}

/** Each document of the YAML stream `text`, as data. */
export const objectsIn = (text) => yamlDocuments(text).map((doc) => doc.toJS());

/**
 * The comment a YAML file starts with, a line each, as it was written: the
 * comment before its first document, which the parser keeps. A writer puts
 * one space after each `#` (`commentText`, `cli/lib/yaml-text.mjs`), and that
 * space is not part of the line.
 */
export function headerOf(text) {
  const [first] = yamlDocuments(text);
  return first?.commentBefore == null ? [] : commentLines(first.commentBefore);
}

/**
 * A comment the YAML parser keeps, as the lines it was written as, without the
 * space a writer puts after each `#`. The parser keeps a blank line after a
 * comment as an empty line of it, and a `#` with nothing after it as a space.
 */
const commentLines = (comment) => comment.split("\n").filter((line) => line !== "").map((line) => (line.startsWith(" ") ? line.slice(1) : line));

/** Each comment a node of a parsed YAML document holds, at any depth, in the order the stream holds them. */
function commentsOf(node) {
  if (node === null || typeof node !== "object") return [];
  if (isPair(node)) return [...commentsOf(node.key), ...commentsOf(node.value)];
  return [
    ...(node.commentBefore == null ? [] : [node.commentBefore]),
    ...(isCollection(node) ? node.items.flatMap(commentsOf) : []),
    ...(node.comment == null ? [] : [node.comment]),
  ];
}

/**
 * A YAML stream as data: its header, a line each (`headerOf`); each other
 * comment it holds, a line each, in the order the stream holds them (a
 * compose file's notes); and its documents. The parser keeps a comment on the
 * node it is written by, and the lines read so are held to the comment lines
 * the parser's lexer reads, so the three are all the stream says.
 */
export function writtenYaml(text) {
  const docs = yamlDocuments(text);
  const header = headerOf(text);
  const notes = docs.flatMap((doc, i) => [
    ...(i > 0 && doc.commentBefore != null ? [doc.commentBefore] : []),
    ...commentsOf(doc.contents),
    ...(doc.comment == null ? [] : [doc.comment]),
  ]).map(commentLines);
  const lexed = [...new Lexer().lex(text)].filter((token) => CST.tokenType(token) === "comment").length;
  const read = header.length + notes.flat().length;
  if (read !== lexed) throw new Error(`fixture: the stream holds ${lexed} comment lines, and its documents ${read}`);
  return { header, notes, documents: docs.map((doc) => doc.toJS()) };
}

/** Everything a YAML stream `writtenYaml` read says in words: each comment line, and each key and string of its documents. */
export const wordsOf = ({ header, notes, documents }) => [...header, ...notes.flat(), ...stringsIn(documents)];

/** Every string a parsed document holds, each key and each value, at any depth. */
export function stringsIn(value) {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([key, v]) => [key, ...stringsIn(v)]);
  return [];
}

/** The one row of `rows` named `name`: a list holding none, or two, is refused, as `what` it holds. */
export function named(rows, name, what = "rows") {
  const found = (rows ?? []).filter((row) => row?.name === name);
  if (found.length !== 1) throw new Error(`fixture: ${found.length} ${what} are named "${name}", not one`);
  return found[0];
}

/** The bundle named `name` in a parsed cluster.toml. */
export const bundleIn = (doc, name) => named(doc.bundles, name, "bundles");

/**
 * Each rule on a caller in the NetworkPolicy documents of the YAML stream `text`,
 * but the one that admits the pods of the policy's own namespace, a bundle's own.
 */
export const callerRulesIn = (text) =>
  objectsIn(text).filter((doc) => doc?.kind === "NetworkPolicy").flatMap((policy) => policy.spec?.ingress ?? [])
    .filter((rule) => !isDeepStrictEqual(rule, { from: [{ podSelector: {} }] }));

/** Each caller those rules name, in their order. */
export const peersIn = (text) => callerRulesIn(text).flatMap((rule) => rule.from ?? []);

/** The namespace a peer of a NetworkPolicy names, or undefined where it names none. */
const namespaceOf = (peer) => peer.namespaceSelector?.matchLabels?.["kubernetes.io/metadata.name"];

/** The namespace of each caller the NetworkPolicy documents of the YAML stream `text` admit. */
export const admittedFrom = (text) => peersIn(text).map(namespaceOf);

/** Each namespace the egress rules of a NetworkPolicy name. */
export const namespacesIn = (rules) => rules.flatMap((rule) => rule.to ?? []).map(namespaceOf).filter((name) => name !== undefined);

/** The one Kubernetes object of `kind` named `name` among parsed manifest documents. */
export function objectIn(docs, kind, name) {
  const found = docs.filter((doc) => doc?.kind === kind && doc?.metadata?.name === name);
  if (found.length !== 1) throw new Error(`fixture: ${found.length} objects of kind ${kind} are named "${name}", not one`);
  return found[0];
}
