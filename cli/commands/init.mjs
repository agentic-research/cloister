#!/usr/bin/env node
// `cloister init` scaffold subcommand (cloister-ca1dab).
//
// Usage:
//   cloister init --recipe <name> --out <dir> [--port N] [--force]
//   cloister init --recipe <name> --out <dir>
//
// Lays a known-good starter cluster down into <out>: the recipe's
// `cluster.toml` and README, and what that `cluster.toml` renders there
// (`gateway/gateway.json`, `cluster.compose.yaml`), rendered by the function
// `cloister cluster generate` runs. `--port N` publishes the recipe's edge
// port on host port N, which the scaffold's `cluster.toml` declares
// (ADR-0069 §2, amendment 2026-12-09), so every file in the scaffold says
// the same thing and `cluster up` runs it.
//
// Recipes are discovered at runtime by listing the `recipes/` directory
// next to the script. A recipe is a directory with a `cluster.toml` and a
// `README.md`, and what `task recipes:generate` writes from the first
// (`gateway/gateway.json`, `cluster.compose.yaml`; ADR-0087, ADR-0090); no
// CLI changes needed.
//
// The CLI is hand-rolled (no commander/yargs dep) — the surface is
// small enough that pulling in a parser would be more cost than value.
// Lives in `cli/` rather than the Worker bundle under `src/` because it uses
// Node filesystem and process APIs.

import {
  readdirSync,
  statSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { resolve, join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { clusterToToml } from "../lib/cluster/cluster-to-toml.mjs";
import { COMPOSE_ENV, checkableBundle, publishedPorts } from "../lib/cluster/connections.mjs";
import { ClusterGenerationError, generateClusterArtifacts } from "../lib/cluster/generate.mjs";
import { parseTomlToCluster } from "../lib/cluster/toml-to-cluster.mjs";
import { startedAsScript } from "../lib/started-as-script.mjs";

// ── Recipe discovery ──────────────────────────────────────────────────────

// Recipes live at <repo-root>/recipes/. findRecipesRoot deliberately walks up
// from this product module so source and installed layouts share one path.
const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Walk up from `start` looking for a directory containing both
 * `recipes/` and `package.json`. Returns the first match or null.
 *
 * Exported so tests can override the search root.
 *
 * @param {string} start
 * @returns {string | null}
 */
export function findRecipesRoot(start) {
  let cur = start;
  // Cap the walk so a misconfigured invocation doesn't hit / and beyond.
  for (let i = 0; i < 8; i++) {
    const recipes = join(cur, "recipes");
    const pkg = join(cur, "package.json");
    if (existsSync(recipes) && existsSync(pkg)) return recipes;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Files copied from the recipe into a scaffold, as paths under the recipe's
 * directory: the declaration and its README (which a recipe may leave out).
 *
 * What the declaration renders (gateway/gateway.json, the gateway's
 * declaration, ADR-0090, and cluster.compose.yaml) is not copied. It is
 * rendered in the scaffold by the function `cloister cluster generate` runs,
 * so it is what the scaffold's own cluster.toml renders there, and its lock
 * when it has one: what `cluster up` holds it to.
 */
export const RECIPE_FILES = Object.freeze(["cluster.toml", "README.md"]);

/**
 * Files copied into every scaffold from `recipes/_shared/`, regardless of
 * recipe.
 *
 * The Taskfile is here rather than per-recipe because it contains no
 * recipe-specific content — it is a door onto `cloister <verb>`, and four
 * copies of it would be four things to keep in step. It ships because a
 * scaffold WITHOUT one told operators to run `task cluster:up` in a directory
 * where `task` finds no Taskfile at all.
 */
export const SHARED_FILES = Object.freeze(["Taskfile.yml"]);

/**
 * Return the list of recipe names available under <recipesRoot>.
 *
 * @param {string} recipesRoot
 * @returns {string[]}
 */
export function listRecipes(recipesRoot) {
  if (!existsSync(recipesRoot)) return [];
  return readdirSync(recipesRoot)
    .filter((name) => {
      const full = join(recipesRoot, name);
      if (!statSync(full).isDirectory()) return false;
      // A valid recipe ships at least:
      //   - cluster.toml          (the declaration)
      //   - gateway/gateway.json  (the gateway's declaration, ADR-0090)
      //   - cluster.compose.yaml  (compose topology)
      // The last two are rendered anew in a scaffold. A recipe ships them so
      // it can be read where it lives, and is listed once it does
      // (gen/recipes.mjs).
      return (
        existsSync(join(full, "cluster.toml")) &&
        existsSync(join(full, "gateway", "gateway.json")) &&
        existsSync(join(full, "cluster.compose.yaml"))
      );
    })
    .sort();
}

// ── Arg parsing ───────────────────────────────────────────────────────────

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

/**
 * @param {readonly string[]} argv
 * @returns {{recipe: string|null, out: string|null, port: number|null, force: boolean, help: boolean}}
 */
export function parseArgs(argv) {
  const opts = {
    recipe: null,
    out: null,
    port: null,
    force: false,
    help: false,
  };

  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      opts.help = true;
      i++;
      continue;
    }
    if (a === "--force") {
      opts.force = true;
      i++;
      continue;
    }
    if (a === "--recipe" || a === "-r") {
      opts.recipe = argv[i + 1] ?? null;
      i += 2;
      continue;
    }
    if (a === "--out" || a === "-o") {
      opts.out = argv[i + 1] ?? null;
      i += 2;
      continue;
    }
    if (a === "--port" || a === "-p") {
      const raw = argv[i + 1] ?? "";
      const n = Number.parseInt(raw, 10);
      if (!Number.isFinite(n) || n <= 0 || n > 65535) {
        throw new UsageError(
          `invalid --port value: ${JSON.stringify(raw)} (must be 1..65535)`,
        );
      }
      opts.port = n;
      i += 2;
      continue;
    }
    // `=` form support: --recipe=foo
    if (a.startsWith("--recipe=")) {
      opts.recipe = a.slice("--recipe=".length);
      i++;
      continue;
    }
    if (a.startsWith("--out=")) {
      opts.out = a.slice("--out=".length);
      i++;
      continue;
    }
    if (a.startsWith("--port=")) {
      const raw = a.slice("--port=".length);
      const n = Number.parseInt(raw, 10);
      if (!Number.isFinite(n) || n <= 0 || n > 65535) {
        throw new UsageError(
          `invalid --port value: ${JSON.stringify(raw)} (must be 1..65535)`,
        );
      }
      opts.port = n;
      i++;
      continue;
    }
    throw new UsageError(`unknown argument: ${a}`);
  }

  return opts;
}

// ── Scaffold logic ────────────────────────────────────────────────────────

/**
 * Run the init command. Returns the list of files written (absolute
 * paths). Throws UsageError on bad args / known-bad inputs.
 *
 * @param {{recipe: string|null, out: string|null, port: number|null, force: boolean, help: boolean}} opts
 * @param {{recipesRoot?: string, log?: (s: string) => void, warn?: (s: string) => void, env?: NodeJS.ProcessEnv}} [runOpts]
 * @returns {Promise<string[]>}
 */
export async function runInit(opts, runOpts = {}) {
  const log = runOpts.log ?? ((s) => console.log(s));

  const recipesRoot = runOpts.recipesRoot ?? findRecipesRoot(HERE);
  if (!recipesRoot) {
    throw new UsageError(
      "could not locate the recipes/ directory — run this CLI from inside the cloister repo, or pass an explicit recipesRoot",
    );
  }

  const known = listRecipes(recipesRoot);

  if (!opts.recipe) {
    throw new UsageError(
      `--recipe is required. Known recipes: ${known.join(", ") || "(none found)"}`,
    );
  }
  if (!known.includes(opts.recipe)) {
    throw new UsageError(
      `unknown recipe: ${JSON.stringify(opts.recipe)}. Known: ${known.join(", ")}`,
    );
  }
  if (!opts.out) {
    throw new UsageError("--out is required (target directory)");
  }

  const outDir = resolve(opts.out);
  const srcDir = join(recipesRoot, opts.recipe);

  // Refuse to clobber an existing non-empty directory unless --force.
  if (existsSync(outDir) && readdirSync(outDir).length > 0 && !opts.force) {
    throw new UsageError(
      `--out target exists and is not empty: ${outDir} (pass --force to overwrite)`,
    );
  }

  // The declaration, with the host port --port names, before anything is
  // written: a refusal leaves no scaffold behind.
  const source = readFileSync(join(srcDir, "cluster.toml"), "utf8");
  const declaration = opts.port === null ? source : await withHostPort(source, opts.port, opts.recipe);

  mkdirSync(outDir, { recursive: true });
  const written = [];
  const write = (filename, body) => {
    const dst = join(outDir, filename);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, body);
    written.push(dst);
  };
  for (const filename of RECIPE_FILES) {
    if (filename === "cluster.toml") {
      write(filename, declaration);
      continue;
    }
    // A recipe may leave out its README; listRecipes holds the rest.
    const src = join(srcDir, filename);
    if (existsSync(src)) write(filename, readFileSync(src, "utf8"));
  }

  // Shared files — recipe-independent, so they live once under recipes/_shared/
  // rather than being copied into each recipe. Mandatory: a scaffold without the
  // Taskfile is the state that shipped, where the README and the CLI both told
  // you to run `task cluster:up` in a directory `task` could not read.
  const sharedDir = join(recipesRoot, "_shared");
  for (const filename of SHARED_FILES) {
    const src = join(sharedDir, filename);
    if (!existsSync(src)) {
      throw new UsageError(
        `recipes/_shared is missing required file: ${filename} — every scaffold ships it, ` +
        `so a scaffolded cluster is runnable with the same verbs as this repo's`,
      );
    }
    write(filename, readFileSync(src, "utf8"));
  }

  // What the declaration renders, rendered here.
  let generated;
  try {
    generated = await generateClusterArtifacts({
      root: outDir,
      env: runOpts.env ?? process.env,
      warn: runOpts.warn ?? ((s) => console.warn(s)),
    });
  } catch (error) {
    if (error instanceof ClusterGenerationError) throw new UsageError(error.message);
    throw error;
  }
  written.push(...[generated.files.gateway, generated.files.gatewayConfig, generated.files.compose].filter((f) => f !== null));

  // Print next-steps banner.
  log("");
  log(`Scaffolded recipe ${JSON.stringify(opts.recipe)} into ${outDir}`);
  log("Files written:");
  for (const f of written) log(`  - ${relative(outDir, f)}`);
  log("");
  log("Next steps:");
  log(`  cd ${outDir}`);
  log("  task up              # bring the cluster up (compose)");
  log("  task down            # stop it; volumes are preserved");
  log("");
  log("  # …or without go-task:");
  log("  cloister cluster up --dir .");

  return written;
}

/**
 * The recipe's cluster.toml with its edge port published on host port
 * `port`, in canonical form: the bundle's compose placement row names it as
 * that port's `hostPort` (ADR-0069 §2, amendment 2026-12-09). The bundle keeps
 * listening on the port's own number, and its peers keep dialling it there.
 *
 * A recipe publishes one port on the host, its gateway's, and that is the one
 * `--port` moves. One that publishes none or several is refused: which port
 * to move is not a guess. The row is the recipe's own: a bundle with no
 * placement rows runs in every environment, and a row would narrow it to the
 * environments its rows name, which only the recipe can say. So the port's
 * bundle must declare its compose placement, and only that row's hostPort
 * changes.
 *
 * @param {string} source the recipe's cluster.toml
 * @param {number} port
 * @param {string} recipe its name, for the refusals
 * @returns {Promise<string>}
 */
export async function withHostPort(source, port, recipe) {
  const cluster = structuredClone(await parseTomlToCluster(source));
  const published = publishedPorts(cluster.bundles.map(checkableBundle), COMPOSE_ENV);
  if (published.length !== 1) {
    throw new UsageError(published.length === 0
      ? `--port ${port}: recipe ${recipe} publishes no port on the host (no port of a bundle it runs in compose is expose = "edge"), so there is nothing to publish on ${port}`
      : `--port ${port}: recipe ${recipe} publishes ${published.length} ports on the host (${published.map((p) => `${p.bundle}.${p.name}`).join(", ")}), and --port moves one. Name each one's hostPort in its compose placement row in cluster.toml`);
  }
  const [edge] = published;
  if (edge.hostPort === port) return source;
  const bundle = cluster.bundles.find((b) => b.name === edge.bundle);
  const row = (bundle.placements ?? []).find((p) => p.env === COMPOSE_ENV);
  if (!row) {
    throw new UsageError(
      `--port ${port}: "${edge.bundle}" publishes port "${edge.name}" on the host, and its hostPort is declared in its placement row ` +
        `for env "${COMPOSE_ENV}", which recipe ${recipe} does not write. A bundle with no rows runs in every environment, and a row ` +
        `would narrow it to the ones its rows name, which only the recipe can say. Declare the row in the recipe's cluster.toml`,
    );
  }
  // A constructed placement's row sets only hostPort; 0 is the port's own.
  const hostPort = port === edge.listen ? 0 : port;
  const others = (row.ports ?? []).filter((p) => p.name !== edge.name);
  row.ports = hostPort === 0 ? others : [...others, { name: edge.name, hostPort }];
  const declaration = clusterToToml(cluster);
  try {
    await parseTomlToCluster(declaration);
  } catch (error) {
    throw new UsageError(`--port ${port}: ${error.message}`);
  }
  return declaration;
}

// ── Help text ─────────────────────────────────────────────────────────────

/**
 * @param {(s: string) => void} log
 * @param {string | null} recipesRoot
 */
function printHelp(log, recipesRoot) {
  log("Usage: cloister init --recipe <name> --out <dir> [--port N] [--force]");
  log("");
  log("Scaffold a known-good starter cluster from a curated recipe.");
  log("");
  log("Options:");
  log("  -r, --recipe <name>   Recipe name (required)");
  log("  -o, --out <dir>       Output directory (required; must not exist or be empty)");
  log("  -p, --port <N>        Publish the recipe's edge port on host port N, declared in");
  log("                        the scaffold's cluster.toml (default: the port's own number)");
  log("      --force           Overwrite an existing non-empty --out");
  log("  -h, --help            Show this help");
  log("");
  if (recipesRoot) {
    const recipes = listRecipes(recipesRoot);
    log("Known recipes:");
    if (recipes.length === 0) {
      log("  (none — recipes/ is empty)");
    } else {
      for (const r of recipes) log(`  - ${r}`);
    }
  } else {
    log("(no recipes/ directory located)");
  }
}

// ── Entrypoint ────────────────────────────────────────────────────────────

/**
 * Accepts either:
 *   - `init --recipe X --out Y ...` (proper subcommand form), or
 *   - `--recipe X --out Y ...`      (legacy bare form, for `node cli/commands/init.mjs`).
 *
 * Only one subcommand exists today (`init`). When future subcommands
 * land (`add`, `scaffold`, etc.) extend the dispatch below.
 *
 * @param {readonly string[]} argv
 * @param {{log?: (s: string) => void, errLog?: (s: string) => void}} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const log = deps.log ?? ((s) => console.log(s));
  const errLog = deps.errLog ?? ((s) => console.error(s));
  // Top-level --help / -h.
  if (argv[0] === "--help" || argv[0] === "-h") {
    const recipesRoot = findRecipesRoot(HERE);
    printHelp(log, recipesRoot);
    return 0;
  }

  // Strip an `init` subcommand if present; flag-only invocations still
  // route to runInit.
  const rest = argv[0] === "init" ? argv.slice(1) : argv;

  let opts;
  try {
    opts = parseArgs(rest);
  } catch (e) {
    if (e instanceof UsageError) {
      errLog(`error: ${e.message}`);
      return 2;
    }
    throw e;
  }

  if (opts.help) {
    const recipesRoot = findRecipesRoot(HERE);
    printHelp(log, recipesRoot);
    return 0;
  }

  try {
    await runInit(opts, { ...deps, log });
    return 0;
  } catch (e) {
    if (e instanceof UsageError) {
      errLog(`error: ${e.message}`);
      return 2;
    }
    throw e;
  }
}

// Run when invoked directly (handles both `node cli-init.mjs` and import).
const invokedDirectly = startedAsScript(import.meta.url);

if (invokedDirectly) {
  // Drop `node` + script path; pass the rest to main.
  process.exitCode = await main(process.argv.slice(2));
}
