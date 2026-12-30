// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A table that says what each declared thing is for has a row for each of them,
// and for nothing else.
//
// What there is, is declared: the kinds of backend in the schema, the gateway's
// Durable Objects in the config it runs, a recipe's bundles in its cluster.toml.
// What each is for is declared nowhere, so such a table is written by hand, and
// its rows are held here to the declaration (ADR-0087 §1). What a row says is
// for its reviewer.
//
// The other tables held so are each named for what it lists: a README's of files
// (readme-files.test.mjs), lint/README.md's of rails (readme-rails.test.mjs),
// and a tenant page's of backends (lint/tenant-docs.mjs).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { readCluster } from "../../cli/lib/cluster/cluster-directory.mjs";
import { GATEWAY_CONFIG_FILE } from "../../cli/lib/cluster/gateway-config.mjs";
import { GATEWAY_WORKER } from "../../cli/lib/cluster/hosts.mjs";
import { capnpSchema, resolve as definition, taggedUnion } from "../../cli/lib/cluster/toml-shape.mjs";
import { recipeNames } from "../../gen/recipes.mjs";
import { rowProblems, tablesHeaded, textOf } from "../lib/markdown.mjs";
import { evalGatewayConfig } from "../lib/workerd-config.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

const tablesOf = (page, heading) => tablesHeaded(readFileSync(join(REPO_ROOT, page), "utf8"), heading);

test("the page of backend kinds has a row for each kind the schema declares", () => {
  const page = "docs/reference/backend-kinds.md";
  const schema = capnpSchema();
  const kinds = taggedUnion(definition(schema.$defs.Backend.properties.kind, schema)).map(({ tag }) => tag);
  assert.deepEqual(rowProblems(page, tablesOf(page, "kind"), kinds, "a kind of backend the schema declares"), []);
});

test("the architecture's table of Durable Objects has a row for each class the gateway's config declares", () => {
  const page = "docs/ARCHITECTURE.md";
  const { worker } = evalGatewayConfig(join(REPO_ROOT, GATEWAY_CONFIG_FILE), REPO_ROOT).services.find(({ name }) => name === GATEWAY_WORKER);
  const classes = worker.durableObjectNamespaces.map(({ className }) => className);
  assert.deepEqual(rowProblems(page, tablesOf(page, "DO"), classes, "a class the gateway's config declares"), []);
});

test("each recipe's README has a row for each bundle its cluster.toml declares, with its tier", async () => {
  for (const recipe of recipeNames()) {
    const { bundles } = await readCluster(join(REPO_ROOT, "recipes", recipe));
    const rows = tablesOf(`recipes/${recipe}/README.md`, "Bundle").flatMap((table) => table.rows);
    assert.deepEqual(
      rows.map(([name, tier]) => `${textOf(name.pieces)}: ${textOf(tier.pieces)}`).sort(),
      bundles.map(({ name, tier }) => `${name}: ${tier}`).sort(),
      recipe,
    );
  }
});
