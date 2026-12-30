// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Manifests made by chance, to see whether two programs read each alike. Few are
// what anybody would write, and many are no YAML: they hold the ways in which its
// readers differ. Some are pieces put one after the other, whatever that gives,
// and the rest are one thing YAML has, in the forms it takes.

import fc from "fast-check";

const { array, constantFrom: oneOf, oneof: either, nat, tuple } = fc;

/** Texts of `least` to `most` of `parts`, one after the other. */
const soup = (parts, least, most) => array(oneOf(...parts), { minLength: least, maxLength: most }).map((some) => some.join(""));

const NUMBERS = [
  ..."01780178abefox_.+-E:", "0x", "0b", "0o", "00", "+0", "-0", "e+", "e-", "E+", "XBOTZ", "p1", "inf", "nan", ".inf", ".Inf", ".NaN", "NaN",
  "Infinity", "2001-12-14", "12:00:00", " ", "99999999999999999999", "18446744073709551615",
];
const CHARACTERS = [..."   ::--#,[]{}&*!|>'\"%@?\\abab10~<=\t\n\rxn_.`/", "\n  ", "\n  ", "\n   ", "\u00a0", "\ufeff", "\u3000", "é", "😀"];
const WORDS = [
  "a", "b", "c", "yes", "010", "1", "~", "null", "a b", "a: ", "b: ", "c: ", "a: 1", "b: 2", "a:", "- ", "- ", "-", "\n", "\n  ", "\n  ", "\n  ",
  "\n    ", "\n    ", "\n   ", "\n      ", " ", "  ", "\t", "# c", " # c", "&x ", "&x", "&y ", "*x", "*y", "*x : ", "<<: ", "<<: *x", "<<: [*x, *y]",
  "!!str ", "!!str", "!t ", "! ", "!!int ", "!!map ", "!!set ", "!!seq ", "!!omap ", "'", "\"", "'a'", "\"b\"", "'a': ", "\"b\": ", "|", ">", "|-", ">+", "|2", ">1-", "\n\n", "[", "]", "{", "}",
  ", ", ",", ": ", ":", "? ", "?", "---", "...", "\n---\n", "\n...\n", "%", "%YAML 1.1", "%TAG ! x", "\\", "\\\n", "\\n", "\r\n", "\u00a0", "=", "<<",
  "'' ", "''", "\"\"", "\\x41", "\\/", "\\u00e9",
];
const LINES = [
  "a: 1", "b: 2", "c:", "d: &x", "e: *x", "- 1", "- a: 1", "-", "- - 1", "- |", "f: |", "g: >", "h: >-", "i: |+", "j: |2", "j: >1", "text", "text: more",
  "more text", "# c", "", " ", "   ", "k: 'a", "b'", "l: \"a", "b\"", "c\\", "m: [1,", "2]", "[a, b]", "n: {a: 1,", "b: 2}", "{a: 1}", "<<: *x", "- *x",
  "- &x a", "- &x", "? a", "? - a", ": b", ": - b", "o: a # c", "p: a", "  q", "!!str r: s", "- !t", "- !t a", "...", "\t", "\t# c", "s:\t1", "t: a\t",
  "u: a:b", "v: a: b", "w: - a", "x : 1", "'y': 1", "\"z\" : 1", "*x : 1", "&y aa: 1", "- &y bb: 1", "yes: no", "- a\t", "-\ta", "- # c", "|", ">-",
  "'a'", "\"a\"", "''", "a: ''", "a: 1 2", "1: a", "- a:", "- - a: 1", "- ? a", "!!set", "a: !!omap", "- !!map", "- !!seq", "b: !!str",
];
const IN_BRACKETS = [
  ..."[]{}{}[],,,,::??aab-#&*!|>'\"%~. ", ": ", ": ", ", ", ", ", "? ", "- ", "\n  ", "\n  ", " # c\n  ", "#c\n  ", "&x ", "&x a", "*x", "*x ", "!t ", "! ",
  "!!str ", "!!set ", "!!map ", "!!seq ", "'a'", "\"b\"", "\"b\":", "a: 1", "a: 1", "<<: ", "1", "yes", "a b", "[a]", "{a: b}", "a:b", "\t", "\r\n  ",
];
const IN_QUOTES = [
  ..."ab  ''\"#:-\\\\ntx/_0eNLP,%&*!~", "\\n", "\\\\", "\\\"", "\\x41", "\\u00e9", "\\U0001F600", "\\\n  ", "\\\n", "\n  ", "\n  ", "\n\n  ", "\n ", "\n", "\t",
  " \n  ", "  \n    ", "\t\n  ", "\n  \t", "\\t", "\\ ", "\\\t", "\\0", "\\e", "''", "''\n#", "\\\"\n#", "\r\n  ", "\r\n", "\\\r\n  ", "é", "😀", "\u00a0", "a b", "---", "...", ": ", " #",
];

const indent = (most) => nat(most).map((n) => " ".repeat(n));

/** Lines as a manifest has them, each at an indentation of its own. */
const lines = array(tuple(oneOf(0, 1, 2, 2, 2, 3, 4, 4, 4, 5, 6, 6, 8), oneOf(...LINES), oneOf("\n", "\n", "\n", "\r\n")), { minLength: 1, maxLength: 7 })
  .map((some) => some.map(([spaces, text, end]) => " ".repeat(spaces) + text + end).join(""));

/** A list, or a mapping, in brackets. */
const brackets = tuple(oneOf("[]", "{}"), soup(IN_BRACKETS, 1, 8)).map(([[open, close], inside]) => `${open}${inside}${close}`);

/** A text in quotes, as a value or a key. */
const quotes = tuple(oneOf("\"", "\"", "'"), soup(IN_QUOTES, 0, 8), oneOf("", "", "", ": 1", " : 1", " # c", "\nnext: 1", "\n  a"))
  .map(([quote, text, after]) => `${after.includes(" 1") && !after.startsWith("\n") ? "\n  " : " "}${quote}${text}${quote}${after}`);

/** A block of text, by each header, with what may follow one. */
const blocks = tuple(
  oneOf(" ", " ", "\n- ", "\n  a: ", "\n  - - ", " &x ", " !t "),
  tuple(oneOf("|", ">"), oneOf("", "", "", "-", "+", "1", "2", "3", "-2", "2-", "+1", "1+"), oneOf("", "", " ", " # c", "#c")).map((parts) => parts.join("")),
  array(tuple(indent(6), oneOf("", "", "", "a", "a", "a b", "b: 1", "- c", "# d", "\te", "f ", "g  h", "---", "..."), oneOf("\n", "\n", "\n", "\r\n")), { maxLength: 6 }),
  oneOf("", "", "next: 1", "# c\nnext: 1", "  # c", " # c\n  # c\nnext: 1", "  a: 1", "- a"),
).map(([before, header, inside, after]) => `${before}${header}\n${inside.map((line) => line.join("")).join("")}${after}`);

/** Mappings that merge the ones before them, and give the same keys in different ways. */
const merged = tuple(nat(9), oneOf("{a: 5}", "{b: 6, a: 7}", "{1: 8}", "{<<: {c: 9}}", "!t {a: 5}", "!!map {d: 4}", "!!set {a}")).map(([n, written]) => (before) => (before === 0 || n > 6 ? written : `*m${n % before}`));
const merge = either(
  { weight: 3, arbitrary: merged.map((from) => (before) => `<<: ${from(before)}`) },
  { weight: 3, arbitrary: array(merged, { maxLength: 3 }).chain((from) => oneOf("", "", "", "!!seq ", "!t ").map((tag) => (before) => `<<: ${tag}[${from.map((one) => one(before)).join(", ")}]`)) },
  { weight: 1, arbitrary: tuple(oneOf("\"<<\"", "'<<'", "! <<", "! \"<<\"", "!t <<", "!!str <<", "&k <<", "*k ", "<< ", "? <<\n  "), merged).map(([key, from]) => (before) => `${key}: ${from(before)}`) },
);
const entry = tuple(oneOf("a", "b", "c", "d", "\"a\"", "1", "\"1\"", "0x1", "2", "true", "yes", "\"true\"", "no", "!t a"), oneOf("1", "2", "x", "{a: 3}")).map(([key, value]) => () => `${key}: ${value}`);
const mapping = tuple(array(entry, { maxLength: 2 }), array(merge, { maxLength: 2 }), array(entry, { maxLength: 2 }), oneOf(true, false)).map(([first, merging, last, inBrackets]) => (i) => {
  const written = [...first, ...merging, ...last].map((one) => one(i));
  return `\n- &m${i}${inBrackets || written.length === 0 ? ` {${written.join(", ")}}` : written.map((one) => `\n  ${one}`).join("")}`;
});
const merges = array(mapping, { minLength: 2, maxLength: 4 }).map((some) => some.map((one, i) => one(i)).join(""));

const object = (name, probe) => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ${name}\nprobe:${probe}\n`;

/** Several objects, one after the other, with what divides documents, or looks like it. */
const OBJECTS = [
  (name) => object(name, " 1"),
  (name) => object(name, " |\n  a"),
  (name) => object(name, " a\n  b"),
  (name) => object(name, "").replace(/^(?=.)/gm, "  "),
  (name) => `{"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "${name}"}}\n`,
  (name) => `{\n"apiVersion": "v1",\n"kind": "ConfigMap",\n"metadata": {"name": "${name}"}\n}\n`,
  (name) => `--- {"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "${name}"}}\n`,
  (name) => `!t\n${object(name, " 1")}`,
];
const BETWEEN = [
  ...["---", "---", "---", "--- ", "---\t", "--- # c", "---# c", "---\u00a0", "--- \u00a0", "---\r", "----", " ---", "---a: 1", "--- a", "--- |", "...", "...", "... # c",
    "...\r", "....", " ...", "...a: 1", "# c", " # c", "", " ", "\t", "  \t", "%YAML 1.1", "%TAG !! tag:example.com,2000:", "%x", "null", "~", "{}", "[]", "a: 1", "- a", "\ufeff",
    "\ufeff---", "'", "|", "next: 1"].map((line) => `${line}\n`),
  "\ufeff", "---", "...",
];
const streams = tuple(array(tuple(oneOf("---\n", "---\n", "---\n", "---\n", ""), soup(BETWEEN, 0, 2), oneOf(...OBJECTS)), { minLength: 1, maxLength: 4 }), soup(BETWEEN, 0, 2))
  .map(([some, end]) => (name) => some.map(([divider, before, one], i) => `${divider}${before}${one(`${name}.${i}`)}`).join("") + end);

/** Lists, of any kind, whose items say what they are, or not. */
const ITEMS = [
  (name) => `{apiVersion: v1, kind: ConfigMap, metadata: {name: ${name}}}`,
  (name) => `{apiVersion: v1, kind: Secret, metadata: {name: ${name}}}`,
  (name) => `{metadata: {name: ${name}}}`,
  (name) => `{kind: ConfigMap, metadata: {name: ${name}}}`,
  (name) => `{apiVersion: v1, metadata: {name: ${name}}}`,
  (name) => `{apiVersion: "", kind: "", metadata: {name: ${name}}}`,
  (name) => `{apiVersion: v1, kind: List, items: [{apiVersion: v1, kind: ConfigMap, metadata: {name: ${name}}}]}`,
  () => "null",
  () => "{}",
];
const lists = tuple(
  oneOf("v1", "v1", "v1", "apps/v1", "example.com/v1", "\"\""),
  oneOf("List", "List", "ConfigMapList", "ConfigMapList", "ConfigMap", "SecretList", "DeploymentList", "ThingList", "Lists", "\"\""),
  either({ weight: 6, arbitrary: array(oneOf(...ITEMS), { maxLength: 3 }) }, { weight: 1, arbitrary: oneOf("{}", "null", "a", "{a: 1}", undefined) }),
  oneOf("", "metadata: {name: NAME.list}\n", "metadata: {resourceVersion: \"\"}\n"),
).map(([apiVersion, kind, items, metadata]) => (name) => {
  const listed = Array.isArray(items) ? `[${items.map((item, i) => item(`${name}.${i}`)).join(", ")}]` : items;
  return `apiVersion: ${apiVersion}\nkind: ${kind}\n${metadata.replace("NAME", () => name)}${listed === undefined ? "" : `items: ${listed}\n`}`;
});

const asProbe = (values) => values.map((value) => (name) => object(name, value));

/** The manifests, by what each is made of: each is given its name, which its objects' names begin with. */
const MANIFESTS = {
  numbers: asProbe(soup(NUMBERS, 1, 7).map((text) => ` ${text}`)),
  keys: asProbe(soup(NUMBERS, 1, 7).map((text) => `\n  ${text}: 1`)),
  characters: asProbe(soup(CHARACTERS, 1, 9).map((text) => ` ${text}`)),
  words: asProbe(soup(WORDS, 2, 12).map((text) => ` ${text}`)),
  lines: asProbe(lines.map((text) => `\n${text}`)),
  brackets: asProbe(brackets.map((text) => ` ${text}`)),
  quotes: asProbe(quotes),
  blocks: asProbe(blocks),
  merges: asProbe(merges),
  streams,
  lists,
};

/**
 * Manifests by chance, the same ones for a `seed`: as many of each kind of
 * `MANIFESTS` as `counts` says.
 *
 * @param {number} seed
 * @param {Partial<Record<keyof typeof MANIFESTS, number>>} counts
 * @returns {string[]}
 */
export const generated = (seed, counts) => Object.entries(counts).flatMap(([kind, numRuns]) =>
  fc.sample(MANIFESTS[kind], { seed, numRuns }).map((manifest, i) => manifest(`${kind}-${i}`)));
