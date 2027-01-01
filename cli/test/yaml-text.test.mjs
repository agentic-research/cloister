// cli/test/yaml-text.test.mjs
//
// YAML text that every reader reads as written (yaml-text.mjs), as the
// Kubernetes lowering and `cluster k8s` write it: a stream of plain data, a
// string plain only where every reader reads it as itself, each character a
// reader would take otherwise written as its escape, read back by a YAML 1.1
// and a YAML 1.2 reader before it is returned. compose-file.test.mjs holds the
// compose file to the same rule.

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { TextBlock, YAML_VERSIONS, asRead, readYamlDocuments, yamlStreamText } from "../lib/yaml-text.mjs";
import { AWKWARD } from "./fixtures/awkward-strings.mjs";

/** No reader takes one of these as written: a line break to YAML 1.1, or a character Go's readers refuse. */
const UNREADABLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]|\p{Surrogate}/u;

test("every string reaches every reader as written: as a value, as an item and as a key", () => {
  const objects = AWKWARD.map((v, i) => ({ kind: "Probe", value: v, items: [v, `a${v}`], keyed: v === "" ? {} : { [v]: i } }));
  const text = yamlStreamText(["h"], objects, "probe");
  for (const version of YAML_VERSIONS) {
    assert.deepEqual(readYamlDocuments(text, { version }), objects.map(asRead), `YAML ${version}`);
  }
  assert.doesNotMatch(text, UNREADABLE);
});

// Whether a string is written plain is decided by reading it, and a reader
// warns of a directive (`%x`) or a tag it does not know (`!x`). The warning is
// the answer, and is not printed: `cluster lower` printed one for each.
test("writing a string prints nothing, whatever it holds", () => {
  const printed = [];
  const emitWarning = process.emitWarning;
  process.emitWarning = (warning) => printed.push(String(warning?.message ?? warning));
  try {
    yamlStreamText([], AWKWARD.map((v, i) => ({ value: v, keyed: v === "" ? {} : { [v]: i } })), "probe");
  } finally {
    process.emitWarning = emitWarning;
  }
  assert.deepEqual(printed, []);
});

test("a string is plain only when every reader reads it as itself", () => {
  const lines = (values) => yamlStreamText([], [{ v: values }], "probe").split("\n").filter((l) => l.startsWith("  - "));
  // YAML 1.1 and YAML 1.2 read these as another type.
  assert.deepEqual(lines(["no", "y", "on", "1_000", "0b101", "0o17", "~", ""]), ['  - "no"', '  - "y"', '  - "on"', '  - "1_000"', '  - "0b101"', '  - "0o17"', '  - "~"', '  - ""']);
  // Go's readers read one that starts with a digit, a sign or a dot with Go's
  // number parser, so each is quoted, whatever that parser makes of it.
  assert.deepEqual(lines(["0X1F", "0x_1F", "1e_3", "-_1", "-c", ".env"]), ['  - "0X1F"', '  - "0x_1F"', '  - "1e_3"', '  - "-_1"', '  - "-c"', '  - ".env"']);
  // Text outside printable ASCII is quoted, and a character a reader takes
  // otherwise is written as its escape.
  assert.deepEqual(lines(["a\u0085b", "a\u2028b", "x\u007f", "é"]), ['  - "a\\u0085b"', '  - "a\\u2028b"', '  - "x\\u007f"', '  - "é"']);
  assert.deepEqual(lines(["apps/v1", "Deployment", "/bin/sh", "app:1", "example.com/orders:1"]), ["  - apps/v1", "  - Deployment", "  - /bin/sh", "  - app:1", "  - example.com/orders:1"]);
  // `<<` is a merge key to YAML 1.1 and to Go's readers, so as a key it is quoted.
  assert.equal(yamlStreamText([], [{ "<<": "v", k: "<<" }], "probe"), '"<<": v\nk: <<\n');
});

test("each object is a document of its own, and only the first carries the header", () => {
  const text = yamlStreamText(["Written by a test.", "Do not edit."], [{ kind: "A" }, { kind: "B" }], "probe");
  assert.equal(text, "# Written by a test.\n# Do not edit.\n\nkind: A\n---\nkind: B\n");
  assert.deepEqual(readYamlDocuments(text), [{ kind: "A" }, { kind: "B" }]);
});

test("a file's text is written line by line where every reader reads it so, and in quotes where one would not", () => {
  const AS_WRITTEN = [
    "", "\n", "\n\n", "a\n", "a", "a\n\n\n", "  indented first\nthen not\n", "\n  a blank line first\n", "a\n \nb\n", "a  \n\tb\t\n", "---\n...\n# no comment\n",
    '{\n  "routes": [\n    1\n  ]\n}\n', "$HOME and %TAG and !x and &a *a\n",
  ];
  const quoted = ["nul\u0000\n", "a\u0085b\n", "a\u2028b\n", "cr\rhere\n", "crlf\r\nhere\n", "\ufeffa\n"];
  const objects = [...AS_WRITTEN, ...quoted, ...AWKWARD].map((text) => ({ data: { "a.txt": new TextBlock(text), after: 1 } }));
  const text = yamlStreamText(["h"], objects, "probe");
  for (const version of YAML_VERSIONS) {
    assert.deepEqual(readYamlDocuments(text, { version }), objects.map(asRead), `YAML ${version}`);
  }
  assert.deepEqual(objects.map(asRead).map(({ data }) => data["a.txt"]), [...AS_WRITTEN, ...quoted, ...AWKWARD]);
  assert.doesNotMatch(text, UNREADABLE);
  const written = (one) => yamlStreamText([], [{ data: new TextBlock(one) }], "probe");
  assert.equal(written("{\n  a\n\n}\n"), "data: |\n  {\n    a\n\n  }\n");
  for (const one of quoted) assert.equal(written(one).split("\n").length, 2, JSON.stringify(one));
});

test("a header line is a comment wherever any reader breaks a line, and never content", () => {
  const header = ["first\nkind: Secret", "second\u0085kind: Secret", "third\u2028kind: Secret\u2029end", "bell\u0007", ""];
  const text = yamlStreamText(header, [{ kind: "A" }], "probe");
  assert.equal(text, "# first\n# kind: Secret\n# second\n# kind: Secret\n# third\n# kind: Secret\n# end\n# bell\\u0007\n#\n\nkind: A\n");
  for (const version of YAML_VERSIONS) assert.deepEqual(readYamlDocuments(text, { version }), [{ kind: "A" }]);
});

test("integers are written exactly, and anything that is not plain data is refused", () => {
  const text = yamlStreamText([], [{ port: 8080, big: 2n ** 62n, on: true }], "probe");
  assert.equal(text, "port: 8080\nbig: 4611686018427387904\n\"on\": true\n");
  for (const version of YAML_VERSIONS) assert.deepEqual(readYamlDocuments(text, { version }), [{ port: 8080n, big: 2n ** 62n, on: true }]);
  for (const value of [null, undefined, 1.5, Number.NaN, 2 ** 53, new Date(0), new Map(), () => 1, Symbol("s")]) {
    assert.throws(() => yamlStreamText([], [{ k: value }], "probe"), /yaml-text: /, String(value?.toString?.() ?? value));
  }
  assert.throws(() => yamlStreamText([], [{ "": 1 }], "probe"), /a key is a string that is not empty/);
  assert.throws(() => yamlStreamText([], [{ k: "a\ud800" }], "probe"), /lone surrogate/);
  assert.throws(() => yamlStreamText([], [], "probe"), /probe: a stream of no documents/);
});

test("reading refuses a key written twice and an alias", () => {
  assert.throws(() => readYamlDocuments("a: 1\na: 2\n"), /not a YAML stream/);
  assert.throws(() => readYamlDocuments("a: &x 1\nb: *x\n"), /alias|not a YAML stream/i);
});
