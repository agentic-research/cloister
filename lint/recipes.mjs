#!/usr/bin/env node
/**
 * lint/recipes.mjs — recipe smoke validation (cloister-449f82
 * Phase 1+2, cloister-6b572a / ADR-0031 Phase 3).
 *
 * Why this exists:
 *
 *   Recipes under `recipes/&lt;name&gt;/` ship as the operator-facing canonical
 *   examples of how to declare a cluster. Without a CI gate, manifest
 *   schema changes / backend-kind renames / canonical-doc additions can
 *   silently break a recipe nobody's testing.
 *
 *   Phase 1 catches the cheap drift surface — file-presence + the
 *   canonical-link convention.
 *
 *   Phase 2 (ADR-0090) reads each recipe's gateway/gateway.json with the
 *   function the gateway reads it with when it starts
 *   (`readGatewayDeclaration`), so a recipe ships a declaration its gateway
 *   serves. Opt-out via `LINT_RECIPES_SKIP_DECLARATION=1` for the unit
 *   harness.
 *
 *   Phase 3 (cloister-6b572a / ADR-0031): drive each recipe's
 *   `cluster.toml` through `parseTomlToCluster`. Opt-out via
 *   `LINT_RECIPES_SKIP_TOML_PARSE=1`.
 *
 *   That each file a recipe ships is what its cluster.toml renders is
 *   `recipes:check`'s (gen/recipes.mjs), which replaced this rail's
 *   cloister.capnp drift gate (ADR-0087).
 *
 * Wire:
 *
 *   Exit 0 — every recipe satisfies the Phase 1 contract.
 *   Exit 1 — at least one recipe is missing a required file or
 *            misses the canonical-link convention.
 *   Exit 2 — toolchain error (recipes/ dir missing, etc.).
 *
 * Env:
 *
 *   RECIPES_DIR — override the recipes root (used by tests).
 *                 Defaults to <repo>/recipes/.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { GATEWAY_DECLARATION, loadGatewayCode } from "../cli/lib/cluster/emit-gateway.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const RECIPES_DIR = process.env.RECIPES_DIR
  ? resolve(process.env.RECIPES_DIR)
  : resolve(REPO_ROOT, "recipes");

// Lazy import — only loaded if at least one recipe ships a cluster.toml.
// `parseTomlToCluster` lives next to this script; importing it pulls in
// `../src/generated/cluster.zod.ts` (a TS file). Tests that synthesize
// pure-fixture recipe trees don't need this and would fail on missing
// generated files in non-cloister harnesses; the lazy import keeps the
// Phase 1/2 happy path independent of the Phase 3 toml-parse check.
let _parseTomlToCluster = null;
async function getParseTomlToCluster() {
  if (_parseTomlToCluster === null) {
    const mod = await import(resolve(HERE, "../cli/lib/cluster/toml-to-cluster.mjs"));
    _parseTomlToCluster = mod.parseTomlToCluster;
  }
  return _parseTomlToCluster;
}

class ToolchainError extends Error {}

// ── Contract ─────────────────────────────────────────────────────────────

// A recipe is a directory with a cluster.toml (gen/recipes.mjs), and its
// README is what `cloister init` users read first.
const REQUIRED_FILES = ["README.md", "cluster.toml"];

/**
 * Canonical reference pages that recipe READMEs SHOULD link to, per
 * the convention shipped under cloister-9d4555 + cloister-9d602f.
 * Soft-required: warn (not block) if a recipe README doesn't link to
 * at least one of these — some recipes are too minimal to need the
 * full topology table. Phase 2 can tighten if drift becomes painful.
 */
const CANONICAL_REFS = [
  "docs/reference/bundle-topology.md",
  "docs/reference/backend-kinds.md",
];

function discoverRecipes() {
  if (!existsSync(RECIPES_DIR) || !statSync(RECIPES_DIR).isDirectory()) {
    throw new ToolchainError(`recipes dir not found at ${RECIPES_DIR}`);
  }
  return readdirSync(RECIPES_DIR, { withFileTypes: true })
    // `_`-prefixed directories are NOT recipes. `recipes/_shared/` holds files
    // every scaffold ships regardless of recipe (the Taskfile that makes a
    // scaffolded cluster runnable), so it has no cluster.toml and would fail
    // every recipe rule. Same convention as the leading dot, one character
    // apart, and chosen so the exclusion is visible in the directory listing
    // rather than living only in a filter.
    .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !d.name.startsWith("_"))
    .map((d) => ({ name: d.name, path: join(RECIPES_DIR, d.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Phase 2 (ADR-0090): the recipe's gateway/gateway.json, read as the
 * gateway reads it when it starts. A scaffold's gateway serves this file,
 * so a declaration the gateway refuses is a recipe that does not start.
 *
 * Opt-out env: `LINT_RECIPES_SKIP_DECLARATION=1` (used by the unit test
 * harness for fixtures about the other phases).
 *
 * Returns a violation string, or null.
 */
async function declarationCheckRecipe(recipe) {
  if (process.env.LINT_RECIPES_SKIP_DECLARATION === "1") return null;
  const file = join(recipe.path, GATEWAY_DECLARATION);
  if (!existsSync(file)) {
    return `missing ${GATEWAY_DECLARATION}, the gateway's declaration: \`task recipes:generate\` writes it from cluster.toml (ADR-0090)`;
  }
  let json;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    return `${GATEWAY_DECLARATION} is not JSON: ${e.message}`;
  }
  try {
    const { readGatewayDeclaration, toolSchemas } = await loadGatewayCode();
    readGatewayDeclaration(json, toolSchemas);
    return null;
  } catch (e) {
    return `the gateway refuses ${GATEWAY_DECLARATION}: ${e.message}`;
  }
}

/**
 * Phase 3 (cloister-6b572a / ADR-0031): drive the recipe's `cluster.toml`
 * through the bidi pipeline's parse leg (`parseTomlToCluster`) and assert
 * it shapes cleanly into a validated Cluster. A recipe without one is
 * refused by the required-file check.
 *
 * Opt-out env: `LINT_RECIPES_SKIP_TOML_PARSE=1` (used by the unit test
 * harness — synthesized fixtures don't carry a valid Cluster schema).
 *
 * Failure surface: returns a string describing the parse error; null on
 * success / skip, so checkRecipe's violation-list mechanism handles it
 * uniformly.
 */
async function tomlParseCheckRecipe(recipe) {
  if (process.env.LINT_RECIPES_SKIP_TOML_PARSE === "1") return null;
  const toml = join(recipe.path, "cluster.toml");
  if (!existsSync(toml)) return null; // the required-file check reports it

  let tomlBody;
  try {
    tomlBody = readFileSync(toml, "utf8");
  } catch (e) {
    return `cluster.toml read failed: ${e.message}`;
  }

  try {
    const parse = await getParseTomlToCluster();
    await parse(tomlBody);
    return null;
  } catch (e) {
    // Trim multi-line zod errors to the first 5 lines for the violation
    // print — operators get the headline; the full body is one re-run away.
    const msg = String(e?.message ?? e).split("\n").slice(0, 5).join("\n        ");
    return `cluster.toml parse failed:\n        ${msg}`;
  }
}

async function checkRecipe(recipe) {
  const violations = [];
  const warnings = [];

  for (const file of REQUIRED_FILES) {
    if (!existsSync(join(recipe.path, file))) {
      violations.push(`missing required file: ${file}`);
    }
  }

  // Phase 2 (ADR-0090): the gateway's declaration reads as the gateway reads it.
  const declarationErr = await declarationCheckRecipe(recipe);
  if (declarationErr !== null) {
    violations.push(declarationErr);
  }

  // Phase 3 (cloister-6b572a / ADR-0031): parse the recipe's cluster.toml
  // through the bidi pipeline. Opt-out via `LINT_RECIPES_SKIP_TOML_PARSE=1`
  // for the unit test harness (synthesized fixture recipes don't carry a
  // valid schema).
  const tomlErr = await tomlParseCheckRecipe(recipe);
  if (tomlErr !== null) {
    violations.push(tomlErr);
  }

  // Canonical-link convention: soft-required (warn only).
  const readmePath = join(recipe.path, "README.md");
  if (existsSync(readmePath)) {
    const readme = readFileSync(readmePath, "utf8");
    const linksAny = CANONICAL_REFS.some((ref) => readme.includes(ref));
    if (!linksAny) {
      warnings.push(
        `README.md does not link to any canonical reference page. Per cloister-9d4555 + cloister-9d602f, ` +
        `recipes that declare bundles or backends should link to:\n` +
        CANONICAL_REFS.map((r) => `        - ${r}`).join("\n"),
      );
    }
  }

  return { recipe, violations, warnings };
}

// ── Run ──────────────────────────────────────────────────────────────────

let recipes;
try {
  recipes = discoverRecipes();
} catch (e) {
  if (e instanceof ToolchainError) {
    console.error(`lint-recipes: ${e.message}`);
    process.exit(2);
  }
  throw e;
}

if (recipes.length === 0) {
  console.error(`lint-recipes: no recipes found under ${RECIPES_DIR}`);
  process.exit(2);
}

const results = [];
for (const r of recipes) {
  results.push(await checkRecipe(r));
}
const totalViolations = results.reduce((n, r) => n + r.violations.length, 0);
const totalWarnings = results.reduce((n, r) => n + r.warnings.length, 0);

console.log(`lint-recipes: ${recipes.length} recipe(s) scanned`);
for (const r of results) {
  const rel = relative(REPO_ROOT, r.recipe.path);
  if (r.violations.length === 0 && r.warnings.length === 0) {
    console.log(`  ${String.fromCodePoint(0x2713)} ${rel}`);
    continue;
  }
  console.log(`  ${String.fromCodePoint(0x2717)} ${rel}`);
  for (const v of r.violations) {
    console.log(`      [BLOCK] ${v}`);
  }
  for (const w of r.warnings) {
    console.log(`      [WARN]  ${w}`);
  }
}

if (totalViolations > 0) {
  console.error(`\nlint-recipes: ${totalViolations} violation(s) across ${recipes.length} recipe(s) (cloister-449f82)`);
  process.exit(1);
}
if (totalWarnings > 0) {
  console.log(`\nlint-recipes: ${totalWarnings} warning(s) — exit 0 (warnings don't block)`);
}
process.exit(0);
