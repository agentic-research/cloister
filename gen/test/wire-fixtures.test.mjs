// SPDX-License-Identifier: AGPL-3.0-or-later
//
// gen/wire-fixtures.mjs writes test/wire/fixtures/canonical.ts: the bytes
// capnp evaluates wire/cross-check-fixtures.capnp to, which the wire tests
// decode (`task wire:fixtures:check`, in `task lint`). The fixtures are the
// one list that file declares, which capnp reads to the generator.

import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { FIXTURES_FILE, OUTPUT, fixtureBytes, generate, listFixtures, render } from "../wire-fixtures.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * A directory with only the wire schemas in it, and no checkout beside it.
 * The fixtures file is the checkout's, as `edit` leaves it.
 */
function scratch(t, edit = (text) => text) {
  const root = mkdtempSync(join(tmpdir(), "gen-wire-fixtures-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "wire"));
  for (const file of ["wire/cloister.capnp", "wire/go.capnp"]) {
    copyFileSync(join(ROOT, file), join(root, file));
  }
  writeFileSync(join(root, FIXTURES_FILE), edit(readFileSync(join(ROOT, FIXTURES_FILE), "utf8")));
  return root;
}

/** Where the fixtures file opens its list, and how it closes it. */
const OPENS = "const fixtures :Fixtures = (all = [\n";
const CLOSES = "\n]);\n";

/** The fixtures file with `elements` added at the end of its list. */
const withAdded = (elements) => (text) => {
  assert.ok(text.endsWith(CLOSES), "the list closes the fixtures file");
  return `${text.slice(0, -CLOSES.length)}\n${elements}${CLOSES}`;
};

test("test/wire/fixtures/canonical.ts is what wire/cross-check-fixtures.capnp evaluates to", () => {
  assert.equal(generate({ check: true }), false);
});

test("the fixtures are evaluated against the schema beside them, wherever their directory is", (t) => {
  const root = scratch(t);
  assert.equal(render(root), readFileSync(join(ROOT, OUTPUT), "utf8"));

  // Without the schema beside them, nothing is read in its place: an import
  // root found from the checkout read the main checkout's schema in a worktree.
  rmSync(join(root, "wire/cloister.capnp"));
  assert.throws(() => render(root), (error) => {
    assert.match(String(error.stderr), /cloister\.capnp/);
    return true;
  });
});

test("a missing or stale fixtures file is reported, --check writes nothing, and writing renews it", (t) => {
  const root = scratch(t);

  assert.equal(generate({ root, check: true }), true, "a missing file differs from the render");
  assert.equal(existsSync(join(root, OUTPUT)), false, "--check writes nothing");
  assert.equal(generate({ root }), true);
  assert.equal(readFileSync(join(root, OUTPUT), "utf8"), render(root));
  assert.equal(generate({ root, check: true }), false);

  writeFileSync(join(root, OUTPUT), "export const manifestCanonical = new Uint8Array([]);\n");
  assert.equal(generate({ root, check: true }), true, "a stale file differs from the render");
});

test("the fixtures are the list the capnp file declares, and the module exports each under its name", (t) => {
  const listed = listFixtures();
  // A fixture is read by its place in the list, and its bytes are one
  // message whose root is its value.
  assert.deepEqual(listed.map(({ path }) => path), listed.map(({ member }, index) => `fixtures.all[${index}].${member}`));
  for (const fixture of listed) assert.ok(fixtureBytes(fixture).length >= 16, `${fixture.name} is a message`);
  const exportsOf = (text) => text.split("\n").filter((line) => line.startsWith("export ")).map((line) => line.split(" ")[2]);
  assert.deepEqual(exportsOf(readFileSync(join(ROOT, OUTPUT), "utf8")), listed.map(({ name }) => name));

  // One added to the file is generated, with nothing else written anywhere.
  const root = scratch(t, withAdded('  (name = "toolResultAdded", toolResult = (isError = true)),'));
  assert.deepEqual(listFixtures(root).at(-1), { name: "toolResultAdded", member: "toolResult", path: `fixtures.all[${listed.length}].toolResult` });
  assert.deepEqual(exportsOf(render(root)), [...listed.map(({ name }) => name), "toolResultAdded"]);
  // A value the element does not write is its type's default, which capnp
  // names all the same: the first member of the union.
  const bare = scratch(t, withAdded('  (name = "bare"),'));
  assert.equal(listFixtures(bare).at(-1).member, "manifest");
});

test("a list of names is held to its rules: each fixture is named, as a const is, and once", (t) => {
  const count = listFixtures().length;
  const refused = (elements, message) => assert.throws(() => listFixtures(scratch(t, withAdded(elements))), { message });

  refused('  (toolCall = (toolName = "t")),', `${FIXTURES_FILE}: fixtures.all[${count}] has no name`);
  for (const name of ["", "tool-call", "Upper", "with_underscore", "9lives", "a = 1, b", "naïve"]) {
    refused(
      `  (name = ${JSON.stringify(name)}, toolCall = ()),`,
      `${FIXTURES_FILE}: fixtures.all[${count}] is named ${JSON.stringify(name)}. A fixture's name is a lowercase letter, then letters and digits, as a const's is`,
    );
  }
  const [first] = listFixtures();
  refused(
    `  (name = "${first.name}", toolCall = ()),`,
    `${FIXTURES_FILE}: fixtures.all[0] and fixtures.all[${count}] are both named "${first.name}"`,
  );

  // A list with nothing in it proves nothing, so it is refused, not generated.
  const empty = (text) => `${text.slice(0, text.indexOf(OPENS))}const fixtures :Fixtures = (all = []);\n`;
  assert.throws(() => listFixtures(scratch(t, empty)), { message: `${FIXTURES_FILE} lists no fixture: \`fixtures.all\` is empty` });
  assert.throws(() => render(scratch(t, empty)), /lists no fixture/);

  // A field beside the union is a second value, which this does not read.
  const noted = (text) => withAdded('  (name = "noted", toolCall = (), note = "n"),')(
    text.replace("  name @0 :Text;\n", () => "  name @0 :Text;\n  note @4 :Text;\n"),
  );
  assert.throws(() => listFixtures(scratch(t, noted)), /fixtures\.all\[\d+\] \("noted"\) holds 2 values \(.*\), where a fixture holds one/);
});
