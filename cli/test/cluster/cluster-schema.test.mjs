// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Every caller gets one copy of the generated cluster schema
// (cli/lib/cluster/cluster-schema.mjs). It was once loaded through tsx's
// `tsImport`, which returns a new copy of the module on every call and keeps
// each one, so loading it on every parse grew the heap by megabytes a parse
// and slowed each parse after it. It is imported as written now, and the
// module system holds the one copy.

import assert from "node:assert/strict";
import { test } from "node:test";

import { loadClusterSchema } from "../../lib/cluster/cluster-schema.mjs";

test("every caller gets the one loaded schema, callers that overlap included", async () => {
  const [first, second] = await Promise.all([loadClusterSchema(), loadClusterSchema()]);
  assert.equal(first, second);
  assert.equal(await loadClusterSchema(), first);
  assert.equal(typeof first.ClusterSchema?.parse, "function", "it is the generated schema");
});
