// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `task cluster:dev` runs the bundles cluster.toml declares as processes of
// this host. The launcher is a script, so each test starts it, in a checkout
// that holds what it reads: src/generated/cluster.ts, rendered as
// `task cluster:ts` renders it, and the validator it is read with.
//
// What a process is given: its bundle's declared rows over this shell's
// environment, and no secret. A row that reads one is held to the compose
// env's rule (`secretVariables`, ADR-0074 §4), so the run stops where
// `cloister cluster generate` does, and the plan names each such row of the
// gateway's host with the variable compose reads it from, and holds no value.
//
// Run with:
//   node --import tsx --test dev/test/cluster-dev.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { emitCompose } from "../../cli/lib/cluster/emit-compose.mjs";
import { GATEWAY_ARGS, GATEWAY_WORKER } from "../../cli/lib/cluster/gateway-host.mjs";
import { parseTomlToCluster, renderClusterTs } from "../../cli/lib/cluster/toml-to-cluster.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const LAUNCHER = join(ROOT, "dev/cluster-dev.mjs");
// The launcher imports TypeScript by a path it computes. An absolute loader
// keeps the run independent of the directory it starts in.
const TSX_LOADER = fileURLToPath(import.meta.resolve("tsx"));

/** The variable that overrides a bundle's binary, as the launcher names it. */
const binVariable = (bundle) => `CLUSTER_DEV_BIN_${bundle.toUpperCase().replace(/-/g, "_")}`;

/**
 * A cluster whose gateway's host is not named as this repository's is, with
 * `rows` as its env rows and `placed` as what its compose placement calls a
 * secret, by the row that reads it, and one bundle that names no Worker,
 * with `toolRows`.
 */
function clusterToml({ rows = [], placed = [], toolRows = [] } = {}) {
  const env = (list) => list.map(([name, value]) => `\n[[bundles.external.env]]\nname = "${name}"\n${value}\n`).join("");
  const placement = placed.length === 0
    ? ""
    : `\n[[bundles.placements]]\nenv = "compose"\nkind = "compose"\n${placed.map(([row, secret]) => `\n[[bundles.placements.secrets]]\nvariable = "${row}"\nsecret = "${secret}"\n`).join("")}`;
  return `[metadata]
name = "cluster-dev-test"
version = "0.1.0"

[[bundles]]
description = "gateway"
hypervisorRationale = "test gateway"
kind = "external"
name = "front"
tier = "hypervisor"
workerdServiceName = "${GATEWAY_WORKER}"

[bundles.external]
args = ${JSON.stringify(GATEWAY_ARGS)}
image = "cloister:test"
state = "gateway-store"
${env(rows)}
[[bundles.ports]]
name = "http"
port = 8787
appProtocol = "art.http"
expose = "edge"
${placement}
[[bundles]]
description = "tool"
kind = "external"
name = "tool"
tier = "cluster"

[bundles.external]
args = ["--flag"]
image = "tool:test"
${env(toolRows)}`;
}

/**
 * A checkout that holds what the launcher reads, and a stand-in for every
 * binary: it prints its arguments, then each of `names` as its process holds
 * it. Removed when the test ends.
 */
async function checkout(t, toml, names = []) {
  const dir = mkdtempSync(join(tmpdir(), "cluster-dev-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src/generated"), { recursive: true });
  mkdirSync(join(dir, "src/manifest"), { recursive: true });
  mkdirSync(join(dir, "no-binaries"));
  writeFileSync(join(dir, "src/generated/cluster.ts"), renderClusterTs(await parseTomlToCluster(toml)));
  cpSync(join(ROOT, "src/manifest/cluster-types.ts"), join(dir, "src/manifest/cluster-types.ts"));
  const standIn = join(dir, "stand-in");
  writeFileSync(standIn, `#!/bin/sh\nprintf 'argv %s\\n' "$*"\n${names.map((name) => `printf '${name}=%s\\n' "\${${name}-<unset>}"\n`).join("")}`);
  chmodSync(standIn, 0o755);
  return { dir, standIn };
}

/**
 * Start the launcher in `dir`, in a shell that holds `shell` and no binary on
 * its PATH. The run's directories are the checkout's.
 */
function launch(dir, shell) {
  const r = spawnSync(process.execPath, ["--import", TSX_LOADER, LAUNCHER], {
    cwd: dir,
    env: {
      ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
      PATH: join(dir, "no-binaries"),
      CLUSTER_DEV_RUN_DIR: join(dir, "run"),
      CLUSTER_DEV_DO_DIR: join(dir, "do"),
      ...shell,
    },
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(r.error, undefined, `the launcher did not run to its end: ${r.error}`);
  return r;
}

/** What a started process printed, by the launcher's prefix for its bundle. */
const printedBy = (stdout, bundle) => stdout.split("\n").filter((line) => line.startsWith(`[${bundle}]`)).map((line) => line.slice(21));

const SECRET_ROWS = {
  rows: [
    ["LEVEL", 'value = "debug"'],
    ["KEY", 'secret = "GATEWAY_KEY"'],
    ["PLACED", 'secret = "placed-key"'],
  ],
  placed: [["PLACED", "PLACED_VARIABLE"]],
  toolRows: [
    ["DECLARED", 'value = "declared"'],
    ["OVER", 'value = "declared"'],
  ],
};

/** A shell that holds a value under every name a secret could be read from. */
const SHELL = {
  GATEWAY_KEY: "value-of-the-gateway-key",
  PLACED_VARIABLE: "value-of-the-placed-variable",
  OVER: "from the shell",
  SHELL_ONLY: "from the shell",
};

test("the plan names each secret row of the gateway's host with the variable compose reads it from, holds no value, and a dry run starts nothing (ADR-0074 §4)", async (t) => {
  const { dir, standIn } = await checkout(t, clusterToml(SECRET_ROWS));
  const r = launch(dir, { ...SHELL, CLUSTER_DEV_DRY_RUN: "1", [binVariable("front")]: standIn, [binVariable("tool")]: standIn });
  assert.equal(r.status, 0, r.stderr);
  const plan = r.stdout.split("\n");
  // The bundle that runs the gateway's Worker is run by `wrangler dev`,
  // whatever it is named, with each literal as a var.
  assert.ok(plan.includes(`  ✓ front              ${standIn} dev --local --port 8787 --inspector-port 9229 --var LEVEL:debug`), r.stdout);
  assert.ok(plan.includes(`    env: LEVEL=debug CLOISTER_DO_STORAGE_DIR=${join(dir, "do")}`), r.stdout);
  assert.deepEqual(plan.filter((line) => line.startsWith("    secret: ")), [
    "    secret: KEY is not given here. wrangler dev reads it from .dev.vars; compose and `task serve:local` read it from the variable GATEWAY_KEY",
    "    secret: PLACED is not given here. wrangler dev reads it from .dev.vars; compose and `task serve:local` read it from the variable PLACED_VARIABLE",
  ]);
  assert.ok(plan.includes(`  ✓ tool               ${standIn} --flag`), r.stdout);
  assert.ok(plan.includes("    env: DECLARED=declared OVER=declared"), r.stdout);
  // No row is written with no value, and no secret's value is written.
  const said = r.stdout + r.stderr;
  assert.equal(said.includes("undefined"), false, said);
  for (const value of [SHELL.GATEWAY_KEY, SHELL.PLACED_VARIABLE]) assert.equal(said.includes(value), false, "the plan holds a secret's value");
  // Nothing was started, and nothing was made for a run.
  assert.match(r.stdout, /CLUSTER_DEV_DRY_RUN=1, exiting before spawn/);
  assert.deepEqual(printedBy(r.stdout, "front").concat(printedBy(r.stdout, "tool")), []);
  assert.equal(existsSync(join(dir, "run")), false);
  assert.equal(existsSync(join(dir, "do")), false);
});

test("a process is given its bundle's declared rows over this shell's environment, and no secret (ADR-0074 §4)", async (t) => {
  const names = ["LEVEL", "KEY", "PLACED", "GATEWAY_KEY", "CLOISTER_DO_STORAGE_DIR", "DECLARED", "OVER", "SHELL_ONLY"];
  const { dir, standIn } = await checkout(t, clusterToml(SECRET_ROWS), names);
  const r = launch(dir, { ...SHELL, [binVariable("front")]: standIn, [binVariable("tool")]: standIn });
  assert.equal(r.status, 0, r.stderr);
  // The gateway's host: each literal it declares, in its process and as a var
  // of `wrangler dev`. A row that reads a secret is not set, under its own
  // name or as a var: the shell's variable compose reads it from is the
  // shell's, and stays where it was.
  assert.deepEqual(printedBy(r.stdout, "front"), [
    "argv dev --local --port 8787 --inspector-port 9229 --var LEVEL:debug",
    "LEVEL=debug",
    "KEY=<unset>",
    "PLACED=<unset>",
    `GATEWAY_KEY=${SHELL.GATEWAY_KEY}`,
    `CLOISTER_DO_STORAGE_DIR=${join(dir, "do")}`,
    "DECLARED=<unset>",
    "OVER=from the shell",
    "SHELL_ONLY=from the shell",
  ]);
  // Any other bundle: its rows, the declared value over the shell's, and the
  // rest of the shell's environment beneath them.
  assert.deepEqual(printedBy(r.stdout, "tool"), [
    "argv --flag",
    "LEVEL=<unset>",
    "KEY=<unset>",
    "PLACED=<unset>",
    `GATEWAY_KEY=${SHELL.GATEWAY_KEY}`,
    "CLOISTER_DO_STORAGE_DIR=<unset>",
    "DECLARED=declared",
    "OVER=declared",
    "SHELL_ONLY=from the shell",
  ]);
});

test("the run stops at a secret row compose refuses, with the refusal `cloister cluster generate` gives (ADR-0074 §4)", async (t) => {
  for (const [toml, refusal] of [
    // Only the gateway's host reads a secret.
    [
      clusterToml({ toolRows: [["TOKEN", 'secret = "TOOL_TOKEN"']] }),
      'bundle "tool" env "TOKEN" takes its value from secret "TOOL_TOKEN". Under compose a secret reaches only the gateway\'s host, ' +
        "whose configuration holds the platform's own keys (ADR-0090 §5). Any other bundle holds no credential: " +
        "the vault injects one on its way out (ADR-0081 §2, ADR-0082). A value that is not a credential is a literal",
    ],
    // And one no variable can be named for is not read from one.
    [
      clusterToml({ rows: [["KEY", 'secret = "gateway-key"']] }),
      'bundle "front" env "KEY" reads secret "gateway-key", which compose takes from a variable of the environment it runs in, ' +
        'and "gateway-key" is not a variable\'s name (letters, digits and "_", not starting with a digit). If the variable has another name, ' +
        'a [[bundles.placements.secrets]] row on its compose placement for env "compose" names the variable',
    ],
  ]) {
    const { dir, standIn } = await checkout(t, toml, ["TOKEN", "KEY"]);
    const r = launch(dir, { TOOL_TOKEN: "value-of-the-tool-token", "gateway-key": "value-of-the-gateway-key", [binVariable("front")]: standIn, [binVariable("tool")]: standIn });
    assert.equal(r.status, 1, r.stdout);
    assert.equal(r.stderr, `cluster-dev: ${refusal}\n`);
    // Nothing was planned or started.
    assert.equal(r.stdout, "");
    assert.equal(existsSync(join(dir, "run")), false);
    // The compose file is refused for the same row, in the same words.
    const cluster = await parseTomlToCluster(toml);
    assert.throws(() => emitCompose(cluster, new Map(), { warn: () => {} }), { message: `emit-compose: ${refusal}` });
  }
});

test("a dry run plans every external bundle of this repository's cluster, and its plan holds no row without a value", async (t) => {
  const cluster = await parseTomlToCluster(readFileSync(join(ROOT, "cluster.toml"), "utf8"));
  const external = cluster.bundles.filter((b) => "external" in b.kind).map((b) => b.name);
  assert.ok(external.length > 1, "the cluster declares one external bundle or none, so the plan was not read");
  // A directory that holds what the launcher looks for where notme's Worker is.
  const dir = mkdtempSync(join(tmpdir(), "cluster-dev-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "no-binaries"));
  writeFileSync(join(dir, "wrangler.toml"), "");
  const r = spawnSync(process.execPath, ["--import", TSX_LOADER, LAUNCHER], {
    cwd: ROOT,
    env: {
      ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
      PATH: join(dir, "no-binaries"),
      CLUSTER_DEV_DRY_RUN: "1",
      CLUSTER_DEV_RUN_DIR: join(dir, "run"),
      CLUSTER_DEV_DO_DIR: join(dir, "do"),
      CLUSTER_DEV_DIR_NOTME_IDENTITY: dir,
      ...Object.fromEntries(external.map((name) => [binVariable(name), join(dir, "stand-in")])),
    },
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const planned = r.stdout.split("\n").filter((line) => line.startsWith("  ✓ ")).map((line) => line.slice(4).split(" ")[0]);
  assert.deepEqual(planned, external);
  assert.equal(r.stdout.includes("undefined"), false, r.stdout);
});
