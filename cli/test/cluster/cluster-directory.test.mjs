// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A command that acts on a cluster acts on the directory it is asked of: the
// one --dir names, or else the one it is run in
// (cli/lib/cluster/cluster-directory.mjs; ADR-0026, amended 2026-12-27).
//
// `add`, `artifacts pull` and `runtime plan` fell back on the checkout the CLI
// runs from, so in a scaffolded cluster each acted on another cluster's files,
// and nothing it printed said so. So every command that takes a cluster
// directory runs here as a process, in a directory with nothing in it and in
// one whose cluster.toml the parser refuses: what it says names the file it
// read. Neither lets a command write, so one that fell back on this checkout
// would fail here and leave the checkout as it is.
//
// A command finds the two files through one module. The last test reads the
// CLI's scripts with TypeScript's parser: none joins either file's name to a
// directory itself. A name read into a variable is not followed.
//
// Run with:
//   node --test cli/test/cluster/cluster-directory.test.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { collectOciRefs } from "../../commands/artifacts-pull.mjs";
import { listRecipes } from "../../commands/init.mjs";
import { NoClusterError, clusterFiles, clusterText, readCluster } from "../../lib/cluster/cluster-directory.mjs";
import { readResolvedCluster } from "../../lib/cluster/cluster-lock.mjs";
import { generateClusterArtifacts } from "../../lib/cluster/generate.mjs";
import { readLock } from "../../lib/cluster/lockfile.mjs";
import { resolveClusterInputs } from "../../lib/cluster/resolve-inputs.mjs";
import { COMMANDS } from "../../surface.mjs";
import { lineOf, parseScript, trackedScripts } from "../../../lint/lib/scripts.mjs";
import { isTestFile } from "../../../lint/lib/tracked-files.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const CLOISTER = join(ROOT, "bin/cloister.mjs");

/** A directory of the test's own, by its real path, which is the one a process run in it sees. */
function scratch(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cluster-directory-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Run `cloister <argv>` in `cwd`, with a home of the test's own and `echo` for
 * the compose runtime: its status, and what it printed.
 *
 * @returns {Promise<{status: number | null, stdout: string, stderr: string}>}
 */
function cloister(argv, { cwd, home }) {
  const env = { PATH: process.env.PATH, HOME: home, COMPOSE_CMD: "echo", NO_COLOR: "1" };
  const child = spawn(process.execPath, [CLOISTER, ...argv], { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text) => { stdout += text; });
  child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
  return new Promise((done, failed) => {
    child.on("error", failed);
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
}

/** Whether a command takes a cluster directory, by its declaration: a --dir that is no checkout's. */
const takesCluster = (command) => command.worksIn !== "checkout" && (command.flags ?? []).some((flag) => flag.flag === "--dir");

/**
 * How each command that takes a cluster directory is asked, beside the
 * directory. The ref `add` is given resolves nowhere, so no `add` writes.
 */
const ASKED = [
  ["add", ["file:///nowhere/server.json", "--name", "tool"]],
  ["skills list", []],
  ["skills pin", []],
  ["cluster generate", []],
  ["cluster resolve", []],
  ["cluster up", []],
  ["cluster up", ["--env", "local"]],
  ["cluster down", []],
  ["cluster k8s", ["--out", "out"]],
  ["cluster graph", []],
  ["cluster lower", []],
  ["inspect", ["--wrangler", "../wrangler.toml", "--env", "local", "--locked"]],
  ["artifacts pull", []],
  ["runtime plan", ["api", "--workspace", "/workspace"]],
  ["runtime import", ["--bundle", "api"]],
];

/** The name a command's messages start with: `skills list` and `skills pin` share theirs. */
const saidBy = (name) => (name.startsWith("skills ") ? "cloister skills" : `cloister ${name}`);

/** Compose's `up` and `down` ask first for the compose file, which they start and stop. */
const byComposeFile = (name, args) => name === "cluster down" || (name === "cluster up" && args.length === 0);

/**
 * Ask every command in `ASKED` of the cluster directory `dir`: run in it, when
 * it is there, and run in another with --dir. `check` is given what each
 * asking said, once every one has ended: a check that fails removes the
 * directories, and no process may still be writing there.
 */
async function askEach(dir, check) {
  const home = join(dir, "../home");
  const elsewhere = join(dir, "../elsewhere");
  for (const made of [home, elsewhere]) mkdirSync(made);
  writeFileSync(join(dir, "../wrangler.toml"), 'name = "orders"\n');
  const held = () => (existsSync(dir) ? readdirSync(dir) : "no directory");
  const before = held();
  const runs = ASKED.flatMap(([name, args]) => [
    ...(existsSync(dir) ? [{ name, args, given: false, argv: [...name.split(" "), ...args], cwd: dir }] : []),
    { name, args, given: true, argv: [...name.split(" "), ...args, "--dir", dir], cwd: elsewhere },
  ]);
  const said = [];
  for (let at = 0; at < runs.length; at += 6) {
    said.push(...await Promise.all(runs.slice(at, at + 6).map((run) => cloister(run.argv, { cwd: run.cwd, home }))));
  }
  runs.forEach((run, at) => check(run, said[at], `${run.argv.join(" ")} (run in ${run.cwd})`));
  assert.deepEqual(held(), before, "no command wrote into the directory");
  assert.deepEqual(readdirSync(elsewhere), [], "no command wrote where it was run");
}

test("the commands asked here are every one that takes a cluster directory", () => {
  const declared = COMMANDS.filter(takesCluster).map((command) => command.name);
  assert.deepEqual([...new Set(ASKED.map(([name]) => name))].sort(), declared.sort());
});

// `add` and `artifacts pull` said they read "cluster.toml" and took no --dir,
// so nothing in what they declared said whose.
test("a command that says it reads or writes a cluster's files takes the cluster's directory", () => {
  /** Each one that names it another way. */
  const otherwise = {
    "dev serve": "--dir is the checkout it serves, whose cluster.toml it reads",
    init: "--out is the directory it makes a cluster in",
    install: "it installs the checkout it runs from",
    run: "it reads the cluster.toml of the checkout it runs from, which serves the run",
  };
  const naming = COMMANDS.filter(({ detail, summary, flags = [], arguments: given = [] }) =>
    [summary, detail, ...flags.map((flag) => flag.summary), ...given.map((argument) => argument.summary)]
      .some((text) => text?.includes("cluster.toml") || text?.includes("cluster.lock.toml")));
  assert.ok(naming.length > 10, `${naming.length} commands name a cluster's files`);
  assert.deepEqual(naming.filter((command) => !takesCluster(command)).map((command) => command.name).sort(), Object.keys(otherwise).sort());
});

test("each command refuses a directory that holds no cluster, naming it, and writes nothing", async (t) => {
  const empty = join(scratch(t), "empty");
  mkdirSync(empty);
  for (const dir of [empty, join(scratch(t), "not-there")]) {
    await askEach(dir, ({ name, args, given }, { status, stdout, stderr }, asked) => {
      const expected = byComposeFile(name, args)
        ? `cloister cluster: no cluster.compose.yaml in ${dir}. `
        // With no --dir, `inspect` takes a directory with no cluster.toml, unless a flag needs one.
        : name === "inspect" && !given
          ? `cloister inspect: --locked needs a cluster.toml to check against, and there is none in ${dir}. `
          : `${saidBy(name)}: there is no cluster.toml in ${dir}. --dir names the cluster's directory\n`;
      assert.ok(stderr.startsWith(expected), `${asked} said:\n${stderr}${stdout}\nwhere it should start:\n${expected}`);
      assert.equal(status, 2, asked);
    });
  }
});

test("each command reads the cluster.toml of the directory it is asked of", async (t) => {
  const dir = join(scratch(t), "cluster");
  mkdirSync(dir);
  // A table no schema defines, so the parser refuses the file, by its path.
  writeFileSync(join(dir, "cluster.toml"), '[metadata]\nname = "asked"\nversion = "0.1.0"\n\n[nowhere]\nthis = "one"\n');
  writeFileSync(join(dir, "cluster.compose.yaml"), "services: {}\n");
  await askEach(dir, ({ name }, { status, stdout, stderr }, asked) => {
    if (name === "cluster down") {
      // It takes down what the directory's compose file started, and reads no declaration.
      assert.equal(status, 0, `${asked}\n${stderr}`);
      assert.ok(stdout.startsWith(`cloister cluster down: echo -f ${join(dir, "cluster.compose.yaml")} down\n`), `${asked}\n${stdout}`);
      return;
    }
    const expected = `${saidBy(name)}: ${join(dir, "cluster.toml")}: cluster.toml declares "nowhere"`;
    assert.ok(stderr.startsWith(expected), `${asked} said:\n${stderr}${stdout}\nwhere it should start:\n${expected}`);
    assert.notEqual(status, 0, asked);
  });
});

// The Taskfile every scaffold gets has a task that pulls (recipes/_shared/).
test("a scaffold's artifacts pull lists the images its own lock pins, whichever recipe it is of", async (t) => {
  const home = scratch(t);
  const scaffolds = await Promise.all(listRecipes(join(ROOT, "recipes")).map(async (recipe) => {
    const dir = join(home, recipe);
    const made = await cloister(["init", "--recipe", recipe, "--out", dir], { cwd: home, home });
    // Run in the scaffold, once there is one.
    return { dir, made, pull: made.status === 0 ? await cloister(["artifacts", "pull", "--print"], { cwd: dir, home }) : null };
  }));
  const counts = [];
  for (const { dir, made, pull } of scaffolds) {
    assert.equal(made.status, 0, `${dir}\n${made.stderr}`);
    assert.equal(pull.status, 0, `${dir}\n${pull.stderr}`);
    const lock = join(dir, "cluster.lock.toml");
    const pinned = existsSync(lock) ? collectOciRefs(readLock(lock)).filter(({ ref }) => ref !== null) : [];
    assert.deepEqual(
      pull.stdout.split("\n").filter((line) => line.includes(" → ")),
      pinned.map(({ name, bundle, ref }) => `  ${bundle ? `${name} (bundle ${bundle})` : name} → ${ref}  digest-pinned`),
      dir,
    );
    if (pinned.length === 0) assert.equal(pull.stdout, `cloister artifacts pull: ${dir} pins no image a registry holds — nothing to pull\n`);
    counts.push(pinned.length);
  }
  assert.ok(counts.some((count) => count > 0) && counts.includes(0), `the recipes' locks pin ${counts.join(", ")} images`);
});

/** The cluster.toml of a cluster with one bundle, `api`, which runs `image`. */
const running = (image) => [
  "[metadata]", 'name = "shop"', 'version = "0.1.0"', "",
  "[[bundles]]", 'name = "api"', 'kind = "external"', 'tier = "cluster"', "",
  "[bundles.external]", `image = "${image}"`, "",
].join("\n");

test("artifacts pull with no lock: a cluster of local builds has nothing to pull, and one that names a registry's image is told what pins it", async (t) => {
  const home = scratch(t);
  const nothing = (dir) => ({ status: 0, stdout: `cloister artifacts pull: ${dir} pins no image a registry holds — nothing to pull\n`, stderr: "" });
  const refused = (dir) => ({
    status: 2,
    stdout: "",
    stderr: `cloister artifacts pull: there is no ${join(dir, "cluster.lock.toml")}, which pins each image by digest. \`cloister cluster resolve --dir ${dir}\` writes it\n`,
  });
  for (const [image, said] of [
    ["api:dev", nothing],
    ["ghcr.io/shop/api:1.4.0", refused],
    // One written by its digest has a row too, and the pull reads the rows.
    [`ghcr.io/shop/api@sha256:${"a".repeat(64)}`, refused],
  ]) {
    const dir = mkdtempSync(join(home, "shop-"));
    writeFileSync(join(dir, "cluster.toml"), running(image));
    assert.deepEqual(await cloister(["artifacts", "pull", "--print"], { cwd: dir, home }), said(dir), image);
  }
});

test("a command that runs what a lock pins names the lock that is not there", async (t) => {
  const home = scratch(t);
  const dir = join(home, "shop");
  mkdirSync(dir);
  writeFileSync(join(dir, "cluster.toml"), running("api:dev"));
  const none = `there is no ${join(dir, "cluster.lock.toml")}, `;
  for (const [argv, status, stderr] of [
    [["runtime", "plan", "api", "--workspace", "/workspace"], 2, `cloister runtime plan: ${none}which pins the image each bundle runs (ADR-0083)\n`],
    [["runtime", "import", "--bundle", "api"], 1, `cloister runtime import: ${none}and --bundle records into the cluster's lock\n`],
    [["cluster", "up", "--env", "local"], 1, `cloister cluster up: ${none}which pins the image each bundle runs (ADR-0083)\n`],
  ]) {
    assert.deepEqual(await cloister(argv, { cwd: dir, home }), { status, stdout: "", stderr }, argv.join(" "));
  }
});

test("a directory's files are found by the directory, and no function has one of its own to fall back on", async (t) => {
  const dir = scratch(t);
  assert.deepEqual(clusterFiles(dir), { root: dir, toml: join(dir, "cluster.toml"), lock: join(dir, "cluster.lock.toml") });
  // A path is read from where the command runs, and one written with a slash at its end is the same directory's.
  assert.deepEqual(clusterFiles("."), { root: process.cwd(), toml: resolve("cluster.toml"), lock: resolve("cluster.lock.toml") });
  assert.deepEqual(clusterFiles(`${dir}/`), clusterFiles(dir));

  const none = new NoClusterError(`there is no cluster.toml in ${dir}. --dir names the cluster's directory`);
  assert.throws(() => clusterText(dir), none);
  await assert.rejects(readCluster(dir), none);
  await assert.rejects(readResolvedCluster(dir), none);

  const quiet = { log: () => {}, errLog: () => {}, warn: () => {} };
  assert.throws(() => clusterFiles(undefined), TypeError);
  assert.throws(() => clusterText(undefined), TypeError);
  for (const asked of [() => readCluster(undefined), () => readResolvedCluster(undefined), () => resolveClusterInputs(quiet), () => generateClusterArtifacts(quiet)]) {
    await assert.rejects(asked, TypeError, String(asked));
  }
});

// ── One module joins the names ────────────────────────────────────────────

const READER = "cli/lib/cluster/cluster-directory.mjs";
const NAMES = ["cluster.toml", "cluster.lock.toml"];
/** A path that ends in one of the names: `schema/cluster.toml.schema.json` is another file. */
const WRITTEN = /\/cluster(?:\.lock)?\.toml(?!\.?[\w-])/;

/**
 * Each place the script at `path` joins the name of a cluster's file to a
 * directory: a call of a function of node:path that is given the name, or text
 * that holds it after a slash.
 *
 * @returns {string[]} each as `<path>:<line>`
 */
function joinedByHand(path, text) {
  const source = parseScript(path, text);
  /** What the script binds of node:path: its functions, and the module itself. */
  const bound = new Set();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !["node:path", "path"].includes(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause?.name) bound.add(clause.name.text);
    if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) bound.add(clause.namedBindings.name.text);
    else for (const { name } of clause?.namedBindings?.elements ?? []) bound.add(name.text);
  }
  const root = (node) => (ts.isPropertyAccessExpression(node) ? root(node.expression) : node);
  const found = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const called = root(node.expression);
      if (ts.isIdentifier(called) && bound.has(called.text) && node.arguments.some((given) => ts.isStringLiteralLike(given) && NAMES.includes(given.text))) {
        found.push(`${path}:${lineOf(node)}`);
      }
    }
    const written = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node);
    if (written && WRITTEN.test(node.text)) found.push(`${path}:${lineOf(node)}`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("a script that joins a cluster's file to a directory is found, however it is written", () => {
  const head = 'import { join, resolve as at } from "node:path";\nimport * as path from "node:path";\nimport posix from "path";\n';
  for (const code of [
    'join(dir, "cluster.toml")',
    "at(root, `cluster.lock.toml`)",
    'path.join(dir, "cluster.toml")',
    'path.posix.join(dir, "cluster.toml")',
    'posix.resolve("cluster.lock.toml")',
    "`${dir}/cluster.toml`",
    'dir + "/cluster.lock.toml"',
    "`${dir}/cluster.toml: ${problem}`",
    'new URL("../cluster.toml", import.meta.url)',
  ]) {
    assert.deepEqual(joinedByHand("a.mjs", `${head}export const file = ${code};\n`), ["a.mjs:4"], code);
  }
  for (const code of [
    'readLockText(text, "cluster.lock.toml")',
    '["cluster.toml", "README.md"]',
    "`no cluster.toml in ${dir}`",
    '"schema/cluster.toml.schema.json"',
    'join(dir, "cluster.compose.yaml") // beside cluster.toml',
  ]) {
    assert.deepEqual(joinedByHand("a.mjs", `${head}export const file = ${code};\n`), [], code);
  }
});

test("the CLI's scripts find a cluster's files through one module", () => {
  const scripts = trackedScripts(ROOT).filter((path) => /^(?:bin|cli)\//.test(path) && !isTestFile(path));
  assert.ok(scripts.includes(READER) && scripts.includes("bin/cloister.mjs"), `${scripts.length} scripts of the CLI's`);
  const joined = scripts.flatMap((path) => joinedByHand(path, readFileSync(join(ROOT, path), "utf8")));
  assert.deepEqual([...new Set(joined.map((at) => at.split(":")[0]))], [READER], joined.join("\n"));
});
