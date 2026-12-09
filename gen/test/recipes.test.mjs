// SPDX-License-Identifier: AGPL-3.0-or-later
//
// gen/recipes.mjs holds what each recipe ships to what its cluster.toml
// renders (`task recipes:check`, in `task lint`).

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { listRecipes } from "../../cli/commands/init.mjs";
import { generateClusterArtifacts } from "../../cli/lib/cluster/generate.mjs";
import { RECIPES, generateRecipes } from "../recipes.mjs";

const quiet = () => {};
const SHIPPED = ["cluster.toml", "gateway/gateway.json", "cluster.compose.yaml"];

/** A copy of one shipped recipe, as recipe `r` of a recipes directory of its own. */
function copyRecipe(t, name = "oss-launch-minimal") {
  const root = mkdtempSync(join(tmpdir(), "gen-recipes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(RECIPES, name), join(root, "r"), { recursive: true });
  return root;
}

test("every recipe this repository ships is what its cluster.toml renders", async () => {
  assert.deepEqual(await generateRecipes({ check: true, warn: quiet }), []);
});

test("a recipe file that is not its cluster.toml's render is named, --check writes nothing, and writing puts back what the recipe ships", async (t) => {
  const root = copyRecipe(t);
  writeFileSync(join(root, "r", "cluster.compose.yaml"), "services: {}\n");
  writeFileSync(join(root, "r", "gateway", "gateway.json"), "{}\n");
  assert.deepEqual(await generateRecipes({ recipesRoot: root, check: true, warn: quiet }), ["r/gateway/gateway.json", "r/cluster.compose.yaml"]);
  assert.equal(readFileSync(join(root, "r", "cluster.compose.yaml"), "utf8"), "services: {}\n");

  assert.deepEqual(await generateRecipes({ recipesRoot: root, warn: quiet }), ["r/gateway/gateway.json", "r/cluster.compose.yaml"]);
  for (const file of SHIPPED) {
    assert.equal(readFileSync(join(root, "r", file), "utf8"), readFileSync(join(RECIPES, "oss-launch-minimal", file), "utf8"), file);
  }
  // What a cluster directory runs from, and nothing only this repository reads.
  assert.equal(existsSync(join(root, "r", "src")), false, "a recipe is given no src/generated/cluster.ts");
});

test("a recipe's cluster.toml is held to the form generate writes", async (t) => {
  const root = copyRecipe(t);
  const file = join(root, "r", "cluster.toml");
  writeFileSync(file, `# generate does not keep a comment\n${readFileSync(file, "utf8")}`);
  assert.deepEqual(await generateRecipes({ recipesRoot: root, check: true, warn: quiet }), ["r/cluster.toml"]);
});

test("a recipe is rendered from its own files: a setting of the machine that renders it does not reach what it ships", async (t) => {
  const root = copyRecipe(t);
  // Not vacuous: the recipe declares state, and the setting moves where the
  // compose file keeps it.
  const bound = await generateClusterArtifacts({ root: join(root, "r"), check: true, env: { CLOISTER_DO_BIND: "/srv/state" }, warn: quiet });
  assert.deepEqual(bound.changed.map((file) => file.slice(root.length + 1)), ["r/cluster.compose.yaml"]);

  const before = process.env.CLOISTER_DO_BIND;
  process.env.CLOISTER_DO_BIND = "/srv/state";
  t.after(() => {
    if (before === undefined) delete process.env.CLOISTER_DO_BIND;
    else process.env.CLOISTER_DO_BIND = before;
  });
  assert.deepEqual(await generateRecipes({ recipesRoot: root, check: true, warn: quiet }), []);
});

test("a new recipe is a directory with a cluster.toml: the gate names what it lacks, and writing gives it what `cloister init` needs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "gen-recipes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "new"));
  writeFileSync(join(root, "new", "cluster.toml"), readFileSync(join(RECIPES, "oss-launch-minimal", "cluster.toml"), "utf8"));
  assert.deepEqual(listRecipes(root), [], "init does not list a recipe that ships only its cluster.toml");

  const rendered = ["new/gateway/gateway.json", "new/gateway/config.capnp", "new/cluster.compose.yaml"];
  assert.deepEqual(await generateRecipes({ recipesRoot: root, check: true, warn: quiet }), rendered);
  assert.deepEqual(await generateRecipes({ recipesRoot: root, names: ["new"], warn: quiet }), rendered);
  assert.deepEqual(listRecipes(root), ["new"]);
  assert.deepEqual(await generateRecipes({ recipesRoot: root, check: true, warn: quiet }), []);
});

test("a name that is not a recipe is refused", async () => {
  await assert.rejects(generateRecipes({ names: ["no-such-recipe"], check: true, warn: quiet }), /not a recipe: no-such-recipe/);
});
