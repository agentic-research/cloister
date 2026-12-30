// SPDX-License-Identifier: AGPL-3.0-or-later
//
// gen/recipes.mjs holds what each recipe ships to what its cluster.toml
// renders (`task recipes:check`, in `task lint`).

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { listRecipes } from "../../cli/commands/init.mjs";
import { readCluster } from "../../cli/lib/cluster/cluster-directory.mjs";
import { readResolvedCluster } from "../../cli/lib/cluster/cluster-lock.mjs";
import { gatewayHost } from "../../cli/lib/cluster/gateway-host.mjs";
import { generateClusterArtifacts } from "../../cli/lib/cluster/generate.mjs";
import { decidedImage, parseImageRef } from "../../cli/lib/oci-artifact.mjs";
import { linksAndIds } from "../../lint/lib/markdown.mjs";
import { RECIPES, generateRecipes, recipeNames } from "../recipes.mjs";

const quiet = () => {};
const SHIPPED = ["cluster.toml", "gateway/gateway.json", "cluster.compose.yaml"];

/** A copy of one shipped recipe, as recipe `r` of a recipes directory of its own. */
function copyRecipe(t, name = "oss-launch-minimal") {
  const root = mkdtempSync(join(tmpdir(), "gen-recipes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(RECIPES, name), join(root, "r"), { recursive: true });
  return root;
}

test("each directory in recipes/ is a recipe `cloister init` lists, with a README that links to a page that says what its parts are", () => {
  // recipes/multi-tenant-smoke once passed a check that asked less than the
  // command does: its README gave a command that answered `unknown recipe`
  // (cloister-449f82). recipes/_shared/ holds what every scaffold ships.
  const directories = readdirSync(RECIPES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "_shared")
    .map((entry) => entry.name)
    .sort();
  assert.ok(directories.length > 2);
  assert.deepEqual(listRecipes(RECIPES), directories);
  const pages = ["docs/reference/bundle-topology.md", "docs/reference/backend-kinds.md"];
  for (const name of directories) {
    const { links } = linksAndIds(readFileSync(join(RECIPES, name, "README.md"), "utf8"));
    assert.ok(links.some((link) => pages.some((page) => link.endsWith(page))), `recipes/${name}/README.md links to neither ${pages.join(" nor ")}`);
  }
});

test("every recipe this repository ships is what its cluster.toml renders", async () => {
  assert.deepEqual(await generateRecipes({ check: true, warn: quiet }), []);
});

// An operator who runs a scaffold has this repository's gateway to build, and
// nothing else: every other image is one its producer publishes, by the digest
// the recipe's lock pins (ADR-0083). A recipe named three that nobody
// publishes, so a scaffold of it could not start.
test("each bundle of a recipe runs an image its lock pins by digest, but for the gateway's own, which is built here", async () => {
  const root = await readCluster(join(RECIPES, ".."));
  const built = gatewayHost(root).kind.external.image;
  for (const recipe of recipeNames()) {
    const { cluster, lock } = await readResolvedCluster(join(RECIPES, recipe));
    const images = cluster.bundles.map(({ name }) => {
      const { source, why } = decidedImage(lock ?? {}, name, cluster);
      assert.ok(source, `${recipe}: ${why}`);
      return source.ref;
    });
    assert.deepEqual([...new Set(images.filter((ref) => !parseImageRef(ref).digest))], [built], recipe);
  }
});

test("each input a recipe declares is one this repository's own cluster declares, as it declares it", async () => {
  const own = new Map((await readCluster(join(RECIPES, ".."))).inputs.map((input) => [input.name, input]));
  const read = [];
  for (const recipe of recipeNames()) {
    for (const input of (await readCluster(join(RECIPES, recipe))).inputs) {
      assert.deepEqual(input, own.get(input.name), `recipes/${recipe}: [inputs.${input.name}]`);
      read.push(input.name);
    }
  }
  assert.ok(new Set(read).size > 1, `the recipes declare ${read.join(", ")}`);
});

// CI calls the tools of this repository's own cluster (`compose-serves`), and
// of a recipe's where its gateway admits a call. So what it shows of a bundle
// holds for every recipe's of that name while the two are started alike. A
// recipe says where its bundles are placed. Its gateway reads the connections
// it has, and calls hosts outside the cluster only for a vault service, which
// no recipe declares.
test("each bundle a recipe shares with this repository's own cluster starts as it does there, and serves what it does", async () => {
  const cluster = await readCluster(join(RECIPES, ".."));
  const gateway = gatewayHost(cluster).name;
  const started = ({ name, tier, kind: { external }, ports, ...rest }) => ({
    tier, ports, worker: rest.workerdServiceName, external: name === gateway ? { ...external, env: [], outside: "" } : external,
  });
  const own = new Map(cluster.bundles.map((bundle) => [bundle.name, started(bundle)]));
  const read = new Set();
  for (const recipe of recipeNames()) {
    for (const bundle of (await readCluster(join(RECIPES, recipe))).bundles) {
      if (!own.has(bundle.name)) continue;
      assert.deepEqual(started(bundle), own.get(bundle.name), `recipes/${recipe}: bundle "${bundle.name}"`);
      read.add(bundle.name);
    }
  }
  assert.deepEqual([...read].sort(), [...own.keys()].sort());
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
  // It declares no input. One that does needs the lock `cloister cluster
  // resolve` writes first, and is refused until it has it (ADR-0026).
  writeFileSync(join(root, "new", "cluster.toml"), readFileSync(join(RECIPES, "multi-tenant-smoke", "cluster.toml"), "utf8"));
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
