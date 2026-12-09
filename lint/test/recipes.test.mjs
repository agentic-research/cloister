// lint/test/recipes.test.mjs
//
// Run with:  node --test lint/test/recipes.test.mjs
//
// Contract tests for lint/recipes.mjs — Phase 1 recipe smoke
// validation (cloister-449f82). Tests synthesize a tmpdir with a fake
// recipes/ tree, then spawn the lint with RECIPES_DIR pointing at it.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const LINT_SCRIPT = resolve(REPO_ROOT, "lint/recipes.mjs");
const TSX_LOADER = fileURLToPath(import.meta.resolve("tsx"));

function makeRecipesDir(recipes) {
  const dir = mkdtempSync(resolve(tmpdir(), "recipes-lint-"));
  for (const [name, files] of Object.entries(recipes)) {
    const recipePath = resolve(dir, name);
    mkdirSync(recipePath, { recursive: true });
    for (const [filename, content] of Object.entries(files)) {
      mkdirSync(dirname(resolve(recipePath, filename)), { recursive: true });
      writeFileSync(resolve(recipePath, filename), content);
    }
  }
  return { dir, cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} } };
}

function runLint(recipesDir, opts = {}) {
  // Spawn through Node's tsx loader because lint-recipes.mjs transitively
  // dynamic-imports cluster.zod.ts at runtime. Use an absolute loader path
  // so this stays independent of cwd package discovery and the tsx CLI.
  return spawnSync(process.execPath, ["--import", TSX_LOADER, LINT_SCRIPT], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      RECIPES_DIR: recipesDir,
      // Phase 2 (ADR-0090) reads each recipe's gateway/gateway.json, and
      // Phase 3 parses its cluster.toml. Fixtures about the other rules
      // carry neither, so both are off unless a test turns one on; the
      // shipped tree runs every phase (the last test).
      LINT_RECIPES_SKIP_DECLARATION: opts.skipDeclaration === false ? "" : "1",
      LINT_RECIPES_SKIP_TOML_PARSE: opts.skipTomlParse === false ? "" : "1",
    },
    encoding: "utf8",
  });
}

// ── Tests ────────────────────────────────────────────────────────────

const README = "See [bundle topology](../../docs/reference/bundle-topology.md).\n";
const TOML = '[metadata]\nname = "test"\n';

test("happy path: recipe with README + cluster.toml + canonical link → exit 0 clean", () => {
  const fx = makeRecipesDir({
    "good-recipe": { "README.md": README, "cluster.toml": TOML },
  });
  try {
    const r = runLint(fx.dir);
    assert.equal(r.status, 0, `stderr: ${r.stderr}\nstdout: ${r.stdout}`);
    assert.match(r.stdout, /1 recipe\(s\) scanned/);
    assert.match(r.stdout, /good-recipe/);
  } finally { fx.cleanup(); }
});

test("missing README.md → exit 1 (BLOCK)", () => {
  const fx = makeRecipesDir({
    "broken-recipe": { "cluster.toml": TOML },
  });
  try {
    const r = runLint(fx.dir);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /missing required file: README\.md/);
  } finally { fx.cleanup(); }
});

test("missing cluster.toml → exit 1: every file a recipe ships is generated from it", () => {
  const fx = makeRecipesDir({
    "no-cluster-toml": { "README.md": README },
  });
  try {
    const r = runLint(fx.dir);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /missing required file: cluster\.toml/);
  } finally { fx.cleanup(); }
});

test("missing canonical link → WARN (exit 0, but flagged)", () => {
  const fx = makeRecipesDir({
    "no-canonical-link": {
      "README.md": "Just a plain readme with no canonical reference.\n",
      "cluster.toml": TOML,
    },
  });
  try {
    const r = runLint(fx.dir);
    assert.equal(r.status, 0);  // warn only, doesn't block
    assert.match(r.stdout, /WARN/);
    assert.match(r.stdout, /does not link to any canonical reference page/);
  } finally { fx.cleanup(); }
});

test("either canonical reference (bundle-topology OR backend-kinds) satisfies the link gate", () => {
  const fx = makeRecipesDir({
    "links-backend-kinds-only": {
      "README.md": "See [backends](../../docs/reference/backend-kinds.md).\n",
      "cluster.toml": TOML,
    },
  });
  try {
    const r = runLint(fx.dir);
    assert.equal(r.status, 0, `stderr: ${r.stderr}\nstdout: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /WARN/);
  } finally { fx.cleanup(); }
});

test("multiple recipes: BLOCK in one fails the whole run", () => {
  const fx = makeRecipesDir({
    "good": { "README.md": README, "cluster.toml": TOML },
    "broken": { "cluster.toml": TOML },  // no README → BLOCK
  });
  try {
    const r = runLint(fx.dir);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /2 recipe\(s\) scanned/);
    assert.match(r.stdout, /missing required file: README\.md/);
  } finally { fx.cleanup(); }
});

test("dotfile directories are skipped", () => {
  const fx = makeRecipesDir({
    ".hidden": { "README.md": "skipped" },
    "real": { "README.md": README, "cluster.toml": TOML },
  });
  try {
    const r = runLint(fx.dir);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /1 recipe\(s\) scanned/);
    assert.doesNotMatch(r.stdout, /\.hidden/);
  } finally { fx.cleanup(); }
});

test("missing recipes/ dir → exit 2 (toolchain error)", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "recipes-lint-empty-"));
  try {
    const r = runLint(resolve(dir, "does-not-exist"));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /recipes dir not found/);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("empty recipes/ dir → exit 2", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "recipes-lint-empty-"));
  try {
    const r = runLint(dir);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no recipes found/);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

// ── Phase 2 (ADR-0090): the gateway's declaration reads as the gateway reads it

const IDENTITY = { metadata: { name: "gw", version: "0.0.0" }, actor: {}, policy: {} };
const declaration = (routes) => `${JSON.stringify({ ...IDENTITY, routes }, null, 2)}\n`;

test("Phase 2: a gateway/gateway.json the gateway reads passes", () => {
  const fx = makeRecipesDir({
    "declared": {
      "README.md": README,
      "cluster.toml": TOML,
      "gateway/gateway.json": declaration([{ path: "/health", kind: { health: null } }]),
    },
  });
  try {
    const r = runLint(fx.dir, { skipDeclaration: false });
    assert.equal(r.status, 0, `stderr: ${r.stderr}\nstdout: ${r.stdout}`);
  } finally { fx.cleanup(); }
});

test("Phase 2: a gateway/gateway.json the gateway refuses fails the lint, with the gateway's reason", () => {
  const fx = makeRecipesDir({
    "refused": {
      "README.md": README,
      "cluster.toml": TOML,
      "gateway/gateway.json": declaration([
        { path: "/health", kind: { health: null } },
        { path: "/health", kind: { health: null } },
      ]),
    },
  });
  try {
    const r = runLint(fx.dir, { skipDeclaration: false });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /the gateway refuses gateway\/gateway\.json: manifest: duplicate route path "\/health"/);
  } finally { fx.cleanup(); }
});

test("Phase 2: a recipe with no gateway/gateway.json fails the lint, naming the task that writes it", () => {
  const fx = makeRecipesDir({
    "undeclared": { "README.md": README, "cluster.toml": TOML },
  });
  try {
    const r = runLint(fx.dir, { skipDeclaration: false });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /missing gateway\/gateway\.json, the gateway's declaration: `task recipes:generate` writes it/);
  } finally { fx.cleanup(); }
});

test("Phase 2: a gateway/gateway.json that is not JSON fails the lint", () => {
  const fx = makeRecipesDir({
    "not-json": { "README.md": README, "cluster.toml": TOML, "gateway/gateway.json": "{ routes: [" },
  });
  try {
    const r = runLint(fx.dir, { skipDeclaration: false });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /gateway\/gateway\.json is not JSON/);
  } finally { fx.cleanup(); }
});

// ── Phase 3 (cloister-6b572a / ADR-0031): cluster.toml parses through the bidi pipeline

test("Phase 3: broken cluster.toml fails the lint", () => {
  // Valid TOML syntax but missing the required `metadata` table —
  // zod's ClusterSchema.parse rejects it.
  const fx = makeRecipesDir({
    "broken-toml-recipe": {
      "README.md": "# broken-toml\n\nlinks to docs/reference/bundle-topology.md\n",
      "cluster.toml": "# Intentionally schema-incomplete — no [metadata].\n",
    },
  });
  try {
    const r = runLint(fx.dir, { skipTomlParse: false });
    assert.notEqual(r.status, 0, "expected lint to fail on broken cluster.toml");
    assert.match(r.stdout + r.stderr, /cluster\.toml parse failed/);
  } finally { fx.cleanup(); }
});

// ── The shipped tree ─────────────────────────────────────────────────

test("every shipped recipe passes every phase", () => {
  const r = spawnSync(process.execPath, ["--import", TSX_LOADER, LINT_SCRIPT], {
    cwd: REPO_ROOT,
    env: { ...process.env, RECIPES_DIR: "", LINT_RECIPES_SKIP_DECLARATION: "", LINT_RECIPES_SKIP_TOML_PARSE: "" },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, `stderr: ${r.stderr}\nstdout: ${r.stdout}`);
  assert.doesNotMatch(r.stdout, /\[BLOCK\]/);
});
