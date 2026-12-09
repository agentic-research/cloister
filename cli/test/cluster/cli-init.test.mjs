// cli/test/cluster/cli-init.test.mjs
//
// Run with:  node --test cli/test/cluster/cli-init.test.mjs
//
// Smoke tests for `cloister init --recipe <name>` (cloister-ca1dab).
// Runs the CLI for each shipped recipe, asserts the expected files
// land in the target and are what the scaffold's cluster.toml renders (what
// `cluster up` checks before it starts anything), asserts --port is declared
// in that cluster.toml as the edge port's host port (ADR-0069 §2, amendment
// 2026-12-09), and reads the scaffold's gateway/gateway.json with the function
// the gateway reads it with (ADR-0090).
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

import { parse as parseYaml } from "yaml";

import { parseArgs, withHostPort } from "../../commands/init.mjs";
import { COMPOSE_ENV, checkableBundle, publishedPorts } from "../../lib/cluster/connections.mjs";
import { GATEWAY_DECLARATION, loadGatewayCode } from "../../lib/cluster/emit-gateway.mjs";
import { generateClusterArtifacts } from "../../lib/cluster/generate.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";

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

/** The ports published on the host in the compose environment, as `init --port` reads them. */
async function published(toml) {
  const cluster = await parseTomlToCluster(toml);
  return publishedPorts(cluster.bundles.map(checkableBundle), COMPOSE_ENV);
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

test("--help prints the declared usage and exits 0", () => {
  const r = runCli(["--help"]);
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}: ${r.stderr}`);
  assert.match(r.stdout, /Usage: cloister init/);
  assert.match(r.stdout, /-r, --recipe <name>[\s\S]*-o, --out <dir>[\s\S]*-p, --port <N>[\s\S]*--force/);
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

test("missing --recipe exits 2, and names the recipes there are", () => {
  for (const args of [["--out", "/tmp/whatever-does-not-exist"], ["--out", "/tmp/whatever-does-not-exist", "-r"]]) {
    const r = runCli(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /error: --recipe (is required|requires a value)\nKnown recipes: /, args.join(" "));
    for (const recipe of RECIPES) assert.ok(r.stderr.includes(recipe), `${recipe} is named`);
  }
});

test("the flags are the declared ones: short aliases, the = form, each once", () => {
  const out = "/tmp/whatever-does-not-exist";
  assert.deepEqual(parseArgs(["-r", "x", "-o", out, "-p", "8081", "--force"]), { recipe: "x", out, port: 8081, force: true });
  assert.deepEqual(parseArgs(["--recipe=x", `--out=${out}`, "--port=8081"]), { recipe: "x", out, port: 8081, force: false });
  assert.throws(() => parseArgs(["--recipe", "x", "--out", out, "--recipe", "y"]), /--recipe is given more than once/);
  assert.throws(() => parseArgs(["--recipe", "x", "--out", out, "stray"]), /unexpected argument "stray" for `cloister init`/);
  // A port is digits and nothing else: "80x" was read as 80.
  for (const port of ["80x", "0x50", "8e1", " 80", "0", "65536"]) {
    assert.throws(() => parseArgs(["--recipe", "x", "--out", out, "--port", port]), /invalid --port value/, port);
  }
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
  test(`recipe ${recipe} — scaffolds expected files`, async () => {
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

      // The recipe's declaration, as it ships, and what it renders here,
      // which is what `cluster up` compares before it starts anything.
      assert.equal(tomlBody, readFileSync(resolve(RECIPES_DIR, recipe, "cluster.toml"), "utf8"));
      const { changed } = await generateClusterArtifacts({ root: tmp.dir, check: true, warn: () => {} });
      assert.deepEqual(changed, [], "the scaffold is what its cluster.toml renders");
    } finally {
      tmp.cleanup();
    }
  });

  test(`recipe ${recipe} — --port is declared in cluster.toml, and the scaffold is what it renders`, async () => {
    const tmp = makeTmp(`recipe-${recipe}-port`);
    try {
      const r = runCli([
        "--recipe", recipe,
        "--out", tmp.dir,
        "--port", "12345",
        "--force",
      ]);
      assert.equal(r.status, 0, `stderr: ${r.stderr}`);
      // The recipe publishes one port on the host, and the scaffold's
      // declaration publishes it on 12345. Its bundle still listens on the
      // port's own number.
      const [edge, ...more] = await published(readFileSync(resolve(tmp.dir, "cluster.toml"), "utf8"));
      assert.deepEqual(more, [], "a recipe publishes one port on the host");
      assert.equal(edge.hostPort, 12345);
      assert.notEqual(edge.listen, 12345);
      // The compose file publishes it there, and nothing else.
      const compose = parseYaml(readFileSync(resolve(tmp.dir, "cluster.compose.yaml"), "utf8"));
      assert.deepEqual(Object.values(compose.services).flatMap((s) => s.ports ?? []), [`127.0.0.1:12345:${edge.listen}`]);
      // And `cluster up` finds nothing stale.
      const { changed } = await generateClusterArtifacts({ root: tmp.dir, check: true, warn: () => {} });
      assert.deepEqual(changed, [], "the scaffold is what its cluster.toml renders");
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

// ── --port, declared (withHostPort) ──────────────────────────────────────

/** A cluster.toml with one bundle, placed in compose, that publishes port 8080, and what else `rest` adds. */
const declaring = (rest = "") => `[metadata]
name = "demo"
version = "0.1.0"

[[bundles]]
name = "web"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/web:1"

[[bundles.placements]]
env = "compose"
kind = "compose"

[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "edge"
${rest}`;

test("--port moves the published port by declaring it in the bundle's compose placement row", async () => {
  const moved = await withHostPort(declaring(), 9000, "demo");
  const cluster = await parseTomlToCluster(moved);
  const web = cluster.bundles.find((b) => b.name === "web");
  assert.deepEqual(web.placements.map((p) => [p.env, p.kind, p.ports.map((x) => [x.name, x.hostPort])]), [["compose", "compose", [["http", 9000]]]]);
  assert.deepEqual(await published(moved), [{ bundle: "web", name: "http", listen: 8080, hostPort: 9000, appProtocol: "art.http" }]);
  // Moving it again replaces the row's hostPort; moving it back to the port's
  // own number leaves the row nothing to say about the port.
  assert.equal((await published(await withHostPort(moved, 9100, "demo")))[0].hostPort, 9100);
  const back = await withHostPort(moved, 8080, "demo");
  assert.deepEqual((await parseTomlToCluster(back)).bundles[0].placements[0].ports, []);
  assert.equal((await published(back))[0].hostPort, 8080);
});

test("--port on the port's own number changes nothing", async () => {
  assert.equal(await withHostPort(declaring(), 8080, "demo"), declaring());
});


test("--port refuses to guess which port it moves", async () => {
  await assert.rejects(
    withHostPort(declaring().replace('expose = "edge"', 'expose = "cluster"'), 9000, "demo"),
    /^UsageError: --port 9000: recipe demo publishes no port on the host \(no port of a bundle it runs in compose is expose = "edge"\), so there is nothing to publish on 9000$/,
  );
  await assert.rejects(
    withHostPort(declaring('\n[[bundles.ports]]\nname = "admin"\nport = 8081\nappProtocol = "art.http"\nexpose = "edge"\n'), 9000, "demo"),
    /--port 9000: recipe demo publishes 2 ports on the host \(web\.http, web\.admin\), and --port moves one\. Name each one's hostPort in its compose placement row in cluster\.toml$/,
  );
});

test("--port writes no placement row: a bundle with none runs in every environment, and only the recipe can narrow it", async () => {
  const unplaced = declaring().replace('[[bundles.placements]]\nenv = "compose"\nkind = "compose"\n\n', "");
  assert.deepEqual((await published(unplaced)).map((p) => p.bundle), ["web"], "the bundle is published, by its implicit compose placement");
  await assert.rejects(
    withHostPort(unplaced, 9000, "demo"),
    /--port 9000: "web" publishes port "http" on the host, and its hostPort is declared in its placement row for env "compose", which recipe demo does not write\. A bundle with no rows runs in every environment, and a row would narrow it to the ones its rows name, which only the recipe can say\. Declare the row in the recipe's cluster\.toml$/,
  );
});
