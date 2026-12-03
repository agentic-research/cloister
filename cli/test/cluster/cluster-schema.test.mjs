// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The generated cluster schema is loaded once per process
// (cli/lib/cluster/cluster-schema.mjs). tsx's `tsImport` returns a new copy
// of the module on every call and keeps each one, so loading it on every
// parse grew the heap by megabytes a parse and slowed each parse after it.

import assert from "node:assert/strict";
import { test } from "node:test";

import { loadClusterSchema } from "../../lib/cluster/cluster-schema.mjs";

test("every caller gets the one loaded schema, callers that overlap included", async () => {
  const [first, second] = await Promise.all([loadClusterSchema(), loadClusterSchema()]);
  assert.equal(first, second);
  assert.equal(await loadClusterSchema(), first);
  assert.equal(typeof first.ClusterSchema?.parse, "function", "it is the generated schema");
});
