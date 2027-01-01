// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Terraform's language as cli/lib/cluster/terraform-text.mjs writes it, read by
// the tests' own reader. CI holds the same writer with OpenTofu, which reads
// each of these strings back and lays the files out (dev/lowered-cloud-run.mjs).

import assert from "node:assert/strict";
import { test } from "node:test";

import { expression, template, terraformText, textProblem } from "../../lib/cluster/terraform-text.mjs";
import { AWKWARD } from "../fixtures/awkward-strings.mjs";
import { readTerraform, ref } from "../fixtures/terraform.mjs";

// What begins an expression or a directive in a text of this language, what
// escapes one, and what only looks like either.
const MARKS = ["${", "%{", "$${", "%%{", "$$${", "%%%{", "${a}", "$${a}", "%{ if true }", "$%{", "%${", "$", "%", "$$", "%%", "{", "a$", "a%", "$ {", "\\u0041", '\\"', "//", "/*", "<<EOT", "é"];

/** `value` as the one argument of a block, written. */
const written = (value) => terraformText(["A probe."], [{ type: "probe", body: [["value", value]] }]);
const readBack = (value) => readTerraform(written(value)).blocks[0].args.value;

test("each text is read back as it was given, and no control character or line separator is written as it is", () => {
  for (const text of [...AWKWARD, ...MARKS, ...MARKS.flatMap((a) => AWKWARD.map((b) => a + b))]) {
    assert.equal(readBack(text), text, JSON.stringify(text));
    assert.deepEqual(readBack([text, text]), [text, text], JSON.stringify(text));
    assert.doesNotMatch(written(text).trimEnd().split("\n").slice(2).join(""), /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/, JSON.stringify(text));
  }
});

test("a text with an address in it keeps each character beside the address, a `$` among them", () => {
  const address = expression("service.store.uri");
  for (const before of ["", ...MARKS, ...AWKWARD]) {
    for (const after of ["", "{", "/v1", "$", "{a}"]) {
      assert.equal(readBack(template([before, address, after])), `${before}${ref("service.store.uri")}${after}`, JSON.stringify([before, after]));
    }
  }
  // A mark may be split between two pieces that are both text.
  assert.equal(readBack(template(["$", "{a}", address])), `\${a}${ref("service.store.uri")}`);
  assert.equal(readBack(template(["%", "", "{a}"])), "%{a}");
});

test("an address alone is written as the expression it is, and a text of nothing as an empty one", () => {
  assert.match(written(template(["", expression("var.region"), ""])), /^ {2}value = var\.region$/m);
  assert.match(written(template(["a", expression("var.region")])), /^ {2}value = "a\$\{var\.region\}"$/m);
  assert.match(written(template([])), /^ {2}value = ""$/m);
});

// Terraform rewrites a text to NFC, so one that is not would reach a program as
// another text.
test("a text that Terraform would change says so, and the others don't", () => {
  for (const text of ["e\u0301", "\u212b", "\u0344"]) assert.equal(textProblem(text), "is not in Unicode's composed form (NFC), and Terraform would change it to that", JSON.stringify(text));
  // A ligature is one character, which only a looser form (NFKC) takes apart.
  for (const text of [...AWKWARD, "é", "Å", "\ufb01"]) assert.equal(textProblem(text), null, JSON.stringify(text));
});

test("a list of up to 80 characters stands on one line, and a longer one has a line for each", () => {
  const ofLength = (length) => ["a".repeat(length - '["", "b"]'.length), "b"];
  assert.match(written(ofLength(80)), /^ {2}value = \["a+", "b"\]$/m);
  assert.match(written(ofLength(81)), /^ {2}value = \[\n {4}"a+",\n {4}"b",\n {2}\]$/m);
});

test("a file is laid out as `terraform fmt` lays one out", () => {
  const long = ["--a-flag-of-some-length", "and a value of it", "another", "and one more, to pass eighty columns"];
  const text = terraformText(["A header.", "", "Its second paragraph."], [
    {
      type: "resource",
      labels: ["google_probe", "front"],
      note: ["What it is for."],
      body: [
        ["name", "front"],
        ["location", expression("var.region")],
        ["args", ["short", "list"]],
        ["command", long],
        ["enabled", true],
        ["port", 8080],
        { type: "template", body: [{ type: "containers", note: ["One of them."], body: [["image", "a@b"], ["limits", { cpu: "1", memory: "1Gi" }], ["empty", []]] }, { type: "volumes", body: [["name", "kept"]] }] },
        ["depends_on", [expression("google_probe.back")]],
      ],
    },
    { type: "data", labels: ["google_probe", "there"], body: [] },
    { type: "resource", labels: ["google_probe", "back"], body: [["name", "back"]] },
  ]);
  assert.equal(text, `# A header.
#
# Its second paragraph.

# What it is for.
resource "google_probe" "front" {
  name     = "front"
  location = var.region
  args     = ["short", "list"]
  command = [
    "--a-flag-of-some-length",
    "and a value of it",
    "another",
    "and one more, to pass eighty columns",
  ]
  enabled = true
  port    = 8080

  template {
    # One of them.
    containers {
      image = "a@b"
      limits = {
        cpu    = "1"
        memory = "1Gi"
      }
      empty = []
    }

    volumes {
      name = "kept"
    }
  }

  depends_on = [google_probe.back]
}

data "google_probe" "there" {}

resource "google_probe" "back" {
  name = "back"
}
`);
  // The reader of these tests reads it as it was given.
  const [front] = readTerraform(text).blocks;
  assert.deepEqual(front.note, ["What it is for."]);
  assert.deepEqual(front.args, { name: "front", location: ref("var.region"), args: ["short", "list"], command: long, enabled: true, port: 8080, depends_on: [ref("google_probe.back")] });
});
