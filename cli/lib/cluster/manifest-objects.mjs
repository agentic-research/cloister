// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/manifest-objects.mjs — the objects a manifest holds, as
// kubectl reads it (ADR-0070 §2, amendment of 2026-12-30).
//
// `cluster k8s` checks what an operator's manifest says and copies it, and kubectl
// applies the copy. So the text is read here as kubectl reads it, or it is
// refused: a check of another reading says nothing of what is applied. A copy is
// the operator's text, but for the one annotation that the gateway's pods are
// given (`annotatedPods`, ADR-0090 §4).
//
// kubectl's reader is no YAML 1.2 one (cli/lib/yaml-text.mjs). To it `yes`, `on`
// and `y` are booleans, `0644` is in base eight, `1_000` is a number, and
// `<<: *defaults` merges a mapping into the one that holds it. So the `yaml`
// package gives the text of each value here, and this module says what the text
// is. To kubectl a document may also be a list, of any kind (`collect`).
//
// Where the two readers differ on something few manifests hold, it is refused by
// its line. What kubectl 1.37.4 made of each manifest on 2026-12-30 is recorded
// (cli/test/fixtures/kubectl-reads.mjs), and CI asks the kubectl it runs about
// those again, and about manifests made by chance (dev/kubectl-reads.mjs). So a
// rule goes here only when kubectl was seen to do what it says.

import { isDeepStrictEqual } from "node:util";
import { LineCounter, Scalar, isAlias, isCollection, isMap, isScalar, isSeq, parseAllDocuments, visit } from "yaml";

import { isRecord } from "../../../src/wire/json-object.ts";

/**
 * A Kubernetes object is identified by its API GROUP and kind, never by kind
 * alone: `Service` is a core object and also a Knative one, and the two share
 * nothing but the word. The version is not part of identity.
 */
const groupOf = (apiVersion) => {
  const slash = apiVersion.lastIndexOf("/");
  return slash === -1 ? "" : apiVersion.slice(0, slash);
};
export const isObject = (obj, id) => obj.kind === id.kind && groupOf(obj.apiVersion) === id.group;

/**
 * What ends a line for kubectl and not for the `yaml` package. What follows one in
 * a comment is a line of its own to kubectl.
 */
const OTHER_LINE_BREAK = /\r(?!\n)|[\u0085\u2028\u2029]/;

/**
 * A line that begins with `---` and is text to the `yaml` package. kubectl divides
 * a manifest at each line that begins so, before it reads any of it, or refuses
 * the line.
 */
const OTHER_DIVIDER = /^---[^ \t\r\n]/m;

/**
 * A byte order mark that begins a line but the first. The one of the two that
 * leaves it out of what follows is now kubectl and now the `yaml` package.
 */
const LATER_MARK = /(?<=\n)\ufeff/;

/** Refuse `text`, a manifest, where a line of it begins or ends otherwise to kubectl than to the `yaml` package. */
function refuseOtherLines(text) {
  // lint-allow-rawparse: what is looked for here is what the parser passes over, and says nothing of.
  const [ending, mark, divider] = [OTHER_LINE_BREAK, LATER_MARK, OTHER_DIVIDER].map((other) => other.exec(text));
  const at = ({ index }) => `line ${text.slice(0, index).split("\n").length}: `;
  if (ending !== null) {
    const code = ending[0].codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
    throw new Error(`${at(ending)}the character U+${code} ends a line for kubectl, and none here. End the line with a line feed, or write the character as "\\u${code}" in double quotes`);
  }
  if (mark !== null) throw new Error(`${at(mark)}a byte order mark is read here at the start of the file alone. Take this one out`);
  if (divider !== null) throw new Error(`${at(divider)}a line that begins with "---" is read here where a space or nothing follows. Write a space before a comment, and text in quotes`);
}

/** What a scalar written plain is, where it is one of YAML 1.1's words. */
const WORDS = new Map([
  ...["", "~", "null", "Null", "NULL"].map((word) => [word, null]),
  ...["y", "Y", "yes", "Yes", "YES", "true", "True", "TRUE", "on", "On", "ON"].map((word) => [word, true]),
  ...["n", "N", "no", "No", "NO", "false", "False", "FALSE", "off", "Off", "OFF"].map((word) => [word, false]),
  // Kubectl refuses these but for a key, which it writes in lower case.
  ...[".inf", ".Inf", ".INF"].flatMap((word) => [[word, Infinity], [`+${word}`, Infinity], [`-${word}`, -Infinity]]),
  ...[".nan", ".NaN", ".NAN"].map((word) => [word, NaN]),
]);

const WHOLE = /^([-+]?)(0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+|0[0-7]*|[1-9][0-9]*)$/;
const DECIMAL = /^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/;

/** The whole number that `digits` is to Go, in base ten, sixteen, eight or two, or null where it is none of 64 bits. */
function wholeNumber(digits) {
  // Go takes a `0b` off and reads what is left, a sign and all.
  const [, sign, size] = WHOLE.exec(digits.replace(/^0b([-+])/, (_, given) => `${given}0b`)) ?? [];
  if (size === undefined) return null;
  // A `0` alone before the digits means base eight to Go, and nothing to BigInt.
  const n = BigInt(/^0[0-7]/.test(size) ? `0o${size.slice(1)}` : size) * (sign === "-" ? -1n : 1n);
  return n >= -(2n ** 63n) && n < 2n ** 64n ? n : null;
}

/**
 * What the text of a scalar written plain is to kubectl: null, a boolean, a
 * number, or that text. A time is text, and so is a number of base sixty. Each `_`
 * is dropped from what starts with a digit or a sign, and from what starts with a
 * dot only one between two digits.
 */
function plainValue(text) {
  if (WORDS.has(text)) return WORDS.get(text);
  if (!/^[-+.0-9]/.test(text)) return text;
  const digits = text.replaceAll(text.startsWith(".") ? /(?<=[0-9])_(?=[0-9])/g : "_", "");
  const whole = wholeNumber(digits);
  if (whole !== null) return Number(whole);
  const number = DECIMAL.test(digits) ? Number(digits) : Infinity;
  return Number.isFinite(number) ? number : text;
}

/**
 * What kubectl and the `yaml` package read otherwise in how `node`, of the
 * manifest `text`, is written, in words, or null where that is nothing. `isKey`
 * says that it is a mapping's key, and `inBrackets` that what holds it is written
 * in brackets.
 */
function readOtherwise(node, text, { isKey, inBrackets }) {
  // kubectl ends an anchor's name at the first character that is none of these.
  if (node.anchor !== undefined && !/^[0-9A-Za-z_-]+$/.test(node.anchor)) return `an anchor's name is read here where it has letters, digits, "-" and "_" alone`;
  const [start, end] = node.range;
  // lint-allow-rawparse: the parser gives what a value is, and this asks how it is written.
  const [written, after] = [text.slice(start, end), text.slice(end)];
  // To kubectl the comma in `[!a, b]` is the tag's, as a bracket is.
  if (node.tag !== undefined && /[,[\]]/.test(text[start]) && /\S/.test(text[start - 1])) return "a tag right before a bracket or a comma is not read here. Write a space after it";
  if (!isScalar(node)) return null;
  // To kubectl the "!" does not make text of it.
  if (isKey && node.value === "<<" && node.tag === "!") return '"!" is before "<<", which kubectl merges all the same. Take the "!" out';
  if (inBrackets && node.type === Scalar.PLAIN) {
    // To kubectl a "?" there begins a key and a ":" a value, whatever follows it, and in `{a:}` the colon is the key's.
    if (/^[?:]/.test(written)) return 'text that begins with "?" or ":" is not read here inside brackets. Write it in quotes';
    if (/^\s*:[,[\]{}]/.test(after)) return "a colon right before a bracket or a comma is not read here. Write a space after it";
  }
  // The package ends the text at a line that is not indented, and sees no fault where a quote that is the text's comes last.
  const inside = written.slice(1, -1);
  if ((node.type === Scalar.QUOTE_SINGLE && inside.replaceAll("''", "").includes("'")) || (node.type === Scalar.QUOTE_DOUBLE && /(?<!\\)(?:\\\\)*\\$/.test(inside))) {
    return "text in quotes is read here where each line it goes on to is indented past what holds it. Indent them";
  }
  // The package makes a space of the blank line.
  if (node.type === Scalar.QUOTE_DOUBLE && /(?<!\\)(?:\\\\)*\\\r?\n[ \t]*\r?\n/.test(written)) return "a blank line after a line that ends in a backslash is not read here. Write it as \\n";
  // The package may leave out what a blank line has past an indentation that is given.
  const [, given] = /^[|>][-+]?([1-9])/.exec(written) ?? [];
  if ([Scalar.BLOCK_LITERAL, Scalar.BLOCK_FOLDED].includes(node.type) && given !== undefined) {
    const last = `${/\n[ \r\n]*$/.exec(written)?.[0] ?? ""}${/^(?: *\r?\n)*(?: +$)?/.exec(after)[0]}`;
    if (last.split(/\r?\n/).some((line) => line.length > node.srcToken.indent + Number(given))) return "a block of text whose header gives its indentation is not read here where it ends in a line of spaces. Take the spaces out";
  }
  return null;
}

/** The start of the tags YAML defines itself: `!!str` is this and `str`. */
const CORE_TAG = "tag:yaml.org,2002:";

/**
 * What `doc`, a document of a manifest, holds, and each list and mapping in it by the
 * node that it is written as. `at` says on which line a node is.
 */
function documentValue(doc, at) {
  /** Each list and mapping that has been read, by its node: an alias gives it again. */
  const read = new Map();
  /** The keys of each mapping that has been read, by that mapping, for a merge of it. */
  const keysOf = new Map();

  const named = (node) => {
    if (!isAlias(node)) return node;
    const anchored = node.resolve(doc);
    if (anchored === undefined) throw new Error(`${at(node)}what starts with "*" is an alias, and no anchor before it has its name. Write text in quotes`);
    return anchored;
  };

  function scalar(node) {
    if (node.tag?.startsWith(CORE_TAG) && node.tag !== `${CORE_TAG}str`) {
      throw new Error(`${at(node)}a tag such as !!int is not read here. Write the value without it, or text in quotes`);
    }
    // Any other tag makes text of what it is on.
    return node.type === Scalar.PLAIN && node.tag === undefined ? plainValue(node.value) : node.value;
  }

  /** A mapping's key: text, a whole number or a boolean. */
  function keyValue(node) {
    const key = isScalar(node) ? scalar(node) : undefined;
    if (typeof key === "string" || typeof key === "boolean" || (Number.isSafeInteger(key) && wholeNumber(node.value.replaceAll("_", "")) !== null)) return key;
    throw new Error(`${at(node)}a key is read here where it is text, a whole number or a boolean. Write this one in quotes`);
  }

  /** The keys that `<<`, the key of `pair`, merges into the mapping it is in: of several mappings that give one, the first's comes last. */
  function merged(pair) {
    const from = named(pair.value);
    const sources = (isSeq(from) ? from.items : [from]).map(named);
    if (!sources.every(isMap)) throw new Error(`${at(pair.key)}"<<" merges a mapping, or a list of them`);
    return sources.reverse().flatMap((source) => [...keysOf.get(value(source))]);
  }

  function mapping(node) {
    /** What each key gives, by the text that JSON has for it, with the key's type and whether it is written here. */
    const keys = new Map();
    const give = (key, name, given) => {
      const before = keys.get(name);
      const text = JSON.stringify(name);
      if (before !== undefined && before.type !== given.type) {
        throw new Error(`${at(key)}the keys ${text} and ${name} are one to JSON, and kubectl takes either. Write one of them`);
      }
      if (before?.written) {
        throw new Error(`${at(key)}${given.written ? `the key ${text} is written twice` : `"<<" merges a value for ${text}, which is written before it. kubectl takes the merged one, and YAML the written one. Write "<<" first`}`);
      }
      keys.set(name, given);
    };
    let merges = false;
    for (const pair of node.items) {
      const key = named(pair.key);
      // An alias of "<<" is that text.
      if (key === pair.key && isScalar(key) && key.type === Scalar.PLAIN && key.tag === undefined && key.value === "<<") {
        if (merges) throw new Error(`${at(key)}"<<" is written twice. Write it once, with a list of what it merges`);
        merges = true;
        for (const [name, given] of merged(pair)) give(key, name, { ...given, written: false });
      } else {
        const own = keyValue(key);
        give(key, String(own), { value: value(pair.value), type: typeof own, written: true });
      }
    }
    const found = Object.fromEntries([...keys].map(([name, given]) => [name, given.value]));
    keysOf.set(found, keys);
    return found;
  }

  function value(given) {
    // A key in `{a, b}` has no value.
    if (given === null) return null;
    const node = named(given);
    if (isScalar(node)) return scalar(node);
    if (!read.has(node)) {
      read.set(node, undefined);
      read.set(node, isSeq(node) ? node.items.map(value) : mapping(node));
    }
    const found = read.get(node);
    if (found === undefined) throw new Error(`${at(given)}an alias is of what holds it`);
    return found;
  }

  return { value: value(doc.contents), read };
}

/** What `kubectl get <kind> -o yaml` wraps the objects it finds in. */
const LIST = Object.freeze({ group: "", kind: "List" });

/**
 * Add to `found` the objects that `obj`, a document of a manifest, stands for, each
 * with the mapping it is written as. `where` says on which line the document is.
 *
 * A document with `items` at its top is a list to kubectl, whatever its kind: it
 * stands for what it lists, and not for itself. An item that states neither an
 * apiVersion nor a kind has the list's, its kind less `List`, which is how the
 * API gives a `NetworkPolicyList` or a `ServiceList`.
 */
function collect(obj, found, where, written = obj) {
  if (![obj?.apiVersion, obj?.kind].every((stated) => typeof stated === "string" && stated !== "")) {
    throw new Error(`${where}every document, and every item of a list, must be a Kubernetes object with an apiVersion and a kind`);
  }
  const { apiVersion, kind, items } = obj;
  if (items === undefined && !isObject(obj, LIST)) {
    found.push({ object: obj, written });
    return;
  }
  if (!Array.isArray(items)) throw new Error(`${where}${items === undefined ? "a List with no items" : `a ${kind} whose \`items\` is no list, and kubectl takes any document with \`items\` for one`}`);
  const typed = { apiVersion, kind: kind.endsWith("List") ? kind.slice(0, -"List".length) : kind };
  for (const item of items) {
    if (item?.items !== undefined) throw new Error(`${where}an item of this list is a list itself, and kubectl applies none of what that one lists. Write its items in this one`);
    const untyped = isRecord(item) && item.apiVersion === undefined && item.kind === undefined;
    collect(untyped ? { ...typed, ...item } : item, found, where, item);
  }
}

/**
 * What `text`, a manifest, holds: its objects, in their order, each with the mapping
 * it is written as, and the node of each list and mapping in it.
 *
 * A refusal repeats at most a key of the manifest, since a value may be a
 * Secret's. The parser's own messages repeat what they are about, so its code is
 * given in their place.
 */
function readManifest(text, label) {
  const lines = new LineCounter();
  const at = (node) => `line ${lines.linePos(node.range[0]).line}: `;
  const found = [];
  const nodes = new Map();
  try {
    refuseOtherLines(text);
    const docs = parseAllDocuments(text, { schema: "failsafe", resolveKnownTags: false, uniqueKeys: false, keepSourceTokens: true, lineCounter: lines });
    for (const [i, doc] of docs.entries()) {
      for (const { code, pos } of doc.errors) {
        const { line, col } = lines.linePos(pos[0]);
        throw new Error(`line ${line}, column ${col}: YAML parse error ${code}`);
      }
      if (doc.directives.toString() !== "") {
        throw new Error(`${at(doc.contents)}a directive such as %TAG is before this document, and kubectl reads none`);
      }
      if (i > 0 && !doc.directives.docStart) throw new Error(`${at(doc.contents)}a document begins after "..." with no "---", and kubectl does not apply it`);
      visit(doc, {
        Node(place, node, path) {
          const why = readOtherwise(node, text, { isKey: place === "key", inBrackets: path.findLast(isCollection)?.flow === true });
          if (why !== null) throw new Error(`${at(node)}${why}`);
        },
      });
      const { value, read } = documentValue(doc, at);
      for (const [node, held] of read) nodes.set(held, node);
      if (value !== null) collect(value, found, at(doc.contents));
    }
  } catch (error) {
    throw new Error(`${label}: ${error.message}`, { cause: error });
  }
  return { found, nodes };
}

/**
 * The objects that `text`, a manifest, holds, in its order.
 *
 * @param {string} text
 * @param {string} label what a refusal calls the manifest
 * @returns {object[]}
 */
export const manifestObjects = (text, label) => readManifest(text, label).found.map(({ object }) => object);

/** The objects of a manifest, each apart from the others: an alias gives several of them one value. */
const apart = (objects) => JSON.parse(JSON.stringify(objects));

/**
 * `text`, a manifest, with one annotation more on the pods that one of its objects
 * makes: in the metadata of that object's pod template, beneath a comment.
 *
 * The text is its operator's, so the annotation is put in, and the rest stays as it
 * is. What comes of it is read as `text` is, and has to hold the same objects but for
 * the annotation. So it is null where that metadata is another object's too, or is not
 * written out there, as where an alias or a merge gives it.
 *
 * @param {string} text which `manifestObjects` has read
 * @param {number} index which of the objects it gave it is
 * @param {{name: string, value: string, comment: string}} annotation
 * @returns {string | null}
 */
export function annotatedPods(text, index, { name, value, comment }) {
  const { found, nodes } = readManifest(text, "");
  const pairIn = (node, key) => (isMap(node) ? node.items.find((pair) => pair.key.value === key) : undefined);
  const metadata = ["spec", "template", "metadata"].reduce((pair, key) => pairIn(pair?.value, key), { value: nodes.get(found[index].written) });
  const annotations = pairIn(metadata?.value, "annotations");
  const { key, value: into } = annotations ?? metadata ?? {};
  // A key with nothing beneath it yet has an empty scalar. What comes of any other is refused below.
  const isBare = isScalar(into);
  if (!isMap(into) && !isBare) return null;

  const said = JSON.stringify(value);
  const [start] = isBare ? key.range : into.range;
  const indent = text.slice(text.lastIndexOf("\n", start) + 1, start) + (isBare ? "  " : "");
  const lines = [`# ${comment}`, `${name}: ${said}`];
  const [place, added] = into.flow
    ? [start + 1, `${annotations ? `"${name}": ${said}` : `"annotations": {"${name}": ${said}}`}${into.items.length > 0 ? ", " : ""}`]
    : [text.indexOf("\n", key.range[1]) + 1, (annotations ? lines : ["annotations:", ...lines.map((line) => `  ${line}`)]).map((line) => `${indent}${line}\n`).join("")];

  const meant = apart(found.map(({ object }) => object));
  const its = meant[index].spec.template.metadata;
  its.annotations = { ...its.annotations, [name]: value };
  const annotated = text.slice(0, place) + added + text.slice(place);
  try {
    return isDeepStrictEqual(apart(manifestObjects(annotated, "")), meant) ? annotated : null;
  } catch {
    // What is put in there is no YAML, or a merge has its key.
    return null;
  }
}
