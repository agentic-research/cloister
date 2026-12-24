// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The cold-start bench starts the checkout's gateway as `task dev` does
// (dev/bench-cold-start.mjs): wrangler dev, named the checkout's wrangler.toml
// and bound to its .env.local, or to an empty file where the checkout holds
// none. Imported, it starts nothing.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";

import { benchWranglerArgs } from "../bench-cold-start.mjs";

test("the bench runs wrangler dev named the checkout's wrangler.toml and .env.local, on port 8787, and an empty file where the checkout holds no .env.local", (t) => {
  const checkout = mkdtempSync(join(tmpdir(), "bench-cold-start-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const named = (file) => ["exec", "wrangler", "dev", "--config", join(checkout, "wrangler.toml"), "--port", "8787", "--env-file", file];
  assert.deepEqual(benchWranglerArgs(checkout), named(devNull));
  writeFileSync(join(checkout, ".env.local"), "");
  assert.deepEqual(benchWranglerArgs(checkout), named(join(checkout, ".env.local")));
});
