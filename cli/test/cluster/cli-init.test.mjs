// cli/test/cluster/cli-init.test.mjs
//
// Run with:  node --test cli/test/cluster/cli-init.test.mjs
//
// Smoke tests for `cloister init --recipe <name>` (cloister-ca1dab).
// Runs the CLI for each shipped recipe, asserts the expected files
// land in the target, asserts port substitution flows into
// cluster.compose.yaml, and reads the scaffold's gateway/gateway.json with
// the function the gateway reads it with (ADR-0090).
//
// Lives in a node:test directory (not test/) for the same reason the
// bundle-isolation tests do — vitest's pool-workers runner has no
// `node:child_process`, so it can't spawn the CLI. node --test does.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  existsSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { GATEWAY_DECLARATION, loadGatewayCode } from "../../lib/cluster/emit-gateway.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const CLI_SCRIPT = resolve(REPO_ROOT, "cli/commands/init.mjs");
const RECIPES_DIR = resolve(REPO_ROOT, "recipes");

// ── Recipe discovery ──────────────────────────────────────────────────────

// A recipe is a directory with a cluster.toml (ADR-0087). Each one is
// scaffolded below, so a recipe that lacks a file the CLI requires fails
// here rather than being left out of the list.
function discoverRecipes() {
  if (!existsSync(RECIPES_DIR)) return [];
  return readdirSync(RECIPES_DIR)
    .filter((name) => existsSync(join(RECIPES_DIR, name, "cluster.toml")))
    .sort();
}

const RECIPES = discoverRecipes();

// ── Harness ───────────────────────────────────────────────────────────────

function runCli(args, opts = {}) {
  return spawnSync("node", [CLI_SCRIPT, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env: { ...process.env, ...(opts.env ?? {}) },
    encoding: "utf8",
  });
}

function makeTmp(prefix) {
  const dir = mkdtempSync(resolve(tmpdir(), `${prefix}-`));
  return {
    dir,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    },
  };
}


// ── Sanity: at least one recipe ships ─────────────────────────────────────

test("recipes/ ships at least one recipe", () => {
  assert.ok(RECIPES.length > 0, "no recipes found under recipes/");
});

// ── Help + error-path coverage ────────────────────────────────────────────

test("--help prints usage and exits 0", () => {
  const r = runCli(["--help"]);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}: ${r.stderr}`);
  assert.match(r.stdout, /Usage: cloister init/);
  assert.match(r.stdout, /Known recipes:/);
});

test("`init` subcommand form is accepted (for `cloister init ...` via bin)", () => {
  const tmp = makeTmp("recipe-subcommand");
  try {
    const r = runCli(["init", "--recipe", RECIPES[0], "--out", tmp.dir, "--force"]);
    assert.equal(r.status, 0, `stderr: ${r.stderr}\nstdout: ${r.stdout}`);
    assert.ok(existsSync(resolve(tmp.dir, GATEWAY_DECLARATION)));
  } finally {
    tmp.cleanup();
  }
});

test("missing --recipe exits 2", () => {
  const r = runCli(["--out", "/tmp/whatever-does-not-exist"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--recipe is required/);
});

test("unknown --recipe exits 2 with usage error", () => {
  const r = runCli(["--recipe", "bogus", "--out", "/tmp/whatever-does-not-exist"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown recipe/);
});

test("missing --out exits 2", () => {
  const r = runCli(["--recipe", RECIPES[0]]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--out is required/);
});

test("--port out of range exits 2", () => {
  const r = runCli([
    "--recipe", RECIPES[0],
    "--out", "/tmp/whatever-does-not-exist",
    "--port", "99999",
  ]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /invalid --port/);
});

test("non-empty --out without --force exits 2", () => {
  const tmp = makeTmp("recipe-nonempty");
  writeFileSync(resolve(tmp.dir, "preexisting.txt"), "hello\n");
  try {
    const r = runCli(["--recipe", RECIPES[0], "--out", tmp.dir]);
    assert.equal(r.status, 2, `stderr: ${r.stderr}\nstdout: ${r.stdout}`);
    assert.match(r.stderr, /not empty/);
  } finally {
    tmp.cleanup();
  }
});

test("--force overwrites an existing non-empty --out", () => {
  const tmp = makeTmp("recipe-force");
  writeFileSync(resolve(tmp.dir, "preexisting.txt"), "hello\n");
  try {
    const r = runCli([
      "--recipe", RECIPES[0],
      "--out", tmp.dir,
      "--force",
    ]);
    assert.equal(r.status, 0, `stderr: ${r.stderr}\nstdout: ${r.stdout}`);
    assert.ok(existsSync(resolve(tmp.dir, GATEWAY_DECLARATION)));
    // Pre-existing file should still be there (we don't wipe).
    assert.ok(existsSync(resolve(tmp.dir, "preexisting.txt")));
  } finally {
    tmp.cleanup();
  }
});

// ── Per-recipe smoke ──────────────────────────────────────────────────────

for (const recipe of RECIPES) {
  test(`recipe ${recipe} — scaffolds expected files`, () => {
    const tmp = makeTmp(`recipe-${recipe}`);
    try {
      const r = runCli([
        "--recipe", recipe,
        "--out", tmp.dir,
        "--force", // tmp.dir is empty but --force is a no-op there
      ]);
      assert.equal(r.status, 0, `stderr: ${r.stderr}\nstdout: ${r.stdout}`);
      assert.ok(
        existsSync(resolve(tmp.dir, "cluster.compose.yaml")),
        "missing cluster.compose.yaml",
      );
      assert.ok(
        existsSync(resolve(tmp.dir, GATEWAY_DECLARATION)),
        `missing ${GATEWAY_DECLARATION}`,
      );
      assert.match(r.stdout, /^ {2}- gateway\/gateway\.json$/m, "the banner names the file by its path in the scaffold");
      assert.ok(
        existsSync(resolve(tmp.dir, "cluster.toml")),
        "missing cluster.toml (Phase 3 of ADR-0031, cloister-6b572a)",
      );
      assert.ok(
        existsSync(resolve(tmp.dir, "README.md")),
        "missing README.md",
      );

      // Sanity: cluster.toml body declares the metadata table (the
      // operator-readable surface entry point).
      // lint-allow-rawparse: asserting on the EMITTED TEXT — that the generator
      // wrote the section — not extracting data. A parser would confirm semantics;
      // this test is about what was written to the file.
      const tomlBody = readFileSync(resolve(tmp.dir, "cluster.toml"), "utf8");
      assert.match(tomlBody, /\[metadata\]/);

      // Sanity: compose body declares cloister-router.
      // lint-allow-rawparse: same — asserts the emitted compose text names the
      // router service, not that a parsed document has that key.
      const compose = readFileSync(resolve(tmp.dir, "cluster.compose.yaml"), "utf8");
      assert.match(compose, /cloister-router/);
    } finally {
      tmp.cleanup();
    }
  });

  test(`recipe ${recipe} — --port substitutes into cluster.compose.yaml`, () => {
    const tmp = makeTmp(`recipe-${recipe}-port`);
    try {
      const r = runCli([
        "--recipe", recipe,
        "--out", tmp.dir,
        "--port", "12345",
        "--force",
      ]);
      assert.equal(r.status, 0, `stderr: ${r.stderr}`);
      const compose = readFileSync(
        resolve(tmp.dir, "cluster.compose.yaml"),
        "utf8",
      );
      // Host port should be 12345; container side stays 8787.
      assert.match(compose, /"127\.0\.0\.1:12345:8787"/);
      assert.doesNotMatch(compose, /:8787:8787"/);
    } finally {
      tmp.cleanup();
    }
  });

  test(`recipe ${recipe} — the scaffold's ${GATEWAY_DECLARATION} is one the gateway reads`, async () => {
    const tmp = makeTmp(`recipe-${recipe}-declaration`);
    try {
      const r = runCli(["--recipe", recipe, "--out", tmp.dir, "--force"]);
      assert.equal(r.status, 0, `stderr: ${r.stderr}`);
      const { readGatewayDeclaration, toolSchemas } = await loadGatewayCode();
      const gateway = readGatewayDeclaration(
        JSON.parse(readFileSync(resolve(tmp.dir, GATEWAY_DECLARATION), "utf8")),
        toolSchemas,
      );
      assert.equal(typeof gateway.metadata.name, "string");
      assert.ok(gateway.routes.some((route) => route.path === "/health"), "the gateway serves /health");
    } finally {
      tmp.cleanup();
    }
  });
}

test("--port on a compose file that publishes nothing as the emitter writes it is an error, not a silent 8787", async () => {
  const { applyPortSubstitution } = await import("../../commands/init.mjs");
  assert.throws(() => applyPortSubstitution('ports:\n  - "8787:8787"\n', 9000, "cluster.compose.yaml"), /publishes no port as "127\.0\.0\.1:8787:8787"/);
  assert.equal(applyPortSubstitution('  - "127.0.0.1:8787:8787"\n', 9000, "cluster.compose.yaml"), '  - "127.0.0.1:9000:8787"\n');
  assert.equal(applyPortSubstitution("anything", 8787, "cluster.compose.yaml"), "anything", "the default port changes nothing");
});
