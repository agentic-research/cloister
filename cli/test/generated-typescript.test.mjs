// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The CLI imports TypeScript, and runs on a Node with no loader: `cloister` is
// bin/cloister.mjs, which Node runs as it is. Every Node `engines.node` admits
// strips a file's types when it imports one, and does no more. It refuses
// syntax that is more than a type (an enum, a constructor's parameter
// properties), and it finds the file a specifier names, adding no extension
// and swapping none. So src/ holds only syntax Node strips and names each file
// it imports as the file is named (tsconfig.json), and lint:layers resolves an
// import as Node does (lint/layers.mjs). The CLI imports the generated schemas
// and the gateway's declaration reader as written
// (cli/lib/cluster/cluster-schema.mjs, cli/lib/cluster/emit-gateway.mjs), and
// a run starts the harness shim with the same Node (cli/lib/harness/launch.mjs).
//
// No other test shows a file Node does not load. The Node tests run with tsx's
// loader (cli/lib/dev/test-runner.mjs), which reads all of TypeScript, so an
// import of such a file passes every one of them and fails for whoever runs
// the command. These start a Node with no loader, and with nothing in its
// environment that names one.
//
// The imports read here are all of them: a CLI module writes each import as
// a literal, and one whose specifier is computed is refused
// (cli/test/cli-boundary.test.mjs).
//
// Run with:
//   node --test cli/test/generated-typescript.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, extname, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import semver from "semver";

import { HARNESS_SHIM } from "../lib/harness/launch.mjs";
import { readImports } from "../../lint/lib/script-imports.mjs";
import { trackedFiles } from "../../lint/lib/tracked-files.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT_URL = pathToFileURL(`${ROOT}/`).href;
const RANGE = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")).engines.node;

/**
 * The Node releases that strip a file's types when it is imported, with no
 * flag and no warning on standard error, by the history Node's "Modules:
 * TypeScript" page gives: on by default from 22.18.0 and 23.6.0, and without
 * the experimental warning from 22.18.0 and 24.3.0. No release of 23 is
 * without the warning.
 */
const STRIPS_TYPES = ">=22.18.0 <23.0.0 || >=24.3.0";

const TYPESCRIPT = new Set([".ts", ".mts", ".cts"]);

/** The CLI's modules: what ships, so not its tests. */
const MODULES = trackedFiles(ROOT, "bin", "cli").filter(
  (file) => extname(file) === ".mjs" && !file.startsWith("cli/test/"),
);

/** Each TypeScript file a CLI module imports, with the modules that import it; and the modules that import tsx. */
function typescriptImports() {
  const imported = new Map();
  const throughTsx = [];
  for (const file of MODULES) {
    const { specifiers } = readImports(file, readFileSync(resolve(ROOT, file), "utf8"));
    if (specifiers.some((spec) => /^tsx(\/|$)/.test(spec))) throughTsx.push(file);
    for (const spec of specifiers) {
      if (!spec.startsWith(".") || !TYPESCRIPT.has(extname(spec))) continue;
      const target = posix.normalize(posix.join(posix.dirname(file), spec));
      imported.set(target, [...(imported.get(target) ?? []), file]);
    }
  }
  return { imported, throughTsx };
}

/** A Node with no loader: no flag names one, and its environment is a PATH. */
function plainNode(args) {
  return spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH } });
}

/** A module's text, run by a Node with no loader, which is given `value`. */
function plainNodeRuns(text, value) {
  const run = plainNode(["--input-type=module", "-e", text, JSON.stringify(value)]);
  assert.equal(run.error, undefined, `Node runs: ${run.error?.message}`);
  assert.equal(run.status, 0, `Node ran the module:\n${run.stderr}`);
  assert.equal(run.stderr, "", "Node loads TypeScript without a warning");
  return JSON.parse(run.stdout);
}

/** Imports each file it is given, and prints why Node refused each one it refused. */
const IMPORT_EACH = `
const [root, files] = JSON.parse(process.argv[1]);
const refused = {};
for (const file of files) {
  try {
    await import(new URL(file, root).href);
  } catch (error) {
    refused[file] = (error.code ?? error.name) + ": " + error.message;
  }
}
process.stdout.write(JSON.stringify(refused));
`;

/** Loads each generated schema twice through the CLI's loader, and prints what it got. */
const LOAD_SCHEMAS = `
const [root] = JSON.parse(process.argv[1]);
const { loadClusterSchema } = await import(new URL("cli/lib/cluster/cluster-schema.mjs", root).href);
const { loadCliSchema } = await import(new URL("cli/lib/output-format.mjs", root).href);
const cluster = await loadClusterSchema();
const cli = await loadCliSchema();
process.stdout.write(JSON.stringify({
  cluster: typeof cluster.ClusterSchema?.parse,
  clusterOnce: cluster === await loadClusterSchema(),
  cli: typeof cli.GraphSchema?.parse,
  cliOnce: cli === await loadCliSchema(),
}));
`;

test("every Node engines.node admits strips types, with no flag and no warning", () => {
  // A prerelease of Node is in a range its release is in, as pnpm reads one
  // (lint/test/node-range.test.mjs).
  assert.ok(
    semver.subset(RANGE, STRIPS_TYPES, { includePrerelease: true }),
    `package.json's engines.node, ${RANGE}, admits a Node outside ${STRIPS_TYPES}: one that does not strip a ` +
    "file's types by itself, or warns on standard error when it does. The CLI imports generated TypeScript as " +
    "written (cli/lib/cluster/cluster-schema.mjs), so that Node does not run it. Narrow the range",
  );
});

test("each TypeScript file a CLI module imports, with every file it imports, is one Node loads by itself", () => {
  const { imported } = typescriptImports();
  for (const file of ["src/generated/cluster.zod.ts", "src/generated/cli.zod.ts", "src/manifest/declaration.ts"]) {
    assert.ok(imported.has(file), `the reader finds the CLI's import of ${file}: it is broken, not the tree`);
  }
  // Importing a file loads every file it imports, so a refusal anywhere
  // beneath it is reported against the file the CLI imports.
  const refused = plainNodeRuns(IMPORT_EACH, [ROOT_URL, [...imported.keys()].sort()]);
  const problems = Object.entries(refused).map(([file, why]) =>
    `${imported.get(file).join(", ")} imports ${file}, which a Node with no loader does not load (${why}). ` +
    "The TypeScript the CLI imports holds only syntax Node strips (tsconfig.json's erasableSyntaxOnly) and names " +
    "each file it imports as the file is named (`./x.ts`, which lint:layers holds)",
  );
  assert.deepEqual(problems, []);
});

test("no CLI module imports tsx", () => {
  const { throughTsx } = typescriptImports();
  assert.deepEqual(
    throughTsx,
    [],
    "tsx is the Node tests' loader, a development dependency: the CLI runs on a Node with no loader, which " +
    "strips the TypeScript it imports by itself, and the one-file build cannot carry tsx, which runs a native " +
    "binary (gen/bundle.mjs). Import the file as written, as cli/lib/cluster/emit-gateway.mjs does",
  );
});

test("the harness shim a run starts loads on a Node with no loader", () => {
  // The shim reads its configuration when it starts, so with none it stops at
  // the first value it needs, which it reaches only once every module loaded.
  const run = plainNode([HARNESS_SHIM]);
  assert.equal(run.error, undefined, `Node runs: ${run.error?.message}`);
  assert.equal(run.status, 1, `the shim stops for want of its configuration:\n${run.stderr}`);
  assert.match(run.stderr, /harness-shim: missing required env CLOISTER_BASE_URL/, "the shim loaded and read its configuration");
  assert.doesNotMatch(run.stderr, /Warning/, "Node loads the shim without a warning");
});

test("the CLI's loaders give one module for each generated schema", () => {
  // Every caller gets the schema the module system holds: a load per parse
  // once kept a copy of the module per call, and grew the heap by megabytes.
  assert.deepEqual(plainNodeRuns(LOAD_SCHEMAS, [ROOT_URL]), {
    cluster: "function",
    clusterOnce: true,
    cli: "function",
    cliOnce: true,
  });
});
