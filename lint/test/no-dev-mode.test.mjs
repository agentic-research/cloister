// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:no-dev-mode (ADR-0042, ADR-0053): no configuration this repository
// ships for a deployment turns dev mode on, read by each format's parser.
//
// The rail used to match text against /CLOISTER_MODE[^\n]*\bdev\b/i. The
// workerd cases below include the two that passed it, a binding written over
// two lines and one whose text is a constant, and a comment that failed it.
//
// Run with: node --test lint/test/no-dev-mode.test.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";

import { listRecipes } from "../../cli/commands/init.mjs";
import { gatewayHost } from "../../cli/lib/cluster/gateway-host.mjs";
import { parseTomlToCluster } from "../../cli/lib/cluster/toml-to-cluster.mjs";
import { evalWorkerdConfig } from "../lib/workerd-config.mjs";
import { clusterProblems, noDevModeProblems, workerdProblems, wranglerProblems } from "../no-dev-mode.mjs";
import { repository } from "./fixtures/repository.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Evaluate `source`, a workerd config, against the repository's workerd schema. */
function evalSource(source) {
  const dir = mkdtempSync(join(tmpdir(), "no-dev-mode-test-"));
  try {
    const file = join(dir, "config.capnp");
    writeFileSync(file, source);
    return evalWorkerdConfig(file, ROOT);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const WORKER = `compatibilityDate = "2025-01-01", modules = [ ( name = "w.js", esModule = "export default {}" ) ]`;

/** A config of one Worker per entry, each with the bindings written after its name. */
const config = (workers) =>
  `using Workerd = import "/workerd/workerd.capnp";\n` +
  `const mode :Text = "dev";\n` +
  `const config :Workerd.Config = (\n  services = [\n` +
  workers.map(([name, bindings]) => `    ( name = "${name}", worker = ( ${WORKER}, bindings = [ ${bindings} ] ) )`).join(",\n") +
  `\n  ]\n);\n`;

/** The Workers a list of problems names, sorted. */
const workersNamed = (problems) => problems.map((p) => p.match(/Worker "([^"]+)"/)[1]).sort();

test("the configurations this repository ships set no dev mode, and the rail reads each of them", async () => {
  const { problems, read } = await noDevModeProblems(ROOT);
  assert.deepEqual(problems, []);
  const recipes = listRecipes(join(ROOT, "recipes"));
  assert.ok(recipes.length > 0, "cloister init lists no recipe, so no recipe's environment was read");
  // The gateway's config of each directory whose cluster runs the gateway,
  // read from cluster.toml here, and not from what the rail found on disk.
  const rendered = [];
  for (const directory of [".", ...recipes.map((r) => `recipes/${r}`)]) {
    const cluster = await parseTomlToCluster(readFileSync(join(ROOT, directory, "cluster.toml"), "utf8"));
    if (gatewayHost(cluster) !== null) rendered.push(directory === "." ? "gateway/config.capnp" : `${directory}/gateway/config.capnp`);
  }
  assert.ok(rendered.includes("gateway/config.capnp"), "this repository's cluster runs no gateway, so no workerd config was read");
  assert.deepEqual(
    read.map((r) => r.file),
    ["cluster.toml", ...recipes.map((r) => `recipes/${r}/cluster.toml`), ...rendered, "wrangler.toml"],
  );
  // A file the rail read nothing from would pass for want of anything to read.
  const entries = Object.fromEntries(read.map((r) => [r.file, r.entries]));
  for (const file of rendered) assert.ok(entries[file] > 0, `no binding was read from ${file}`);
  assert.ok(entries["wrangler.toml"] > 0, "no var was read from wrangler.toml");
  assert.ok(entries["cluster.toml"] > 0, "no env row was read from cluster.toml");
});

test("the rail's script passes on this tree and names each configuration it read", () => {
  const out = execFileSync(process.execPath, ["lint/no-dev-mode.mjs"], { cwd: ROOT, encoding: "utf8" });
  assert.match(out, /^lint-no-dev-mode: OK — no dev mode in /);
  assert.match(out, /cluster\.toml \(\d+ env row\(s\)\)/);
  assert.match(out, /, gateway\/config\.capnp \(\d+ binding\(s\)\)/);
  assert.match(out, /wrangler\.toml \(\d+ var\(s\)\)/);
});

test('a workerd config that binds CLOISTER_MODE is refused unless the binding is the text "prod", however it is written', () => {
  const evaluated = evalSource(config([
    ["one-line", `( name = "CLOISTER_MODE", text = "dev" )`],
    ["two-lines", `( name = "CLOISTER_MODE",\n        text = "dev" )`],
    ["constant", `( name = "CLOISTER_MODE", text = .mode )`],
    ["environment", `( name = "CLOISTER_MODE", fromEnvironment = "CLOISTER_MODE" )`],
    ["json", `( name = "CLOISTER_MODE", json = "\\"prod\\"" )`],
    ["staging", `( name = "CLOISTER_MODE", text = "staging" )`],
    ["prod", `( name = "CLOISTER_MODE", text = "prod" )`],
    ["unbound", `\n        # CLOISTER_MODE = "dev" in a comment binds nothing\n        ( name = "INTERLACE_ROOT_PUBKEY", text = "" )`],
  ]));
  const problems = workerdProblems(evaluated, "c.capnp");
  assert.deepEqual(workersNamed(problems), ["constant", "environment", "json", "one-line", "staging", "two-lines"]);
  assert.ok(
    problems.includes('c.capnp: Worker "environment" binds CLOISTER_MODE as fromEnvironment; a deployment leaves it unbound or binds the text "prod"'),
    problems.join("\n"),
  );
  assert.ok(
    problems.includes('c.capnp: Worker "two-lines" binds CLOISTER_MODE to text other than "prod"; a deployment leaves it unbound or binds the text "prod"'),
    problems.join("\n"),
  );
});

test("a workerd config that binds a DEV_ key is refused, whatever its value", () => {
  const evaluated = evalSource(config([
    ["placeholder", `( name = "DEV_CA_MASTER", text = "" )`],
    ["passthrough", `( name = "DEV_RUN_SERVICE", text = "svc" )`],
    ["environment", `( name = "DEV_RECEIPT_SIGNER_TOKEN", fromEnvironment = "DEV_RECEIPT_SIGNER_TOKEN" )`],
    ["clean", `( name = "INTERLACE_ROOT_PUBKEY", text = "" )`],
  ]));
  const problems = workerdProblems(evaluated, "c.capnp");
  assert.deepEqual(workersNamed(problems), ["environment", "passthrough", "placeholder"]);
  assert.ok(
    problems.includes(`c.capnp: Worker "passthrough" binds DEV_RUN_SERVICE, a dev seam's input, which only a dev run supplies`),
    problems.join("\n"),
  );
});

test('wrangler.toml: CLOISTER_MODE is absent or the string "prod" in every environment, no DEV_ var is set, and keep_vars is refused', () => {
  const doc = parseToml(`
keep_vars = false

[vars]
CLOISTER_MODE = "prod"
# CLOISTER_MODE = "dev" in a comment sets nothing
INTERLACE_ROOT_PUBKEY = ""

[env.staging]
vars = { CLOISTER_MODE = "dev" }

[env.object.vars]
CLOISTER_MODE = { mode = "prod" }

[env.dashboard]
keep_vars = true

[env.seed.vars]
DEV_RECEIPT_SIGNER_TOKEN = ""

[env.text]
vars = "CLOISTER_MODE=dev"
`);
  assert.deepEqual(wranglerProblems(doc, "w.toml"), [
    'w.toml: [env.staging] vars sets CLOISTER_MODE to something other than the string "prod"',
    'w.toml: [env.object] vars sets CLOISTER_MODE to something other than the string "prod"',
    "w.toml: [env.dashboard] keep_vars = true keeps the vars set in Cloudflare's dashboard on each deploy, CLOISTER_MODE among them",
    "w.toml: [env.seed] vars sets DEV_RECEIPT_SIGNER_TOKEN, a dev seam's input, which only a dev run supplies",
    "w.toml: [env.text] vars is not a table, so its vars cannot be read",
  ]);
  assert.deepEqual(wranglerProblems(parseToml(`keep_vars = true\n[vars]\nCLOISTER_MODE = "dev"\n`), "w.toml"), [
    "w.toml: keep_vars = true keeps the vars set in Cloudflare's dashboard on each deploy, CLOISTER_MODE among them",
    'w.toml: vars sets CLOISTER_MODE to something other than the string "prod"',
  ]);
});

/** A cluster.toml with a bundle for each of `bundles`, its name and its one env row. */
const clusterOf = (...bundles) =>
  `[metadata]\nname = "t"\nversion = "0.1.0"\n\n` +
  bundles.map(([name, env]) =>
    `[[bundles]]\nname = "${name}"\nkind = "external"\ntier = "cluster"\n[bundles.external]\nimage = "a:1"\n` +
    `[[bundles.external.env]]\n${env}\n`).join("");

test("a recipe is read once it has a cluster.toml, whatever else it does not ship yet", async (t) => {
  const root = repository(t, {
    "cluster.toml": clusterOf(["prod", `name = "CLOISTER_MODE"\nvalue = "prod"`]),
    "recipes/new/cluster.toml": clusterOf(["dev", `name = "CLOISTER_MODE"\nvalue = "dev"`]),
    "wrangler.toml": `name = "t"\n`,
  });
  const { problems, read } = await noDevModeProblems(root);
  assert.deepEqual(read.map((r) => r.file), ["cluster.toml", "recipes/new/cluster.toml", "wrangler.toml"]);
  assert.deepEqual(problems, [
    'recipes/new/cluster.toml: bundle "dev" sets CLOISTER_MODE to something other than "prod"; a deployment leaves it unset or sets the literal "prod"',
  ]);
});

test('cluster.toml: an env row sets CLOISTER_MODE only to the literal "prod", and no env row sets a DEV_ key', async () => {
  const cluster = await parseTomlToCluster(clusterOf(
    ["dev", `name = "CLOISTER_MODE"\nvalue = "dev"`],
    ["prod", `name = "CLOISTER_MODE"\nvalue = "prod"`],
    ["secret", `name = "CLOISTER_MODE"\nsecret = "mode"`],
    ["seed", `name = "DEV_RUN_SERVICE"\nvalue = "svc"`],
  ));
  assert.deepEqual(clusterProblems(cluster, "c.toml"), [
    'c.toml: bundle "dev" sets CLOISTER_MODE to something other than "prod"; a deployment leaves it unset or sets the literal "prod"',
    'c.toml: bundle "secret" sets CLOISTER_MODE from a secret; a deployment leaves it unset or sets the literal "prod"',
    "c.toml: bundle \"seed\" sets DEV_RUN_SERVICE, a dev seam's input, which only a dev run supplies",
  ]);
  // A placement may read from a secret what the row gives as text.
  const placed = await parseTomlToCluster(
    clusterOf(["here", `name = "CLOISTER_MODE"\nvalue = "prod"`]) +
      `[[bundles.placements]]\nenv = "local"\nkind = "kubernetes"\n[[bundles.placements]]\nenv = "cloud"\nkind = "kubernetes"\n` +
      `[[bundles.placements.secrets]]\nvariable = "CLOISTER_MODE"\nsecret = "mode"\n`,
  );
  assert.deepEqual(clusterProblems(placed, "c.toml"), [
    'c.toml: bundle "here" sets CLOISTER_MODE from a secret; a deployment leaves it unset or sets the literal "prod"',
  ]);
  // A row bound to a connection, and a Worker's rows, which the parser keeps
  // under the bundle's other kind.
  const rows = {
    bundles: [
      { name: "bound", kind: { external: { env: [{ name: "CLOISTER_MODE", value: "", connection: "peer", secret: "" }] } } },
      { name: "worker", kind: { workerd: { env: [{ name: "DEV_RUN_PEER", value: "", connection: "peer", secret: "" }] } } },
    ],
  };
  assert.deepEqual(clusterProblems(rows, "c.toml"), [
    `c.toml: bundle "bound" sets CLOISTER_MODE to a connection's address; a deployment leaves it unset or sets the literal "prod"`,
    "c.toml: bundle \"worker\" sets DEV_RUN_PEER, a dev seam's input, which only a dev run supplies",
  ]);
});
