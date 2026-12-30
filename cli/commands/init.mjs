// `cloister init` scaffold subcommand (cloister-ca1dab). Its command line is
// declared in cli/surface.mjs and parsed from there (cli/lib/flags.mjs,
// ADR-0077 Part 3).
//
// Lays a known-good starter cluster down into <out>: the recipe's
// `cluster.toml` and README, and what that `cluster.toml` renders there
// (`gateway/gateway.json`, `cluster.compose.yaml`), rendered by the function
// `cloister cluster generate` runs. The scaffold's cluster has a name of its
// own (`scaffoldName`, ADR-0078 §7), and `--port N` publishes the recipe's edge
// port on host port N (ADR-0069 §2, amendment 2026-12-09), so two scaffolds
// run side by side. The scaffold's `cluster.toml` declares both, so every file
// in the scaffold says the same thing and `cluster up` runs it.
//
// Recipes are discovered at runtime by listing the `recipes/` directory
// next to the script. A recipe is a directory with a `cluster.toml` and a
// `README.md`, and what `task recipes:generate` writes from the first
// (`gateway/gateway.json`, `cluster.compose.yaml`; ADR-0087, ADR-0090); no
// CLI changes needed.
//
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
import { basename, resolve, join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";

import { clusterFiles, clusterText } from "../lib/cluster/cluster-directory.mjs";
import { lockDifferences } from "../lib/cluster/cluster-lock.mjs";
import { clusterToToml } from "../lib/cluster/cluster-to-toml.mjs";
import { COMPOSE_ENV, checkableBundle, publishedPorts } from "../lib/cluster/connections.mjs";
import { ClusterGenerationError, generateClusterArtifacts } from "../lib/cluster/generate.mjs";
import { lockText, readLock } from "../lib/cluster/lockfile.mjs";
import { clusterNameProblem } from "../lib/cluster/names.mjs";
import { parseTomlToCluster } from "../lib/cluster/toml-to-cluster.mjs";
import { FlagsError, parseFlags } from "../lib/flags.mjs";
import { helpFor } from "../help.mjs";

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
 * The recipe's files that a scaffold has, as paths under the recipe's
 * directory: the declaration, its lock, which a recipe whose cluster.toml
 * declares an input ships (ADR-0026, amended 2026-12-27), and its README. A
 * recipe may leave out all but the declaration. The first two name the
 * cluster, so they are written with the scaffold's name for it, and the
 * README is copied.
 *
 * What the declaration renders (gateway/gateway.json, the gateway's
 * declaration, ADR-0090, and cluster.compose.yaml) is not copied. It is
 * rendered in the scaffold by the function `cloister cluster generate` runs,
 * so it is what the scaffold's own cluster.toml renders there, and its lock
 * when it has one: what `cluster up` holds it to.
 */
export const RECIPE_FILES = Object.freeze(["cluster.toml", "cluster.lock.toml", "README.md"]);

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
        existsSync(clusterFiles(full).toml) &&
        existsSync(join(full, "gateway", "gateway.json")) &&
        existsSync(join(full, "cluster.compose.yaml"))
      );
    })
    .sort();
}

// ── Arg parsing ───────────────────────────────────────────────────────────

export class UsageError extends Error {
  /**
   * @param {string} message
   * @param {string} [flag] the flag the refusal is about (FlagsError)
   */
  constructor(message, flag) {
    super(message);
    this.name = "UsageError";
    this.flag = flag;
  }
}

/**
 * `cloister init`'s arguments, parsed from its declaration (cli/surface.mjs):
 * what `--help` lists is what it accepts.
 *
 * @param {readonly string[]} argv
 * @returns {{recipe: string, out: string, name: string|null, port: number|null, force: boolean}}
 */
export function parseArgs(argv) {
  let flags;
  try {
    flags = parseFlags("init", [...argv]);
  } catch (error) {
    if (error instanceof FlagsError) throw new UsageError(error.message, error.flag);
    throw error;
  }
  return {
    recipe: /** @type {string} */ (flags.recipe),
    out: /** @type {string} */ (flags.out),
    name: /** @type {string|undefined} */ (flags.name) ?? null,
    port: flags.port === undefined ? null : portNumber(/** @type {string} */ (flags.port)),
    force: flags.force === true,
  };
}

/**
 * `--port`'s value: a port number, in decimal digits and nothing else, so
 * `--port 80x` is refused rather than read as 80.
 *
 * @param {string} raw
 */
function portNumber(raw) {
  const n = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new UsageError(`invalid --port value: ${JSON.stringify(raw)} (must be 1..65535)`, "--port");
  }
  return n;
}

// ── Scaffold logic ────────────────────────────────────────────────────────

/**
 * Run the init command. Returns the list of files written (absolute
 * paths). Throws UsageError on bad args / known-bad inputs.
 *
 * @param {{recipe: string|null, out: string|null, name: string|null, port: number|null, force: boolean}} opts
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

  // The declaration, with the cluster's name and the host port --port names,
  // before anything is written: a refusal leaves no scaffold behind.
  const name = scaffoldName(opts.name, outDir);
  const source = await withName(clusterText(srcDir), name);
  const declaration = opts.port === null ? source : await withHostPort(source, opts.port, opts.recipe);
  const lock = readLock(clusterFiles(srcDir).lock);
  if (lock === null) await holdLockLeft(outDir, declaration, opts.recipe);

  mkdirSync(outDir, { recursive: true });
  const written = [];
  const write = (filename, body) => {
    const dst = join(outDir, filename);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, body);
    written.push(dst);
  };
  // A recipe may leave out its lock and its README; listRecipes holds the rest.
  const readme = join(srcDir, "README.md");
  const own = {
    "cluster.toml": declaration,
    "cluster.lock.toml": lock && lockText({ ...lock, cluster: name }),
    "README.md": existsSync(readme) ? readFileSync(readme, "utf8") : null,
  };
  for (const filename of RECIPE_FILES) {
    if (own[filename] !== null) write(filename, own[filename]);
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
  const warn = runOpts.warn ?? ((s) => console.warn(s));
  let generated;
  try {
    generated = await generateClusterArtifacts({ root: outDir, env: runOpts.env ?? process.env, warn });
  } catch (error) {
    if (error instanceof ClusterGenerationError) throw new UsageError(error.message);
    throw error;
  }
  written.push(...[generated.files.gateway, generated.files.gatewayConfig, generated.files.compose].filter((f) => f !== null));

  // Print next-steps banner.
  log("");
  log(`Scaffolded recipe ${JSON.stringify(opts.recipe)} into ${outDir}, as the cluster ${JSON.stringify(name)}`);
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
  for (const note of generated.notes) warn(`cloister init: ${note}`);

  return written;
}

/**
 * What the scaffold's cluster is called: the name --name gives, or else the
 * one the cluster.toml that --force writes over gives, or else its
 * directory's, as npm, cargo and compose name a project.
 *
 * Compose keeps a cluster's containers and state under its name (ADR-0078 §7).
 * So a scaffold with its recipe's name was one cluster with every other of that
 * recipe, and a cluster given another name than it ran under starts with no
 * state.
 *
 * @param {string|null} named
 * @param {string} outDir
 * @returns {string}
 */
function scaffoldName(named, outDir) {
  const { toml } = clusterFiles(outDir);
  const [name, whose] = named !== null ? [named, `--name ${named}`]
    : existsSync(toml) ? [nameThere(toml), `the cluster keeps the name ${toml} gives it`]
      : [basename(outDir), `the cluster is named after its directory, ${outDir}`];
  const problem = clusterNameProblem(name);
  if (problem === null) return name;
  throw new UsageError(
    `${whose}: a cluster's name must be one compose takes, and ${JSON.stringify(name)} ${problem}` +
      (named === null ? ". Give it another with --name" : ""),
    "--name",
  );
}

/**
 * The name the cluster.toml at `path` gives its cluster, or "". It is read as
 * TOML and no more: it may be one this cloister refuses.
 *
 * @param {string} path
 */
function nameThere(path) {
  const text = readFileSync(path, "utf8");
  let doc;
  try {
    doc = parseToml(text);
  } catch (error) {
    throw new UsageError(`${path} is not TOML, so the name of the cluster it declares is not known. Give one with --name\n${error.message}`, "--name");
  }
  const name = doc.metadata?.name;
  return typeof name === "string" ? name : "";
}

/**
 * The recipe's cluster.toml with the cluster named `name`, in canonical form.
 *
 * @param {string} source the recipe's cluster.toml
 * @param {string} name
 * @returns {Promise<string>}
 */
async function withName(source, name) {
  const cluster = structuredClone(await parseTomlToCluster(source));
  cluster.metadata.name = name;
  return clusterToToml(cluster);
}

/**
 * Refuse a cluster.lock.toml that --force leaves in `outDir`, where the recipe
 * ships none to write over it, when it is not the lock of the declaration the
 * scaffold gets: the render would refuse it once the scaffold was half written
 * (ADR-0026, amended 2026-12-27). It is not removed: it may record what no
 * resolve writes again, a local build's digest or an imported rootfs.
 *
 * @param {string} outDir
 * @param {string} declaration the cluster.toml to be written there
 * @param {string} recipe its name, for the refusal
 */
async function holdLockLeft(outDir, declaration, recipe) {
  const path = clusterFiles(outDir).lock;
  let differences;
  try {
    const lock = readLock(path);
    if (lock === null) return;
    differences = lockDifferences(await parseTomlToCluster(declaration), lock);
  } catch (error) {
    throw new UsageError(error.message);
  }
  if (differences.length === 0) return;
  throw new UsageError(
    `${path} is the lock of another cluster.toml than recipe ${recipe}'s, which ships none:\n` +
      `${differences.map((said) => `  - ${said}`).join("\n")}\n` +
      "Move it away, or give another --out.",
  );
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

// ── Entrypoint ────────────────────────────────────────────────────────────

/**
 * @param {readonly string[]} argv what follows `cloister init`
 * @param {{log?: (s: string) => void, errLog?: (s: string) => void}} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const log = deps.log ?? ((s) => console.log(s));
  const errLog = deps.errLog ?? ((s) => console.error(s));
  // Help is the declaration's (cli/help.mjs), however main is reached.
  const help = helpFor(["init", ...argv]);
  if (help !== undefined) {
    log(help);
    return 0;
  }
  /** @param {UsageError} e */
  const refuse = (e) => {
    errLog(`error: ${e.message}`);
    // What only this command knows: the recipes there are, for a command
    // line whose --recipe is missing or has no value.
    if (e.flag === "--recipe") {
      const recipesRoot = findRecipesRoot(HERE);
      errLog(`Known recipes: ${(recipesRoot ? listRecipes(recipesRoot) : []).join(", ") || "(none found)"}`);
    }
    return 2;
  };

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) return refuse(e);
    throw e;
  }

  try {
    await runInit(opts, { ...deps, log });
    return 0;
  } catch (e) {
    if (e instanceof UsageError) return refuse(e);
    throw e;
  }
}
