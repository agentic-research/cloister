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
import { manifestObjects } from "../../lib/cluster/manifest-objects.mjs";
import { READS, probesOf } from "../fixtures/kubectl-reads.mjs";
import { bundle, declared, lowered, to } from "../fixtures/kubernetes-cluster.mjs";

/** Read `text` as the manifest a refusal calls "m". */
const read = (text) => manifestObjects(text, "m");
const refuses = (text, message) => assert.throws(() => read(text), new Error(`m: ${message}`));

const tagged = (line) => `line ${line}: a tag such as !!int is not read here. Write the value without it, or text in quotes`;
const ALIAS = (line) => `line ${line}: what starts with "*" is an alias, and no anchor before it has its name. Write text in quotes`;
const KEY = "line 6: a key is read here where it is text, a whole number or a boolean. Write this one in quotes";
const twice = (line, key) => `line ${line}: the key "${key}" is written twice`;
const breaks = (code, line = 5) => `line ${line}: the character U+${code} ends a line for kubectl, and none here. End the line with a line feed, or write the character as "\\u${code}" in double quotes`;
const ANCHOR = `line 5: an anchor's name is read here where it has letters, digits, "-" and "_" alone`;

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
  "a merge key with its tag": tagged(9),
  "a key written twice": twice(7, "a"),
  "a number for a key, written two ways": twice(7, "8080"),
  "a document after one that ends": 'line 7: a document begins after "..." with no "---", and kubectl does not apply it',
  "lines that end in CR": breaks("000D", 1),
  "CR in a line": breaks("000D"),
  "CR in a comment": breaks("000D"),
  "CR in quotes": breaks("000D"),
  "an anchor with a colon in it": ANCHOR,
  "an anchor with a question mark in it": ANCHOR,
  "a block of blank lines that gives its indentation":
    "line 5: a block of text whose header gives its indentation is not read here where it ends in a line of spaces. Take the spaces out",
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

test("each document, and each item of a list, says what it is, or is refused", () => {
  const typed = "every document, and every item of a list, must be a Kubernetes object with an apiVersion and a kind";
  const list = (kind, ...items) => JSON.stringify({ apiVersion: "v1", kind, items });
  for (const text of [
    "5", "- a", "just: text", "kind: ConfigMap", "apiVersion: v1", "apiVersion: v1\nkind: 5", 'apiVersion: ""\nkind: ConfigMap',
    // A List gives its items no kind, and an item that states one part states both.
    list("List", { metadata: { name: "a" } }), list("ConfigMapList", { kind: "ConfigMap" }), list("ConfigMapList", { apiVersion: "v1" }),
    list("ConfigMapList", null), list("ConfigMapList", "a"), list("ConfigMapList", []),
  ]) refuses(text, typed);
  refuses("apiVersion: v1\nkind: List", "a List with no items");
  for (const items of ["null", "a", "{b: 1}"]) {
    refuses(`apiVersion: v1\nkind: ConfigMap\nitems: ${items}`, "a ConfigMap whose `items` is no list, and kubectl takes any document with `items` for one");
  }
  // One that lists nothing stands for nothing, the object that holds it included.
  assert.deepEqual(read(list("ConfigMap")), []);
  assert.deepEqual(read(""), []);
});

test("an alias, a merge or a key that kubectl refuses, or takes as it happens, is refused by its line", () => {
  refuses("a: *x", ALIAS(1));
  refuses("a: 1\nb: &x [1, *x]", "line 2: an alias is of what holds it");
  refuses("a: &x\n  <<: *x", "line 2: an alias is of what holds it");
  for (const source of ["5", "~", "[5]", "[[{a: 1}]]"]) refuses(`a: 1\nb:\n  <<: ${source}`, `line 3: "<<" merges a mapping, or a list of them`);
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
  assert.throws(() => pods("{hostNetwork: yes}"), /^Error: bundle "web" manifest web\.yaml: Deployment "beside" [^.]*hostNetwork/);
  assert.throws(
    () => pods('{containers: [{<<: {env: [{name: SHOP_URL, value: "http://shop.shop:8080"}]}, name: app}]}'),
    /^Error: bundle "web" manifest web\.yaml: container "app" env SHOP_URL names shop\.shop:8080 \(bundle "shop"\), but cluster\.toml declares no connection from "web" to "shop"/,
  );
  const { images } = pods("{hostNetwork: no, containers: [{name: app, image: example.com/beside:1}]}");
  assert.deepEqual(images.find((of) => of.bundle === "web").images.at(-1), { workload: 'Deployment "beside"', container: "app", image: "example.com/beside:1" });
});
