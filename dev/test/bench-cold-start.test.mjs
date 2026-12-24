// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The cold-start bench starts the checkout's gateway as `task dev` does
// (dev/bench-cold-start.mjs): wrangler dev, named the checkout's wrangler.toml
// and bound to its .env.local. Imported, it starts nothing.

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { benchWranglerArgs } from "../bench-cold-start.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("the bench runs wrangler dev named the checkout's wrangler.toml and .env.local, on port 8787", () => {
  assert.deepEqual(benchWranglerArgs(), [
    "exec", "wrangler", "dev", "--config", join(ROOT, "wrangler.toml"), "--port", "8787", "--env-file", join(ROOT, ".env.local"),
  ]);
});
