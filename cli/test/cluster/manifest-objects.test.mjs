// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cluster k8s reads a manifest as kubectl does (ADR-0070 §2). What kubectl reads
// is recorded in cli/test/fixtures/kubectl-reads.mjs, and CI's kind job asks its
// own kubectl again (dev/kubectl-reads.mjs).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { readImports } from "../../../lint/lib/script-imports.mjs";
import { trackedScripts } from "../../../lint/lib/scripts.mjs";
import { annotatedPods, manifestObjects } from "../../lib/cluster/manifest-objects.mjs";
import { generated } from "../fixtures/generated-manifests.mjs";
import { READS, probesOf } from "../fixtures/kubectl-reads.mjs";
import { bundle, declared, held, lowered, to } from "../fixtures/kubernetes-cluster.mjs";

/** Read `text` as the manifest a refusal calls "m". */
const read = (text) => manifestObjects(text, "m");
const refuses = (text, message) => assert.throws(() => read(text), new Error(`m: ${message}`));

const tagged = (line) => `line ${line}: a tag such as !!int is not read here. Write the value without it, or text in quotes`;
const ALIAS = (line) => `line ${line}: what starts with "*" is an alias, and no anchor before it has its name. Write text in quotes`;
const KEY = "line 6: a key is read here where it is text, a whole number or a boolean. Write this one in quotes";
const twice = (line, key) => `line ${line}: the key "${key}" is written twice`;
const breaks = (code, line = 5) => `line ${line}: the character U+${code} ends a line for kubectl, and none here. End the line with a line feed, or write the character as "\\u${code}" in double quotes`;
const ANCHOR = `line 5: an anchor's name is read here where it has letters, digits, "-" and "_" alone`;
const before = (what) => `line 5: ${what} right before a bracket or a comma is not read here. Write a space after it`;
const BEGINS = 'line 5: text that begins with "?" or ":" is not read here inside brackets. Write it in quotes';
const INDENT = "line 5: text in quotes is read here where each line it goes on to is indented past what holds it. Indent them";
const SPACES = "line 5: a block of text whose header gives its indentation is not read here where it ends in a line of spaces. Take the spaces out";
const NO_TEXT = 'line 6: "!" is before "<<", which kubectl merges all the same. Take the "!" out';

/** What kubectl reads and cloister refuses, by what each manifest is about. */
const REFUSED = {
  'the value !!int "8080"': tagged(5),
  "the value !!int 8080": tagged(5),
  'the value !!bool "yes"': tagged(5),
  "the value !!bool yes": tagged(5),
  "the value !!bool true": tagged(5),
  "the value !!float 3": tagged(5),
  "the value !!null ''": tagged(5),
  "the value !!binary aGk=": tagged(5),
  "the value !!timestamp 2001-12-14": tagged(5),
  "the value !!merge <<": tagged(5),
  "the value {a:}": before("a colon"),
  "the value [a:, b]": before("a colon"),
  "the value {?a}": BEGINS,
  "the value [?a : b]": BEGINS,
  "the value [!t :a]": BEGINS,
  "the value [!!str, a]": before("a tag"),
  "the value [![a], ]": before("a tag"),
  'the value {"a":!t, b}': before("a tag"),
  'the value "a\nb"': "line 5, column 10: YAML parse error MISSING_CHAR",
  "the value 'a''\n#b'": INDENT,
  'the value "a\\"\n#b"': INDENT,
  'the value "a\\\n\n  b"': "line 5: a blank line after a line that ends in a backslash is not read here. Write it as \\n",
  "the value |1\n  a\n  ": SPACES,
  "the value >1-\n  a\n  ": SPACES,
  "the key 1.0": KEY,
  "the key 1.50": KEY,
  "the key 1e3": KEY,
  "the key .inf": KEY,
  "the key .NaN": KEY,
  "the key +.Inf": KEY,
  "the key -.INF": KEY,
  "the key 9007199254740993": KEY,
  "the key 18446744073709551616": KEY,
  "a key, then a merge that gives it":
    'line 10: "<<" merges a value for "b", which is written before it. kubectl takes the merged one, and YAML the written one. Write "<<" first',
  "two merges": 'line 10: "<<" is written twice. Write it once, with a list of what it merges',
  "a merge key with ! before it": NO_TEXT,
  "a merge key in quotes, with ! before it": NO_TEXT,
  "a merge key with its tag": tagged(9),
  "a key written twice": twice(7, "a"),
  "a number for a key, written two ways": twice(7, "8080"),
  "a start with a comment right after it":
    'line 7: a line that begins with "---" is read here where a space or nothing follows. Write a space before a comment, and text in quotes',
  "a document after one that ends": 'line 7: a document begins after "..." with no "---", and kubectl does not apply it',
  "a byte order mark before a later line": "line 7: a byte order mark is read here at the start of the file alone. Take this one out",
  "lines that end in CR": breaks("000D", 1),
  "CR in a line": breaks("000D"),
  "CR in a comment": breaks("000D"),
  "CR in quotes": breaks("000D"),
  "an anchor with a colon in it": ANCHOR,
  "an anchor with a question mark in it": ANCHOR,
  "a block of blank lines that gives its indentation": SPACES,
  "JSON with a key written twice": twice(1, "probe"),
  "JSON, then more of it": "line 2, column 1: YAML parse error UNEXPECTED_TOKEN",
  "NEL in a comment": breaks("0085"),
  "LS in a comment": breaks("2028"),
  "PS in a comment": breaks("2029"),
  "NEL in quotes": breaks("0085"),
  "LS in quotes": breaks("2028"),
};

test("a manifest is read as kubectl reads it, or refused, by its line where one is at fault", () => {
  const refused = {};
  for (const { what, text, read: recorded } of READS) {
    let objects;
    try {
      objects = read(text);
    } catch (error) {
      refused[what] = error.message;
      continue;
    }
    assert.deepEqual(probesOf(objects), recorded, what);
  }
  assert.deepEqual(refused, Object.fromEntries(Object.entries(REFUSED).map(([what, message]) => [what, `m: ${message}`])));
  assert.equal(new Set(READS.map(({ what }) => what)).size, READS.length, "each manifest is recorded once");
});

test("the manifests made by chance meet each of those refusals, and are read by the hundred", () => {
  // CI's kind job asks kubectl about the ones that are read.
  const words = (message) => message.replaceAll(/"[^"]*"/g, '"…"').replaceAll(/U\+[0-9A-F]+/g, "U+…").replaceAll(/[0-9]+/g, "N");
  const met = new Set();
  for (const kind of ["numbers", "keys", "characters", "words", "lines", "brackets", "quotes", "blocks", "merges", "streams", "lists"]) {
    let readable = 0;
    for (const text of generated(1, { [kind]: 2_000 })) {
      try {
        read(text);
        readable += 1;
      } catch (error) {
        met.add(words(error.message.replace(/^m: /, "")));
      }
    }
    assert.ok(readable > 200, `${readable} of 2000 made of ${kind} are read`);
  }
  assert.deepEqual([...new Set(Object.values(REFUSED).map(words))].filter((refusal) => !met.has(refusal)), []);
});

test("each document, and each item of a list, says what it is, or is refused", () => {
  const typed = "line 1: every document, and every item of a list, must be a Kubernetes object with an apiVersion and a kind";
  const list = (kind, ...items) => JSON.stringify({ apiVersion: "v1", kind, items });
  for (const text of [
    "5", "- a", "just: text", "kind: ConfigMap", "apiVersion: v1", "apiVersion: v1\nkind: 5", 'apiVersion: ""\nkind: ConfigMap',
    // A List gives its items no kind, and an item that states one part states both.
    list("List", { metadata: { name: "a" } }), list("ConfigMapList", { kind: "ConfigMap" }), list("ConfigMapList", { apiVersion: "v1" }),
    list("ConfigMapList", null), list("ConfigMapList", "a"), list("ConfigMapList", []),
  ]) refuses(text, typed);
  refuses("---\napiVersion: v1\nkind: ConfigMap\n---\n\nkind: ConfigMap", typed.replace("line 1", "line 6"));
  refuses("# c\napiVersion: v1\nkind: List", "line 2: a List with no items");
  for (const items of ["null", "a", "{b: 1}"]) {
    refuses(`apiVersion: v1\nkind: ConfigMap\nitems: ${items}`, "line 1: a ConfigMap whose `items` is no list, and kubectl takes any document with `items` for one");
  }
  for (const item of [{ apiVersion: "v1", kind: "List", items: [] }, { items: [] }, { apiVersion: "v1", kind: "ConfigMap", items: null }]) {
    refuses(list("ConfigMapList", item), "line 1: an item of this list is a list itself, and kubectl applies none of what that one lists. Write its items in this one");
  }
  // One that lists nothing stands for nothing, the object that holds it included.
  assert.deepEqual(read(list("ConfigMap")), []);
  assert.deepEqual(read(""), []);
});

test("an alias, a merge or a key that kubectl refuses, or takes as it happens, is refused by its line", () => {
  refuses("a: *x", ALIAS(1));
  refuses("a: [!t]", before("a tag").replace("line 5", "line 1"));
  refuses("a: 1\nb: &x [1, *x]", "line 2: an alias is of what holds it");
  refuses("a: &x\n  <<: *x", "line 2: an alias is of what holds it");
  for (const source of [": 5", ": ~", ": [5]", ":\n  - [{a: 1}]"]) refuses(`a: 1\nb:\n  <<${source}`, `line 3: "<<" merges a mapping, or a list of them`);
  refuses("a: 1\nb: {<<}", `line 2: "<<" merges a mapping, or a list of them`);
  for (const key of ["~", "? [a]\n", "? {a: 1}\n", "&x .5"]) refuses(`${key}: 1`, KEY.replace("line 6", "line 1"));
  // Two keys of a mapping to kubectl, which writes it as JSON, and so gives one's value or the other's.
  const either = (line, name) => `line ${line}: the keys "${name}" and ${name} are one to JSON, and kubectl takes either. Write one of them`;
  refuses('yes: 1\n"true": 2', either(2, "true"));
  refuses('"8080": 1\n8080: 2', either(2, "8080"));
  refuses('a: &x {yes: 1}\nb:\n  <<: *x\n  "true": 2', either(4, "true"));
  refuses('a: &x {yes: 1}\nb:\n  "true": 2\n  <<: *x', either(4, "true"));
  refuses('a: &x {yes: 1}\nb: &y {"true": 2}\nc:\n  <<: [*x, *y]', either(4, "true"));
});

test("a refusal repeats no value of the manifest, which may be a Secret's", () => {
  const refusesValue = (value, message) => refuses(`apiVersion: v1\nkind: Secret\nstringData:\n  key: ${value}\n`, message);
  for (const [value, column, code] of [
    ["not-a-secret: x", 8, "BLOCK_AS_IMPLICIT_KEY"], ['"\\Unotasecret"', 9, "BAD_DQ_ESCAPE"], ["|not-a-secret", 9, "UNEXPECTED_TOKEN"],
    ["!not!a-secret", 8, "TAG_RESOLVE_FAILED"], ["@not-a-secret", 8, "BAD_SCALAR_START"], ["[a] not-a-secret", 12, "UNEXPECTED_TOKEN"],
  ]) refusesValue(value, `line 4, column ${column}: YAML parse error ${code}`);
  refusesValue("*not-a-secret", ALIAS(4));
  refusesValue("!!not-a-secret", tagged(4));
});

test("a directive is refused, since kubectl reads none of what is written after a document's end", () => {
  const DIRECTIVE = "line 5: a directive such as %TAG is before this document, and kubectl reads none";
  for (const directive of ["%TAG !! tag:example.com,2000:", "%TAG !x! tag:example.com,2000:", "%YAML 1.1"]) {
    refuses(`{apiVersion: v1, kind: Secret}\n...\n${directive}\n---\n{apiVersion: v1, kind: Secret}\n`, DIRECTIVE);
  }
});

test("a key named __proto__ is a key as any other is", () => {
  const [{ data }] = read("apiVersion: v1\nkind: ConfigMap\none: &one {__proto__: {a: 1}}\ndata:\n  <<: *one\n");
  assert.deepEqual(Object.entries(data), [["__proto__", { a: 1 }]]);
  assert.equal(Object.getPrototypeOf(data), Object.prototype);
});

/** The start of a manifest whose Deployment has the template that follows. */
const TEMPLATE = "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: gw}\nspec:\n  template:\n";
const LABELLED = "    metadata:\n      labels: {app: gw}\n";
/** Each way to write the metadata of a pod, by whether an annotation can be put in there: it is written out in its place, or comes from somewhere else. */
const WRITTEN = {
  "labels alone": TEMPLATE + LABELLED,
  "an annotation first": `${TEMPLATE}    metadata:\n      annotations:\n        a: b # why\n      labels: {app: gw}\n`,
  "annotations last, beneath a comment": `${TEMPLATE}${LABELLED}      annotations:\n\n        # Theirs.\n        a: b\n`,
  "annotations of nothing": `${TEMPLATE}    metadata:\n      annotations: # none yet\n      labels: {app: gw}\n`,
  "brackets": `${TEMPLATE}    metadata: {labels: {app: gw}}\n`,
  "annotations in brackets": `${TEMPLATE}    metadata: {annotations: {"a": "b"}}\n`,
  "no annotations in brackets": `${TEMPLATE}    metadata:\n      annotations: {}\n`,
  "keys in quotes": `${TEMPLATE.replace("template", '"template"')}    'metadata':\n      "annotations": {a: b}\n`,
  "an anchor that nothing names": `${TEMPLATE}    metadata: &m\n      labels: {app: gw}\n`,
  "a merge of something else": `${TEMPLATE}    metadata:\n      <<: {finalizers: [x]}\n      labels: {app: gw}\n`,
  "a document among others": `---\napiVersion: v1\nkind: Service\nmetadata: {name: gw}\n---\n${TEMPLATE}${LABELLED}`,
  "an item of a list": "apiVersion: apps/v1\nkind: DeploymentList\nitems:\n- metadata: {name: gw}\n  spec:\n    template:\n      metadata:\n        labels: {app: gw}\n",
  "JSON": JSON.stringify({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "gw" }, spec: { template: { metadata: { labels: { app: "gw" } } } } }, null, 2),
  "JSON, with nothing said of the pod": JSON.stringify({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "gw" }, spec: { template: { metadata: {} } } }),
  "lines that end as Windows has them": `${TEMPLATE}${LABELLED}`.replaceAll("\n", "\r\n"),
};
const ELSEWHERE = {
  "an alias of the template": `${TEMPLATE.replace("spec:\n  template:\n", "x: &t\n  metadata: {labels: {app: gw}}\nspec:\n  template: *t\n")}`,
  "metadata that another object has": "apiVersion: v1\nkind: List\nitems:\n" + ["&m {labels: {app: gw}}", "*m"].map((metadata, i) =>
    `- {apiVersion: apps/v1, kind: Deployment, metadata: {name: ${i === 0 ? "gw" : "other"}}, spec: {template: {metadata: ${metadata}}}}\n`).join(""),
  "a merge that gives annotations": `${TEMPLATE}    metadata:\n      <<: {annotations: {a: b}}\n      labels: {app: gw}\n`,
  "a merge that gives the template": `${TEMPLATE.replace("  template:\n", "  <<: {template: {metadata: {labels: {app: gw}}}}\n")}`,
  "no metadata": `${TEMPLATE}    spec: {}\n`,
  "annotations that are a null": `${TEMPLATE}    metadata:\n      annotations: ~\n`,
  "annotations that are text": `${TEMPLATE}    metadata:\n      annotations: ""\n`,
};

test("an annotation is put into a manifest where the pod's metadata is written out, and nothing else of it changes, or it is not put in", () => {
  const annotation = { name: "example.com/digest", value: "sha256:ab", comment: "What it reads." };
  const at = (text) => manifestObjects(text, "m").findIndex(({ kind, metadata }) => kind === "Deployment" && metadata.name === "gw");
  for (const [what, text] of Object.entries(WRITTEN)) {
    const copy = annotatedPods(text, at(text), annotation);
    const meant = structuredClone(manifestObjects(text, "m"));
    const { metadata } = meant[at(text)].spec.template;
    metadata.annotations = { ...metadata.annotations, "example.com/digest": "sha256:ab" };
    assert.deepEqual(manifestObjects(copy, "m"), meant, what);
    // It is one piece of text more, in one place.
    const added = copy.length - text.length;
    const from = [...copy].findIndex((ch, i) => ch !== text[i]);
    const before = Array.from({ length: from + 1 }, (_, i) => i).filter((i) => copy.slice(0, i) + copy.slice(i + added) === text);
    assert.ok(before.length > 0, what);
    // kubectl takes a manifest in JSON too, which has no comment, and no comma after the last.
    if (text.startsWith("{")) assert.deepEqual([JSON.parse(copy)], meant, what);
  }
  for (const [what, text] of Object.entries(ELSEWHERE)) {
    assert.ok(at(text) >= 0, what);
    assert.equal(annotatedPods(text, at(text), annotation), null, what);
  }
  // A comment says it beneath the key, so one of its operator's stays above what it is about.
  assert.equal(annotatedPods(WRITTEN["annotations last, beneath a comment"], 0, annotation), `${TEMPLATE}${LABELLED}      annotations:
        # What it reads.
        example.com/digest: "sha256:ab"

        # Theirs.
        a: b
`);
});

test("a manifest is read in one place: each other script of the CLI's that loads the YAML package writes YAML", () => {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  const loads = trackedScripts(root).filter((file) => /^(bin|cli)\//.test(file) && !file.startsWith("cli/test/")).filter((file) => {
    const text = readFileSync(`${root}/${file}`, "utf8");
    return text.includes("yaml") && readImports(file, text).specifiers.includes("yaml");
  });
  assert.deepEqual(loads, ["cli/lib/cluster/compose-file.mjs", "cli/lib/cluster/manifest-objects.mjs", "cli/lib/yaml-text.mjs"]);
});

test("cluster k8s checks what is read so: what a list holds, what a merge gives, and a word for a boolean", async () => {
  const { cluster, manifests } = await declared([bundle("web"), bundle("shop")], [to("shop", "web")]);
  const withList = (kind, item) => lowered({ cluster, manifests: { ...manifests, web: `${manifests.web}---\n${kind}\nitems:\n- metadata: {name: beside}\n  spec: ${item}\n` } });
  const policies = (spec) => withList("apiVersion: networking.k8s.io/v1\nkind: NetworkPolicyList", spec);
  const pods = (spec) => withList("apiVersion: apps/v1\nkind: DeploymentList", `{template: {spec: ${spec}}}`);
  assert.throws(() => policies("{podSelector: {}, ingress: [{}]}"), /^Error: bundle "web" manifest web\.yaml: NetworkPolicy "beside" admits every source at every port, and cluster\.toml says who calls "web"/);
  assert.throws(() => pods("{hostNetwork: yes}"), /\n  bundle "web" manifest web\.yaml: Deployment "beside" asks for its node's network \(hostNetwork true\)\n/);
  assert.throws(
    () => pods('{containers: [{<<: {env: [{name: SHOP_URL, value: "http://shop.shop:8080"}]}, name: app}]}'),
    /^Error: bundle "web" manifest web\.yaml: container "app" env SHOP_URL names shop\.shop:8080 \(bundle "shop"\), but cluster\.toml declares no connection from "web" to "shop"/,
  );
  const { images } = pods(`{hostNetwork: no, automountServiceAccountToken: no, containers: [{name: app, image: example.com/beside:1, securityContext: ${JSON.stringify(held())}}]}`);
  assert.deepEqual(images.find((of) => of.bundle === "web").images.at(-1), { where: 'Deployment "beside" container "app" runs', image: "example.com/beside:1" });
});
