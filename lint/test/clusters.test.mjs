// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which clusters the rails hold: this checkout's and each recipe's
// (`clusterDirectories`, lint/lib/clusters.mjs).

import assert from "node:assert/strict";
import { test } from "node:test";

import { clusterDirectories } from "../lib/clusters.mjs";
import { repository } from "./fixtures/repository.mjs";

test("a checkout's cluster directories are its own and each recipe's, whatever else a recipe does not ship yet", (t) => {
  const root = repository(t, {
    "cluster.toml": "",
    "recipes/README.md": "",
    "recipes/two/cluster.toml": "",
    "recipes/one/cluster.toml": "",
    "recipes/notes/README.md": "",
  });
  assert.deepEqual(clusterDirectories(root), [".", "recipes/one", "recipes/two"]);
  assert.deepEqual(clusterDirectories(repository(t, { "cluster.toml": "" })), ["."]);
});
