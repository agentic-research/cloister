// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Wrangler sends no usage metrics from this repository.
//
// Wrangler reads `send_metrics` from the config it runs on. With the key
// unstated, WRANGLER_SEND_METRICS unset, and no choice recorded in the user's
// own Wrangler config, it sends usage metrics, and records in that config
// that it may, which its later runs read wherever they are. Only the image's
// build said otherwise, for its own run, so `task dev`, `task cluster:dev`
// and the benches sent them.
//
// Every wrangler.toml this repository tracks says `send_metrics = false`.
// Wrangler looks for its config from the directory it runs in upward, so a
// fixture's is a config too when wrangler runs beside it, as the guide to
// the non-dev proof harness has it do. The image's build test runs wrangler
// on the root's, and reads what wrangler recorded
// (gen/test/emit-workerd-code.test.mjs).
//
// Run with:
//   node --test lint/test/wrangler-metrics.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "smol-toml";

import { trackedFiles } from "../lib/tracked-files.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

test("every wrangler.toml this repository tracks says wrangler sends no usage metrics", () => {
  const configs = trackedFiles(ROOT).filter((file) => basename(file) === "wrangler.toml");
  assert.ok(configs.includes("wrangler.toml"), `the root's wrangler.toml is not among ${JSON.stringify(configs)}`);
  const unstated = configs.filter((file) => parse(readFileSync(join(ROOT, file), "utf8")).send_metrics !== false);
  assert.deepEqual(unstated, [], "wrangler sends usage metrics when it runs on each of these: add `send_metrics = false`");
});
