// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cloister's one reading of a canonical path, held to the table the host
// runtime's tests read too (test/fixtures/canonical-paths.json), so the plan
// the CLI writes and the plan the runtime reads are read by one rule.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isCanonicalAbsolutePath, isCanonicalPrefix } from "../lib/canonical-path.mjs";

const TABLE = JSON.parse(readFileSync(new URL("../../test/fixtures/canonical-paths.json", import.meta.url), "utf8"));

test("every path in the table is read as the table says", () => {
  assert.ok(TABLE.cases.length > 0);
  for (const { path, absolute, prefix } of TABLE.cases) {
    assert.equal(isCanonicalAbsolutePath(path), absolute, `isCanonicalAbsolutePath(${JSON.stringify(path)})`);
    assert.equal(isCanonicalPrefix(path), prefix, `isCanonicalPrefix(${JSON.stringify(path)})`);
  }
});

test("a canonical absolute path is a canonical prefix, and the table holds a prefix that is not one", () => {
  for (const { path, absolute, prefix } of TABLE.cases) {
    if (absolute) assert.equal(prefix, true, JSON.stringify(path));
  }
  assert.ok(TABLE.cases.some((c) => c.prefix && !c.absolute));
});

test("a value that is not text is neither", () => {
  for (const value of [undefined, null, 0, ["/run"], { path: "/run" }]) {
    assert.equal(isCanonicalAbsolutePath(value), false);
    assert.equal(isCanonicalPrefix(value), false);
  }
});
