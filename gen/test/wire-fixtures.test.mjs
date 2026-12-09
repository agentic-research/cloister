// SPDX-License-Identifier: AGPL-3.0-or-later
//
// gen/wire-fixtures.mjs writes test/wire/fixtures/canonical.ts: the bytes
// capnp evaluates wire/cross-check-fixtures.capnp to, which the wire tests
// decode (`task wire:fixtures:check`, in `task lint`).

import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { FIXTURES_FILE, OUTPUT, generate, render } from "../wire-fixtures.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** A directory with only the wire schemas in it, and no checkout beside it. */
function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), "gen-wire-fixtures-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "wire"));
  for (const file of ["wire/cloister.capnp", "wire/go.capnp", FIXTURES_FILE]) {
    copyFileSync(join(ROOT, file), join(root, file));
  }
  return root;
}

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
