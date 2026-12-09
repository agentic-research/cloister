#!/usr/bin/env node
// `cloister init` scaffold subcommand (cloister-ca1dab).
//
// Usage:
//   cloister init --recipe <name> --out <dir> [--port N] [--force]
//   cloister init --recipe <name> --out <dir>
//
// Lays a known-good starter manifest down into <out>. Recipes live
// verbatim under `recipes/<name>/` at the repo root — no codegen at
// runtime, just file copies with optional port substitution.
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
import { publishedPort } from "../lib/cluster/http-networks.mjs";
import { fileURLToPath } from "node:url";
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
 * Files every recipe ships, as paths under the recipe's directory.
 *
 * cluster.toml is the declaration. gateway/gateway.json (the gateway's
 * declaration, ADR-0090) and cluster.compose.yaml are what `cloister cluster
 * generate` writes from it, and `recipes:check` holds each recipe's to what its
 * cluster.toml renders (ADR-0087), so a scaffold runs as copied.
 */
export const RECIPE_FILES = Object.freeze([
  "cluster.compose.yaml",
  "cluster.toml",
  "gateway/gateway.json",
  "README.md",
]);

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
 * @param {{recipesRoot?: string, log?: (s: string) => void}} [runOpts]
 * @returns {string[]}
 */
export function runInit(opts, runOpts = {}) {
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
  if (existsSync(outDir)) {
    const entries = readdirSync(outDir);
    if (entries.length > 0 && !opts.force) {
      throw new UsageError(
        `--out target exists and is not empty: ${outDir} (pass --force to overwrite)`,
      );
    }
  } else {
    mkdirSync(outDir, { recursive: true });
  }

  // Copy + optionally template the recipe files.
  const written = [];
  for (const filename of RECIPE_FILES) {
    const src = join(srcDir, filename);
    if (!existsSync(src)) {
      // README.md is the only file we permit to be missing; everything
      // else in RECIPE_FILES is mandatory. cluster.toml is the post
      // ADR-0031-Phase-3 operator surface and is required for every
      // recipe in the cloister-6b572a shape.
      if (filename === "README.md") continue;
      throw new UsageError(
        `recipe ${opts.recipe} is missing required file: ${filename}`,
      );
    }
    let body = readFileSync(src, "utf8");
    if (opts.port !== null) {
      body = applyPortSubstitution(body, opts.port, filename);
    }
    const dst = join(outDir, filename);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, body);
    written.push(dst);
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
    const dst = join(outDir, filename);
    writeFileSync(dst, readFileSync(src, "utf8"));
    written.push(dst);
  }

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
 * Replace the default port (8787) wherever it appears in `body`.
 *
 * We don't try a full structural rewrite; the recipes only mention
 * :8787 in cluster.compose.yaml. Plain string replace is correct
 * here — if a recipe grows new port references that shouldn't be
 * remapped, exempt them by writing a non-8787 sentinel in the recipe.
 *
 * @param {string} body
 * @param {number} port
 * @param {string} filename
 * @returns {string}
 */
export function applyPortSubstitution(body, port, filename) {
  if (port === 8787) return body;
  if (filename === "cluster.compose.yaml") {
    // The host half only: the container's listening port stays 8787,
    // because that is what the image binds inside. The text to replace is
    // built by the emitter's own function, and finding none of it is an
    // error: a recipe that asked for another port and silently kept 8787
    // would start on the wrong one.
    const emitted = publishedPort(8787, 8787);
    if (!body.includes(emitted)) {
      throw new UsageError(`--port ${port}: ${filename} publishes no port as ${emitted}, so there is nothing to move to ${port}`);
    }
    return body.replaceAll(emitted, publishedPort(port, 8787));
  }
  // For other files, leave the body alone: no other file a recipe ships
  // publishes a port. READMEs mention 8787 prosaically; leaving them is fine.
  return body;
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
  log("  -p, --port <N>        Override the gateway host port (default 8787)");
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
 * @returns {number}
 */
export function main(argv, deps = {}) {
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
    runInit(opts, { ...deps, log });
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
  process.exit(main(process.argv.slice(2)));
}
