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
  cpSync,
  mkdirSync,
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

import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";

import { parseArgs, runInit, withHostPort } from "../../commands/init.mjs";
import { COMPOSE_ENV, checkableBundle, publishedPorts } from "../../lib/cluster/connections.mjs";
import { GATEWAY_DECLARATION, loadGatewayCode } from "../../lib/cluster/emit-gateway.mjs";
import { generateClusterArtifacts } from "../../lib/cluster/generate.mjs";
import { LOCK_SCHEMA, lockText, readLock } from "../../lib/cluster/lockfile.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const CLI = resolve(REPO_ROOT, "bin/cloister.mjs");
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

/** `cloister init` with `args`. */
function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [CLI, "init", ...args], {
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

/** An empty directory named `name`, after which a scaffold's cluster is named, in one of its own. */
function makeTmp(name) {
  const parent = mkdtempSync(resolve(tmpdir(), "cli-init-"));
  const dir = join(parent, name);
  mkdirSync(dir);
  return {
    dir,
    cleanup: () => {
      try {
        rmSync(parent, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    },
  };
}

/** What the files of the scaffold in `dir` call its cluster: its declaration, its compose file, and its lock when it has one. */
function namesIn(dir) {
  const lock = readLock(join(dir, "cluster.lock.toml"));
  return [
    parseToml(readFileSync(join(dir, "cluster.toml"), "utf8")).metadata.name,
    parseYaml(readFileSync(join(dir, "cluster.compose.yaml"), "utf8")).name,
    ...(lock === null ? [] : [lock.cluster]),
  ];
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
  assert.match(r.stdout, /-r, --recipe <name>[\s\S]*-o, --out <dir>[\s\S]*--name <name>[\s\S]*-p, --port <N>[\s\S]*--force/);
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
  assert.deepEqual(parseArgs(["-r", "x", "-o", out, "-p", "8081", "--force"]), { recipe: "x", out, name: null, port: 8081, force: true });
  assert.deepEqual(parseArgs(["--recipe=x", `--out=${out}`, "--name=shop", "--port=8081"]), { recipe: "x", out, name: "shop", port: 8081, force: false });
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

      // The recipe's declaration, as the cluster named after this directory,
      // and what it renders here, which is what `cluster up` compares before
      // it starts anything.
      const shipped = parseToml(readFileSync(resolve(RECIPES_DIR, recipe, "cluster.toml"), "utf8"));
      shipped.metadata.name = `recipe-${recipe}`;
      assert.deepEqual(parseToml(tomlBody), shipped);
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

// A scaffold's notme makes its key when it first runs, so its cluster.toml can
// declare none yet (ADR-0053, amended 2026-12-27).
test("a scaffold whose gateway can check no lease yet is said to be one, and a dispatcher's is not", () => {
  for (const [recipe, says] of [["agent-cluster", true], ["multi-tenant-smoke", false]]) {
    const tmp = makeTmp(`recipe-${recipe}-lease`);
    try {
      const r = runCli(["--recipe", recipe, "--out", tmp.dir]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(/^cloister init: the gateway refuses every request that needs a lease \(/m.test(r.stderr), says, r.stderr);
      assert.doesNotMatch(r.stderr, /runs in no bundle/, "each input of a recipe runs in a bundle");
    } finally {
      tmp.cleanup();
    }
  }
});

// This repository's cluster lacks two things: an authority's key, and a bundle
// for canonical-hours (ADR-0075 §17, amended 2026-12-29).
test("a scaffold is told each thing its cluster lacks, a line each", async () => {
  const tmp = makeTmp("recipe-own");
  try {
    const recipesRoot = join(tmp.dir, "recipes");
    cpSync(join(RECIPES_DIR, "_shared"), join(recipesRoot, "_shared"), { recursive: true });
    for (const file of ["cluster.toml", "cluster.lock.toml", "cluster.compose.yaml", "gateway/gateway.json", "README.md"]) {
      cpSync(join(REPO_ROOT, file), join(recipesRoot, "own", file));
    }
    const said = [];
    const asked = parseArgs(["--recipe", "own", "--out", join(tmp.dir, "scaffold")]);
    await runInit(asked, { recipesRoot, log: () => {}, warn: (line) => said.push(line), env: {} });
    const lacks = said.filter((line) => line.startsWith("cloister init: "));
    assert.equal(lacks.length, 2, said.join("\n"));
    assert.match(lacks[0], /^cloister init: the gateway refuses every request that needs a lease \(/);
    assert.match(lacks[1], /^cloister init: input "canonical-hours" runs in no bundle: /);
  } finally {
    tmp.cleanup();
  }
});

// ── The recipe's lock (ADR-0026, amended 2026-12-27) ─────────────────────

test("a recipe that declares an input ships its lock, and the scaffold has its rows: nothing is resolved", async () => {
  const locks = [];
  for (const recipe of RECIPES) {
    const { inputs } = await parseTomlToCluster(readFileSync(join(RECIPES_DIR, recipe, "cluster.toml"), "utf8"));
    const lock = join(RECIPES_DIR, recipe, "cluster.lock.toml");
    if (inputs.length > 0) assert.ok(existsSync(lock), `${recipe} declares ${inputs.length} input(s), and ships no lock`);
    if (existsSync(lock)) locks.push([recipe, lock]);
  }
  assert.ok(locks.length > 0, "a recipe ships a lock, or this tries none");
  for (const [recipe, lock] of locks) {
    const tmp = makeTmp(`recipe-${recipe}-lock`);
    try {
      const r = runCli(["--recipe", recipe, "--out", tmp.dir]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^ {2}- cluster\.lock\.toml$/m);
      const own = { ...readLock(lock), cluster: `recipe-${recipe}-lock` };
      assert.equal(readFileSync(join(tmp.dir, "cluster.lock.toml"), "utf8"), lockText(own));
    } finally {
      tmp.cleanup();
    }
  }
});

test("--force writes a recipe's own lock over whatever lock is there", () => {
  const tmp = makeTmp("recipe-lock-over");
  const lock = join(tmp.dir, "cluster.lock.toml");
  try {
    writeFileSync(lock, `schema = "${LOCK_SCHEMA}"\n\n[inputs.gone]\nref = "github://acme/gone/server.json@v1"\n`);
    const r = runCli(["--recipe", "rosary-dev", "--out", tmp.dir, "--force"]);
    assert.equal(r.status, 0, r.stderr);
    const own = { ...readLock(join(RECIPES_DIR, "rosary-dev", "cluster.lock.toml")), cluster: "recipe-lock-over" };
    assert.equal(readFileSync(lock, "utf8"), lockText(own));
  } finally {
    tmp.cleanup();
  }
});

test("--force over a lock of another cluster.toml, where the recipe ships none, writes nothing; one that is the scaffold's is kept", () => {
  const tmp = makeTmp("recipe-lock-left");
  const lock = join(tmp.dir, "cluster.lock.toml");
  const build = `[[localBuilds]]\nref = "orders:dev"\ndigest = "sha256:${"b".repeat(64)}"\n`;
  const args = ["--recipe", "multi-tenant-smoke", "--out", tmp.dir, "--force"];
  try {
    const other = `schema = "${LOCK_SCHEMA}"\n\n[inputs.gone]\nref = "github://acme/gone/server.json@v1"\n\n${build}`;
    writeFileSync(lock, other);
    const refused = runCli(args);
    assert.deepEqual({ status: refused.status, stderr: refused.stderr }, {
      status: 2,
      stderr: `error: ${lock} is the lock of another cluster.toml than recipe multi-tenant-smoke's, which ships none:\n` +
        '  - input "gone": the lock has it, and cluster.toml does not declare it\n' +
        "Move it away, or give another --out.\n",
    });
    assert.deepEqual(readdirSync(tmp.dir), ["cluster.lock.toml"], "nothing is written");
    assert.equal(readFileSync(lock, "utf8"), other);

    // One no command reads is refused in the reader's words.
    writeFileSync(lock, "not a lock\n");
    const unread = runCli(args);
    assert.equal(unread.status, 2);
    assert.ok(unread.stderr.startsWith(`error: ${lock} is not read: it is not TOML: `), unread.stderr);
    assert.deepEqual(readdirSync(tmp.dir), ["cluster.lock.toml"], "nothing is written");

    // A local build's digest is no other cluster.toml's row, and nothing but the lock records it.
    const own = `schema = "${LOCK_SCHEMA}"\n\n${build}`;
    writeFileSync(lock, own);
    const kept = runCli(args);
    assert.equal(kept.status, 0, kept.stderr);
    assert.equal(readFileSync(lock, "utf8"), own);
    assert.doesNotMatch(kept.stdout, /cluster\.lock\.toml/);
  } finally {
    tmp.cleanup();
  }
});

// ── The cluster's name (ADR-0078 §7) ─────────────────────────────────────

test("a scaffold's cluster is named after its directory, or as --name says, so two scaffolds of one recipe are two clusters", () => {
  for (const recipe of RECIPES) {
    const [one, two] = [makeTmp("shop-one"), makeTmp("shop-two")];
    try {
      for (const [dir, args, name] of [[one.dir, [], "shop-one"], [two.dir, ["--name", "my_shop"], "my_shop"]]) {
        const r = runCli(["--recipe", recipe, "--out", ".", ...args], { cwd: dir });
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual([...new Set(namesIn(dir))], [name], recipe);
        assert.ok(r.stdout.includes(`Scaffolded recipe ${JSON.stringify(recipe)} into ${dir}, as the cluster ${JSON.stringify(name)}\n`), r.stdout);
      }
    } finally {
      one.cleanup();
      two.cleanup();
    }
  }
});

test("a scaffold's cluster is given no name compose would change: --name asks for another, and nothing is written", () => {
  const tmp = makeTmp("My Shop");
  try {
    for (const [args, said] of [
      [[], `the cluster is named after its directory, ${tmp.dir}: a cluster's name must be one compose takes, and "My Shop" contains "M" (allowed: a-z, 0-9, hyphen, underscore). Give it another with --name`],
      [["--name=-shop"], `--name -shop: a cluster's name must be one compose takes, and "-shop" starts with "-", not a letter or a digit`],
    ]) {
      const r = runCli(["--recipe", "agent-cluster", "--out", tmp.dir, ...args]);
      assert.deepEqual({ status: r.status, stderr: r.stderr }, { status: 2, stderr: `error: ${said}\n` });
      assert.deepEqual(readdirSync(tmp.dir), []);
    }
    const named = runCli(["--recipe", "agent-cluster", "--out", ".", "--name", "my-shop"], { cwd: tmp.dir });
    assert.equal(named.status, 0, named.stderr);
    assert.deepEqual([...new Set(namesIn(tmp.dir))], ["my-shop"]);
  } finally {
    tmp.cleanup();
  }
});

test("--force keeps the name of the cluster that is there, since its state is kept under it", () => {
  const tmp = makeTmp("shop");
  const toml = join(tmp.dir, "cluster.toml");
  const force = (...args) => runCli(["--recipe", "agent-cluster", "--out", tmp.dir, "--force", ...args]);
  try {
    // It is read as TOML alone: a cluster.toml this cloister refuses may have run.
    writeFileSync(toml, '[metadata]\nname = "older"\n\n[storage]\npath = "/data"\n');
    const kept = force();
    assert.equal(kept.status, 0, kept.stderr);
    assert.deepEqual([...new Set(namesIn(tmp.dir))], ["older"]);
    const named = force("--name", "newer");
    assert.equal(named.status, 0, named.stderr);
    assert.deepEqual([...new Set(namesIn(tmp.dir))], ["newer"]);

    for (const [text, said] of [
      ['[metadata]\nname = "Shop"\n', `the cluster keeps the name ${toml} gives it: a cluster's name must be one compose takes, and "Shop" contains "S" (allowed: a-z, 0-9, hyphen, underscore). Give it another with --name\n`],
      ['[metadata]\nname = 3\n', `the cluster keeps the name ${toml} gives it: a cluster's name must be one compose takes, and "" is empty. Give it another with --name\n`],
      ["not a cluster\n", `${toml} is not TOML, so the name of the cluster it declares is not known. Give one with --name\n`],
    ]) {
      writeFileSync(toml, text);
      const refused = force();
      assert.equal(refused.status, 2, refused.stdout);
      assert.ok(refused.stderr.startsWith(`error: ${said}`), refused.stderr);
      assert.equal(readFileSync(toml, "utf8"), text, "nothing is written");
    }
    assert.equal(force("--name", "shop").status, 0);
    assert.deepEqual([...new Set(namesIn(tmp.dir))], ["shop"]);
  } finally {
    tmp.cleanup();
  }
});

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
