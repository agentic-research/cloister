// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What kubectl 1.37.4 read of each manifest here, on 2026-12-30. Each was given
// to `kubectl create --dry-run=client --validate=false -o json`, which prints
// the objects it has read. A manifest that kubectl refuses is not here: nothing
// is applied of one, so it does not matter what else reads it as. Nor is one that
// it reads as it happens: of a mapping with the keys `yes` and "true", which are
// one key in JSON, it gave the one's value and then the other's.
//
// cli/test/cluster/manifest-objects.test.mjs holds `cluster k8s`'s reading to
// this, and dev/kubectl-reads.mjs asks the kubectl CI runs again.

/** An object, up to what each manifest is about. */
const HEAD = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: probe\n";
const SECOND = HEAD.replace("name: probe", "name: second");

/** A value as a manifest writes it, and what kubectl read. */
const VALUES = [
  ["true", true], ["True", true], ["TRUE", true], ["tRue", "tRue"], ["false", false], ["False", false], ["yes", true],
  ["Yes", true], ["YES", true], ["yEs", "yEs"], ["no", false], ["No", false], ["NO", false], ["on", true],
  ["On", true], ["ON", true], ["off", false], ["Off", false], ["OFF", false], ["y", true], ["Y", true], ["n", false],
  ["N", false], ["~", null], ["null", null], ["Null", null], ["NULL", null], ["0", 0], ["1", 1], ["-0", 0], ["010", 8],
  ["0644", 420], ["0o17", 15], ["0O17", 15], ["0x1F90", 8080], ["0X1F", 31], ["0x_1F", 31], ["0b11", 3], ["0B11", 3],
  ["-0b11", -3], ["1_000", 1000], ["8_080", 8080], ["1__0", 10], ["_1", "_1"], ["1_", 1], ["+5", 5], ["-5", -5],
  ["+0x10", 16], ["08", 8], ["09", 9], ["0_7", 7], ["00", 0], ["007", 7], ["1e3", 1000], ["1E3", 1000], ["1e_3", 1000],
  ["1.0", 1], ["1.", 1], [".5", 0.5], ["+.5", 0.5], ["-.5", -0.5], ["1.5e3", 1500], ["1.5E+3", 1500], [".", "."],
  ["..", ".."], ["inf", "inf"], ["NaN", "NaN"], ["Infinity", "Infinity"], ["0x1p4", "0x1p4"], ["0x1.8p1", "0x1.8p1"],
  ["1_0.5", 10.5], ["0.0", 0], ["1:20", "1:20"], ["22:22", "22:22"], ["1:20.5", "1:20.5"], ["190:20:30", "190:20:30"],
  ["2001-12-14", "2001-12-14"], ["2001-12-14T21:59:43Z", "2001-12-14T21:59:43Z"],
  ["2001-12-14t21:59:43.10-05:00", "2001-12-14t21:59:43.10-05:00"], ["12:30:45", "12:30:45"],
  ["9007199254740991", 9007199254740991], ["9007199254740993", 9007199254740993],
  ["18446744073709551615", 18446744073709552000], ["18446744073709551616", 18446744073709552000],
  ["123456789012345678901234567890", 1.2345678901234568e+29], ["1e400", "1e400"], ["=", "="], ["<<", "<<"],
  ["8080", 8080], ["", null], ["\"yes\"", "yes"], ["'yes'", "yes"], ["!!str 8080", "8080"], ["!!str yes", "yes"],
  ["!!int \"8080\"", 8080], ["!!int 8080", 8080], ["!!bool \"yes\"", true], ["!!bool yes", true],
  ["!!bool true", true], ["!!float 3", 3], ["!!null ''", null], ["!!binary aGk=", "hi"], ["!foo bar", "bar"],
  ["!<tag:yaml.org,2002:str> 5", "5"], ["! 5", "5"], ["!!timestamp 2001-12-14", "2001-12-14"], ["!!merge <<", "<<"],
  ["2001-12-14 21:59:43", "2001-12-14 21:59:43"], ["2001-12-14 21:59:43 +1", "2001-12-14 21:59:43 +1"],
  ["8080 # comment", 8080], ["a\n  b", "a b"], ["|\n  a\n  b", "a\nb\n"], [">\n  a\n  b", "a b\n"],
  ["[1, yes, 0x10]", [1, true, 16]], ["{yes: no}", { "true": false }], ["!!set {a, b}", { "a": null, "b": null }],
  ["!!omap [a: 1]", [{ "a": 1 }]], ["!!seq [1]", [1]], ["!!map {a: 1}", { "a": 1 }], ["1 2", "1 2"], ["0x", "0x"],
  ["0b", "0b"], ["0o", "0o"], ["+", "+"], ["0xg", "0xg"], ["1e", "1e"], ["0.", 0], ["0_", 0], ["1,000", "1,000"],
  ["\"\\x41\"", "A"], ["a #b", "a"], ["a#b", "a#b"], ["'it''s'", "it's"], ["&x 5", 5],
  // Numbers at the edges of what Go reads as one.
  ["-0644", -420], ["+0644", 420], ["-0o17", -15], ["0_644", 420], ["0b2", "0b2"], ["0o8", "0o8"],
  ["0123456789", 123456789], ["0xFFFFFFFFFFFFFFFF", 0xffffffffffffffff], ["0x10000000000000000", "0x10000000000000000"],
  ["-0x8000000000000000", -0x8000000000000000], ["-0x8000000000000001", "-0x8000000000000001"],
  ["01777777777777777777777", 0o1777777777777777777777], ["02000000000000000000000", 2e21], ["1e-400", 0],
  ["12e03", 12000], ["1.10", 1.1], ["1.0.0", "1.0.0"], ["1-2", "1-2"], [".e3", ".e3"], ["1.5_0", 1.5], ["1._5", 1.5],
  ["+_5", 5], ["-._5", -0.5], [".5_0", 0.5], [".5e1_0", 5e9], ["._5", "._5"], [".5__0", ".5__0"],
  [".5_", ".5_"],
  // Texts over several lines, and what a list or a mapping written on one may hold.
  ["|-\n  a\n  b\n", "a\nb"], ["|+\n  a\n", "a\n\n"], ["|2\n    a\n   b", "  a\n b\n"], ["|\n  a  \n  \tb", "a  \n\tb\n"],
  [">-\n  a\n  b\n\n  c", "a b\nc"], [">\n  a\n    b\n  c", "a\n  b\nc\n"], ["a\n\n  b", "a\nb"], ["'a\n\n  b'", "a\nb"],
  ["\"a\n  b\"", "a b"], ["\"a\\\n  b\"", "ab"], ["\"\\t\\0\\e\\u00e9\\U0001F600\"", "\t\u0000\u001b\u00e9\u{1f600}"],
  ["\"\\N\\_\\L\\P\"", "\u0085\u00a0\u2028\u2029"], ["[a, b, ]", ["a", "b"]], ["{a: 1, }", { a: 1 }], ["[a: 1, b]", [{ a: 1 }, "b"]],
  ["0b-1", -1], ["0b+11", 3], ["0b_-01", -1], ["0B-1", "0B-1"], ["-0b-1", "-0b-1"], ["0o-7", "0o-7"], ["0x-1", "0x-1"],
  ["{a: , b: 1}", { a: null, b: 1 }], ["{a:}", { "a:": null }], ["[a:, b]", ["a:", "b"]], ["{\"a\":}", { a: null }], ["{\"a\":b}", { a: "b" }],
  ["?a", "?a"], ["[\"?a\"]", ["?a"]], ["{? a}", { a: null }], ["{?a}", { a: null }], ["[?a : b]", [{ a: "b" }]],
  ["[!t a, b]", ["a", "b"]], ["[!!str , a]", ["", "a"]], ["[!!str, a]", ["a"]], ["[[!t], a]", [["a"]]], ["[![a], ]", [""]], ["{\"a\":!t, b}", { a: "b" }], ["[!t :a]", [{ "": "a" }]],
  ["{!!str : a}", { "": "a" }], ["! <<", "<<"],
  ["\"a\nb\"", "a b"], ["'a''\n#b'", "a' #b"], ["\"a\\\"\n#b\"", "a\" #b"], ["\"a\\\\\n b\"", "a\\ b"],
  ["\"a\\\\\n\n  b\"", "a\\\nb"], ["\"a\\\n\n  b\"", "a\nb"], ["|1-\n  a\n\n", " a"], ["|1\n  a\n ", " a\n"], ["|1\n  a\n  ", " a\n \n"], [">1-\n  a\n  ", " a\n "],
  ["{a}", { a: null }], ["\n  - - a\n    - b\n  - c: 1\n    d: 2", [["a", "b"], { c: 1, d: 2 }]],
];

/** A mapping's key as a manifest writes it, and what kubectl read. */
const KEYS = [
  ["yes", "true"], ["on", "true"], ["y", "true"], ["no", "false"], ["true", "true"], ["8080", "8080"], ["0x10", "16"],
  ["010", "8"], ["1.0", "1"], ["1.50", "1.5"], ["1e3", "1000"], ["-0", "0"], ["\"<<\"", "<<"], ["'yes'", "yes"],
  ["!!str yes", "yes"], ["2001-12-14", "2001-12-14"], ["1:20", "1:20"], [".inf", ".inf"], ["1_000", "1000"],
  ["9007199254740993", "9007199254740993"], ["18446744073709551616", "1.8446744e+19"], ["=", "="],
  ["? a\n  ", "a"], ["&k a", "a"], ["0644", "420"], ["0x_1F", "31"], ["-5", "-5"], [".NaN", ".nan"], ["+.Inf", ".inf"], ["-.INF", "-.inf"],
  ["0b-1", "-1"],
];

const BASE = `${HEAD}probe:\n  one: &one {a: 1, b: 2}\n  two: &two {b: 3, c: 4}\n`;
const ONE = { a: 1, b: 2 };
const TWO = { b: 3, c: 4 };
const JSON_OBJECT = { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "probe" }, probe: 1 };
const JSON_SECOND = { ...JSON_OBJECT, metadata: { name: "second" }, probe: 2 };
/** A list of `kind`, whose items are `items`. */
const listed = (apiVersion, kind, ...items) => JSON.stringify({ apiVersion, kind, items });
const item = (name, probe, typed = {}) => ({ ...typed, metadata: { name }, probe });
const CONFIG_MAP = { apiVersion: "v1", kind: "ConfigMap" };
const POLICY = { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy" };

/** What a whole manifest is about, its text, and each object kubectl read: its kind, its name and its `probe`. */
const MANIFESTS = [
  ["a merge, then a key it gives", `${BASE}  three:\n    <<: *one\n    b: 9\n`, [["ConfigMap", "probe", { one: ONE, two: TWO, three: { a: 1, b: 9 } }]]],
  ["a key, then a merge that gives it", `${BASE}  three:\n    b: 9\n    <<: *one\n`, [["ConfigMap", "probe", { one: ONE, two: TWO, three: { a: 1, b: 2 } }]]],
  ["a key, then a merge that does not give it", `${BASE}  three:\n    z: 9\n    <<: *one\n`, [["ConfigMap", "probe", { one: ONE, two: TWO, three: { a: 1, b: 2, z: 9 } }]]],
  ["a merge of a list", `${BASE}  three:\n    <<: [*one, *two]\n`, [["ConfigMap", "probe", { one: ONE, two: TWO, three: { a: 1, b: 2, c: 4 } }]]],
  ["a merge of a list the other way", `${BASE}  three:\n    <<: [*two, *one]\n`, [["ConfigMap", "probe", { one: ONE, two: TWO, three: { a: 1, b: 3, c: 4 } }]]],
  ["two merges", `${BASE}  three:\n    <<: *one\n    <<: *two\n`, [["ConfigMap", "probe", { one: ONE, two: TWO, three: { a: 1, b: 3, c: 4 } }]]],
  ["a merge of a mapping written there", `${HEAD}probe:\n  <<: {a: 1}\n  b: 2\n`, [["ConfigMap", "probe", { a: 1, b: 2 }]]],
  ["a merge of a list that holds a mapping written there", `${BASE}  three:\n    <<: [{b: 7}, *one]\n`, [["ConfigMap", "probe", { one: ONE, two: TWO, three: { a: 1, b: 7 } }]]],
  ["a merge of a mapping that merges", `${BASE}  three: &three\n    <<: *one\n    b: 5\n  four:\n    <<: *three\n`, [["ConfigMap", "probe", { one: ONE, two: TWO, three: { a: 1, b: 5 }, four: { a: 1, b: 5 } }]]],
  ["a merge of an empty list", `${HEAD}probe:\n  <<: []\n  a: 1\n`, [["ConfigMap", "probe", { a: 1 }]]],
  ["a merge in a flow mapping", `${BASE}  three: {<<: *one, b: 9}\n`, [["ConfigMap", "probe", { one: ONE, two: TWO, three: { a: 1, b: 9 } }]]],
  ["a merge in a list's mapping", `${HEAD}probe:\n  - &one {a: 1}\n  - <<: *one\n    b: 2\n`, [["ConfigMap", "probe", [{ a: 1 }, { a: 1, b: 2 }]]]],
  ["a merge at the top", `${HEAD}one: &one {probe: 5}\n<<: *one\n`, [["ConfigMap", "probe", 5]]],
  ["a merge of a key that is a boolean", `${HEAD}probe:\n  one: &one {yes: 1}\n  two:\n    <<: *one\n    on: 2\n`, [["ConfigMap", "probe", { one: { true: 1 }, two: { true: 2 } }]]],
  ["a merge key in quotes", `${BASE}  three:\n    "<<": *one\n`, [["ConfigMap", "probe", { one: ONE, two: TWO, three: { "<<": ONE } }]]],
  ["a merge key in quotes, with a tag before it", `${HEAD}probe:\n  !t "<<": {a: 1}\n`, [["ConfigMap", "probe", { "<<": { a: 1 } }]]],
  ["a merge key with ! before it", `${HEAD}probe:\n  ! <<: {a: 1}\n`, [["ConfigMap", "probe", { a: 1 }]]],
  ["a merge key in quotes, with ! before it", `${HEAD}probe:\n  ! "<<": {a: 1}\n`, [["ConfigMap", "probe", { a: 1 }]]],
  ["an alias of a merge key", `${HEAD}probe:\n  &m <<: {a: 1}\n  b: {*m : {c: 2}}\n`, [["ConfigMap", "probe", { a: 1, b: { "<<": { c: 2 } } }]]],
  ["a merge key with its tag", `${BASE}  three:\n    !!merge <<: *one\n`, [["ConfigMap", "probe", { one: ONE, two: TWO, three: ONE }]]],
  ["an alias", `${HEAD}probe:\n  one: &one {a: 1}\n  two: *one\n`, [["ConfigMap", "probe", { one: { a: 1 }, two: { a: 1 } }]]],
  ["an anchor given twice", `${HEAD}probe:\n  one: &x 1\n  two: &x 2\n  three: *x\n`, [["ConfigMap", "probe", { one: 1, two: 2, three: 2 }]]],
  ["an alias for a key", `${HEAD}probe:\n  one: &x yes\n  *x : 2\n`, [["ConfigMap", "probe", { one: true, true: 2 }]]],
  ["a key written twice", `${HEAD}probe:\n  a: 1\n  a: 2\n`, [["ConfigMap", "probe", { a: 2 }]]],
  ["a number for a key, written two ways", `${HEAD}probe:\n  8080: 1\n  0x1F90: 2\n`, [["ConfigMap", "probe", { 8080: 2 }]]],
  ["two documents", `${HEAD}probe: 1\n---\n${SECOND}probe: 2\n`, [["ConfigMap", "probe", 1], ["ConfigMap", "second", 2]]],
  ["a document of comments", `# nothing\n---\n${HEAD}probe: 1\n---\n# nothing\n`, [["ConfigMap", "probe", 1]]],
  ["a document that is null", `null\n---\n${HEAD}probe: 1\n`, [["ConfigMap", "probe", 1]]],
  ["a document with nothing in it", `---\n---\n${HEAD}probe: 1\n`, [["ConfigMap", "probe", 1]]],
  ["a document after one that ends", `${HEAD}probe: 1\n...\n${SECOND}probe: 2\n`, [["ConfigMap", "probe", 1]]],
  ["a document after one that ends, with its start", `${HEAD}probe: 1\n...\n---\n${SECOND}probe: 2\n`, [["ConfigMap", "probe", 1], ["ConfigMap", "second", 2]]],
  ["comments after a document that ends", `${HEAD}probe: 1\n...\n# nothing\n`, [["ConfigMap", "probe", 1]]],
  ["a start with a comment on its line", `--- # first\n${HEAD}probe: 1\n`, [["ConfigMap", "probe", 1]]],
  ["a start with spaces after it", `${HEAD}probe: 1\n---   \n${SECOND}probe: 2\n`, [["ConfigMap", "probe", 1], ["ConfigMap", "second", 2]]],
  ["a start with a comment right after it", `${HEAD}probe: |\n  a\n---# c\n${SECOND}probe: 2\n`, [["ConfigMap", "probe", "a\n"], ["ConfigMap", "second", 2]]],
  ["a start's text in a block of text", `${HEAD}probe: |\n  a\n  ---\n  b\n`, [["ConfigMap", "probe", "a\n---\nb\n"]]],
  ["dashes in a block of text", `${HEAD}probe: |\n  -----BEGIN CERTIFICATE-----\n`, [["ConfigMap", "probe", "-----BEGIN CERTIFICATE-----\n"]]],
  ["a byte order mark", `\ufeff${HEAD}probe: 1\n`, [["ConfigMap", "probe", 1]]],
  ["lines that end in CR and LF", `${HEAD}probe: |\n  a\n  b\n`.replaceAll("\n", "\r\n"), [["ConfigMap", "probe", "a\nb\n"]]],
  ["a byte order mark before a later line", `${HEAD}probe: 1\n---\n\ufeffprobe: 2\n${SECOND}`, [["ConfigMap", "probe", 1], ["ConfigMap", "second", 2]]],
  ["documents whose lines end in CR and LF", `${HEAD}probe: 1\n---\n${SECOND}probe: 2\n`.replaceAll("\n", "\r\n"), [["ConfigMap", "probe", 1], ["ConfigMap", "second", 2]]],
  ["lines that end in CR", `${HEAD}probe: 1\n`.replaceAll("\n", "\r"), [["ConfigMap", "probe", 1]]],
  ["CR in a line", `${HEAD}probe: a\r b\n`, [["ConfigMap", "probe", "a b"]]],
  ["CR in a comment", `${HEAD}# a\rprobe: 1\n`, [["ConfigMap", "probe", 1]]],
  ["CR in quotes", `${HEAD}probe: "a\rb"\n`, [["ConfigMap", "probe", "a b"]]],
  ["an anchor with a colon in it", `${HEAD}probe: &a:b\n`, [["ConfigMap", "probe", ":b"]]],
  ["an anchor with a question mark in it", `${HEAD}probe: &a?b\n`, [["ConfigMap", "probe", "?b"]]],
  ["an anchor with a dash in it", `${HEAD}probe:\n  one: &a-_1 b\n  two: *a-_1\n`, [["ConfigMap", "probe", { one: "b", two: "b" }]]],
  ["a block of blank lines", `${HEAD}probe: |\n  \n    \n`, [["ConfigMap", "probe", ""]]],
  ["a block of blank lines that gives its indentation", `${HEAD}probe: |1\n  \n`, [["ConfigMap", "probe", " \n"]]],
  ["a block with spaces past its indentation at its end", `${HEAD}probe: |\n  a\n    \n`, [["ConfigMap", "probe", "a\n  \n"]]],
  ["a list that is not indented", `${HEAD}probe:\n- 1\n- yes\n`, [["ConfigMap", "probe", [1, true]]]],
  ["an item with nothing in it", `${HEAD}probe:\n- \n- 1\n`, [["ConfigMap", "probe", [null, 1]]]],
  ["a key with nothing after its colon", `${HEAD}probe:\n  a:\n  b: 1\n`, [["ConfigMap", "probe", { a: null, b: 1 }]]],
  ["no space after a colon", `${HEAD}probe: {a:1, "b":1}\n`, [["ConfigMap", "probe", { "a:1": null, b: 1 }]]],
  ["a tab after a colon, and one before a comment", `${HEAD}probe:\t1\t# a\n`, [["ConfigMap", "probe", 1]]],
  ["JSON", JSON.stringify(JSON_OBJECT), [["ConfigMap", "probe", 1]]],
  ["JSON with tabs", JSON.stringify(JSON_OBJECT, null, "\t"), [["ConfigMap", "probe", 1]]],
  ["JSON with a merge key", JSON.stringify({ ...JSON_OBJECT, probe: { "<<": { a: 1 } } }), [["ConfigMap", "probe", { "<<": { a: 1 } }]]],
  ["JSON with escapes", JSON.stringify(JSON_OBJECT).replace(":1}", ':"a\\/b\\ud83d\\ude00"}'), [["ConfigMap", "probe", "a/b\u{1f600}"]]],
  ["JSON with a key written twice", JSON.stringify(JSON_OBJECT).replace(":1}", ':1,"probe":2}'), [["ConfigMap", "probe", 2]]],
  ["JSON, then more of it", `${JSON.stringify(JSON_OBJECT)}\n${JSON.stringify(JSON_SECOND)}\n`, [["ConfigMap", "probe", 1], ["ConfigMap", "second", 2]]],
  ["JSON, then a document of it", `${JSON.stringify(JSON_OBJECT)}\n---\n${JSON.stringify(JSON_SECOND)}\n`, [["ConfigMap", "probe", 1], ["ConfigMap", "second", 2]]],
  ["JSON, then YAML", `${JSON.stringify(JSON_OBJECT)}\n---\n${SECOND}probe: yes\n`, [["ConfigMap", "probe", 1], ["ConfigMap", "second", true]]],
  ["a flow mapping that is no JSON", "{apiVersion: v1, kind: ConfigMap, metadata: {name: probe}, probe: yes}\n", [["ConfigMap", "probe", true]]],
  ["NEL in a comment", `${HEAD}# a\u0085probe: 1\n`, [["ConfigMap", "probe", 1]]],
  ["LS in a comment", `${HEAD}# a\u2028probe: 1\n`, [["ConfigMap", "probe", 1]]],
  ["PS in a comment", `${HEAD}# a\u2029probe: 1\n`, [["ConfigMap", "probe", 1]]],
  ["NEL in quotes", `${HEAD}probe: "a\u0085b"\n`, [["ConfigMap", "probe", "a b"]]],
  ["LS in quotes", `${HEAD}probe: "a\u2028b"\n`, [["ConfigMap", "probe", "a\u2028b"]]],
  ["LS as its escape", `${HEAD}probe: "a\\u2028b"\n`, [["ConfigMap", "probe", "a\u2028b"]]],
  ["NBSP, and a byte order mark within a text", `${HEAD}probe: a\u00a0b\ufeffc\n`, [["ConfigMap", "probe", "a\u00a0b\ufeffc"]]],
  ["a list of policies, as the API gives it", listed("networking.k8s.io/v1", "NetworkPolicyList", item("a", 1), item("b", 2)), [["NetworkPolicy", "a", 1], ["NetworkPolicy", "b", 2]]],
  ["a list of policies that each say so", listed("networking.k8s.io/v1", "NetworkPolicyList", item("a", 1, POLICY)), [["NetworkPolicy", "a", 1]]],
  ["a list of the core group", listed("v1", "ConfigMapList", item("a", 1)), [["ConfigMap", "a", 1]]],
  ["a List", listed("v1", "List", item("a", 1, CONFIG_MAP), item("b", 2, POLICY)), [["ConfigMap", "a", 1], ["NetworkPolicy", "b", 2]]],
  ["an object with items", listed("v1", "ConfigMap", item("a", 1), item("b", 2, POLICY)), [["ConfigMap", "a", 1], ["NetworkPolicy", "b", 2]]],
  ["an object with items, and what else it says", JSON.stringify({ ...JSON_OBJECT, items: [item("a", 2)] }), [["ConfigMap", "a", 2]]],
  ["a list with a document after it", `${listed("v1", "ConfigMapList", item("a", 1))}\n---\n${HEAD}probe: 2\n`, [["ConfigMap", "a", 1], ["ConfigMap", "probe", 2]]],
];

/**
 * @type {ReadonlyArray<{what: string, text: string, read: Array<[kind: string, name: string, probe: unknown]>}>}
 */
export const READS = Object.freeze([
  ...VALUES.map(([value, probe]) => ({ what: `the value ${value}`, text: `${HEAD}probe: ${value}\n`, read: [["ConfigMap", "probe", probe]] })),
  ...KEYS.map(([key, name]) => ({ what: `the key ${key}`, text: `${HEAD}probe:\n  ${key}: x\n`, read: [["ConfigMap", "probe", { [name]: "x" }]] })),
  ...MANIFESTS.map(([what, text, read]) => ({ what, text, read })),
]);

/** What `READS` says of each of `objects`. */
export const probesOf = (objects) => objects.map((obj) => [obj.kind, obj.metadata.name, obj.probe]);
