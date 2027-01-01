// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `task cluster:dev` runs the bundles cluster.toml declares as processes of
// this host. The launcher is a script, so each test starts it, in a checkout
// that holds what it reads: a cluster.toml, and the declaration its gateway
// serves, as `cloister cluster generate` writes it.
//
// What a process is given: its bundle's declared rows over this shell's
// environment, and no secret. A row that reads one is held to the compose
// env's rule (`secretVariables`, ADR-0074 §4), so the run stops where
// `cloister cluster generate` does, and the plan names each such row of the
// gateway's host with the variable compose reads it from, and holds no value.
//
// What runs a bundle: the gateway's Worker and notme's by the wrangler
// installed for each one's directory, and any other bundle by its binary.
//
// What a process writes is relayed a line at a time, headed by its bundle's
// name: a line once it is whole, and one longer than 48 KiB in parts, each
// cut where a character ends.
//
// How a run ends: the launcher's header says, and the tests below start
// programs that end as each case needs. Each program ends by itself within
// thirty seconds, so a test that fails leaves nothing running for long.
//
// Run with:
//   node --test dev/test/cluster-dev.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { emitCompose } from "../../cli/lib/cluster/emit-compose.mjs";
import { GATEWAY_DECLARATION, renderGatewayDeclaration } from "../../cli/lib/cluster/emit-gateway.mjs";
import { GATEWAY_ARGS, GATEWAY_DIRECTORY, GATEWAY_WORKER } from "../../cli/lib/cluster/gateway-host.mjs";
import { runsGateway } from "../../cli/lib/cluster/hosts.mjs";
import { parseTomlToCluster } from "../../cli/lib/cluster/toml-to-cluster.mjs";
import { wranglerBin } from "../../cli/lib/dev/wrangler-bin.mjs";
import { STOP_SIGNALS } from "../../cli/lib/stop-signals.mjs";
import { FROM_TOML, staleDeclaration } from "../../cli/test/fixtures/cluster-copy.mjs";
import { editToml } from "../../cli/test/fixtures/parsed.mjs";
import { eventually, stillRuns } from "../../cli/test/fixtures/stand-ins.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const LAUNCHER = join(ROOT, "dev/cluster-dev.mjs");

/** The variable that overrides a bundle's binary, as the launcher names it. */
const binVariable = (bundle) => `CLUSTER_DEV_BIN_${bundle.toUpperCase().replace(/-/g, "_")}`;

/**
 * A cluster whose gateway's host is not named as this repository's is, with
 * `rows` as its env rows and `placed` as what its compose placement calls a
 * secret, by the row that reads it, and one bundle that names no Worker,
 * with `toolRows` and `toolArgs`. Each of `others` is a further bundle like
 * it: its name, or its name with its `args` and its `ports`, each a number or
 * a socket's path. The gateway's host is hypervisor-tier, and the rest are
 * cluster-tier.
 */
function clusterToml({ rows = [], placed = [], toolRows = [], toolArgs = ["--flag"], others = [] } = {}) {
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
args = ${JSON.stringify(toolArgs)}
image = "tool:test"
${env(toolRows)}
[[bundles.ports]]
name = "ctl"
port = 9000
appProtocol = "art.http"
expose = "none"
${others.map((other) => (typeof other === "string" ? { name: other } : other)).map(({ name, args = [], ports = [] }) => `
[[bundles]]
description = "${name}"
kind = "external"
name = "${name}"
tier = "cluster"

[bundles.external]
args = ${JSON.stringify(args)}
image = "${name}:test"
${ports.map((port, i) => `
[[bundles.ports]]
name = "p${i}"
${typeof port === "number" ? "port" : "socket"} = ${JSON.stringify(port)}
appProtocol = "art.http"
expose = "cluster"
`).join("")}`).join("")}`;
}

/** notme's bundle, whose Worker `wrangler dev` runs. A port served on a socket is no number of its. */
const NOTME = { name: "notme-identity", ports: ["/run/cloister-uds/notme.sock", 8788] };

/** The one value in a checkout's .env.local, which is wrangler's to read. */
const IN_ENV_LOCAL = "value-in-env-local";

/**
 * A checkout that holds what the launcher reads, an .env.local, and a
 * stand-in for every binary: it prints its arguments, then each of `names` as
 * its process holds it. Removed when the test ends.
 */
async function checkout(t, toml, names = []) {
  const dir = mkdtempSync(join(tmpdir(), "cluster-dev-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, GATEWAY_DIRECTORY));
  mkdirSync(join(dir, "no-binaries"));
  writeFileSync(join(dir, "cluster.toml"), toml);
  writeFileSync(join(dir, GATEWAY_DECLARATION), await renderGatewayDeclaration(await parseTomlToCluster(toml)));
  writeFileSync(join(dir, ".env.local"), `KEY=${IN_ENV_LOCAL}\n`);
  const standIn = join(dir, "stand-in");
  writeFileSync(standIn, `#!/bin/sh\nprintf 'argv %s\\n' "$*"\n${names.map((name) => `printf '${name}=%s\\n' "\${${name}-<unset>}"\n`).join("")}`);
  chmodSync(standIn, 0o755);
  return { dir, standIn };
}

/**
 * The environment the launcher is started in: `shell`, and no binary on its
 * PATH, so a bundle is run only where a test names its binary. The run's
 * directories are the checkout's.
 */
const launcherEnv = (dir, shell) => ({
  ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
  PATH: join(dir, "no-binaries"),
  CLUSTER_DEV_RUN_DIR: join(dir, "run"),
  CLUSTER_DEV_DO_DIR: join(dir, "do"),
  ...shell,
});

/** Start the launcher in `dir`, in a shell that holds `shell`, and wait for its end. */
function launch(dir, shell) {
  const r = spawnSync(process.execPath, [LAUNCHER], {
    cwd: dir,
    env: launcherEnv(dir, shell),
    encoding: "utf8",
    timeout: 120_000,
    // A plan can hold a long argument.
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(r.error, undefined, `the launcher did not run to its end: ${r.error}`);
  return r;
}

/**
 * Start the launcher in `dir` and leave it running, at the head of a process
 * group of its own, as a shell starts a job: a signal sent to that group is
 * what a terminal sends. `seen` resolves once the launcher has printed each
 * of its texts, and `over` with how the launcher ended.
 */
function start(t, dir, shell) {
  const child = spawn(process.execPath, [LAUNCHER], {
    cwd: dir,
    env: launcherEnv(dir, shell),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const running = () => child.exitCode === null && child.signalCode === null;
  // A test that fails leaves no launcher running.
  t.after(() => { if (running()) child.kill("SIGKILL"); });
  const out = { stdout: "", stderr: "" };
  const watchers = new Set();
  const changed = () => { for (const watch of [...watchers]) watch(); };
  for (const stream of ["stdout", "stderr"]) {
    child[stream].setEncoding("utf8");
    child[stream].on("data", (text) => { out[stream] += text; changed(); });
  }
  const over = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status, signal) => { resolve({ status, signal, ...out }); changed(); });
  });
  const seen = (...texts) => new Promise((resolve, reject) => {
    const watch = () => {
      const printed = out.stdout + out.stderr;
      if (texts.every((text) => printed.includes(text))) {
        watchers.delete(watch);
        resolve();
      } else if (!running()) {
        watchers.delete(watch);
        reject(new Error(`the launcher ended before it printed ${JSON.stringify(texts)}:\n${printed}`));
      }
    };
    watchers.add(watch);
    watch();
  });
  return { child, out, over, seen };
}

/** An executable in `dir` that runs `lines` under sh. */
function program(dir, name, lines) {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${lines.join("\n")}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** A program that says `words` on stderr and exits with `status`. */
const exits = (status, words = "last words") => [`echo "${words}" >&2`, `exit ${status}`];

/** Lines that wait for the file `ready`, for thirty seconds at most. */
const waitsFor = (ready) => ["i=0", `while [ ! -e "${ready}" ] && [ $i -lt 600 ]; do /bin/sleep 0.05; i=$((i+1)); done`];

/**
 * What has the launcher run `standIn` for the gateway's host and for each of
 * `others`, whose output a test reads. The gateway's host is
 * hypervisor-tier, so its end stops the run, and a program that is stopped
 * prints no more. It ends once each of the others has printed.
 */
function runsStandIn(dir, standIn, others) {
  const printed = (name) => join(dir, `${name}-printed`);
  const runs = (name, lines) => [binVariable(name), program(dir, `${name}-stand-in`, [`"${standIn}" "$@"`, ...lines])];
  return Object.fromEntries([
    runs("front", others.flatMap((name) => waitsFor(printed(name)))),
    ...others.map((name) => runs(name, [`: > "${printed(name)}"`])),
  ]);
}

/**
 * Lines that start a sleep of thirty seconds in the background, `$sleeper`,
 * and go on once it runs as a program of its own. A signal that reaches the
 * shell's child after the fork and before the program starts is taken by the
 * handler the child has from the shell, and lost: a program that said it
 * served before then could leave its sleep running when it is stopped. A
 * shell started for the sleep marks a file once it runs, which it does with
 * the handlers a program starts with, and then becomes the sleep.
 */
const SLEEPS = [
  'started="$0.$$.started"',
  `/bin/sh -c ': > "$1"; exec /bin/sleep 30' sh "$started" &`,
  "sleeper=$!",
  ...waitsFor("$started"),
];

/**
 * A program that serves until it is stopped, for thirty seconds at most. It
 * says which signal stopped it, stops what it started, and exits with a
 * status no test expects of a run. SIGUSR1 has it say it is still serving.
 * Once it serves it makes the file `ready`, where one is named.
 */
const serves = (ready = "") => [
  // A signal can arrive before the sleep is started, and then `$!` names nothing.
  ...["TERM", "INT", "HUP", "QUIT"].map((signal) => `trap 'echo "stopped by ${signal}"; kill $! 2>/dev/null; exit 7' ${signal}`),
  `trap 'echo "still serving" >&2' USR1`,
  ...SLEEPS,
  ...(ready === "" ? [] : [`: > "${ready}"`]),
  'echo "serving as $$"',
  // A trapped signal ends `wait`, so it is asked again until the sleep has ended.
  'while kill -0 "$sleeper" 2>/dev/null; do wait "$sleeper"; done',
];
const SERVES = serves();

/**
 * A program that waits for the file `ready`, then ends as `exits(status)`
 * does: a test that has one program end while another serves cannot have it
 * end first.
 */
const exitsOnce = (ready, status) => [...waitsFor(ready), ...exits(status)];

/** The id a serving program printed, by the launcher's prefix for its bundle. */
function servingAs(stdout, bundle) {
  const line = printedBy(stdout, bundle).find((text) => text.startsWith("serving as "));
  assert.ok(line, `"${bundle}" did not say what it is serving as:\n${stdout}`);
  return Number(line.slice("serving as ".length));
}

/** Process `id`'s state as `ps` prints it, or "" when no process has the id. */
function stateOf(id) {
  const r = spawnSync("ps", ["-o", "stat=", "-p", String(id)], { encoding: "utf8" });
  assert.equal(r.error, undefined, `ps did not run: ${r.error}`);
  return r.stdout.trim();
}

/** What a started process printed, by the launcher's prefix for its bundle. */
const printedBy = (stdout, bundle) => stdout.split("\n").filter((line) => line.startsWith(`[${bundle}]`)).map((line) => line.slice(21));

const SECRET_ROWS = {
  rows: [
    ["LEVEL", 'value = "debug"'],
    ["ORIGIN", 'value = "http://localhost:${CLOISTER_PORT_http}"'],
    ["KEY", 'secret = "GATEWAY_KEY"'],
    ["PLACED", 'secret = "placed-key"'],
  ],
  placed: [["PLACED", "PLACED_VARIABLE"]],
  toolRows: [
    ["DECLARED", 'value = "declared"'],
    ["OVER", 'value = "declared"'],
    ["LISTEN", 'value = "${CLOISTER_ADDR_ctl}"'],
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
  // It binds the checkout's .env.local alone, and none of its own variables,
  // and its port answers as the Worker alone (ADR-0042, amended 2027-01-01).
  assert.ok(plan.includes(
    `  ✓ front              ${standIn} dev --config ${join(dir, "wrangler.toml")} --local --ip 127.0.0.1 --port 8787 --inspector-port 9229 --env-file ${join(dir, ".env.local")} --var LEVEL:debug --var ORIGIN:http://localhost:8787`,
  ), r.stdout);
  assert.ok(plan.includes(
    `    env: LEVEL=debug ORIGIN=http://localhost:8787 CLOISTER_DO_STORAGE_DIR=${join(dir, "do")} ` +
    "CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=true CLOUDFLARE_INCLUDE_PROCESS_ENV=false DOTENV_KEY= X_LOCAL_EXPLORER=false",
  ), r.stdout);
  assert.deepEqual(plan.filter((line) => line.startsWith("    secret: ")), [
    "    secret: KEY is not given here. wrangler dev reads it from .env.local; compose and `task serve:local` read it from the variable GATEWAY_KEY",
    "    secret: PLACED is not given here. wrangler dev reads it from .env.local; compose and `task serve:local` read it from the variable PLACED_VARIABLE",
  ]);
  assert.ok(plan.includes(`  ✓ tool               ${standIn} --flag`), r.stdout);
  assert.ok(plan.includes("    env: DECLARED=declared OVER=declared LISTEN=127.0.0.1:9000"), r.stdout);
  // The checkout has an .env.local, so nothing is said of one missing.
  assert.equal(plan.some((line) => line.startsWith("    .env.local")), false, r.stdout);
  // No row is written with no value, and no secret's value is written.
  const said = r.stdout + r.stderr;
  assert.equal(said.includes("undefined"), false, said);
  for (const value of [SHELL.GATEWAY_KEY, SHELL.PLACED_VARIABLE, IN_ENV_LOCAL]) assert.equal(said.includes(value), false, "the plan holds a secret's value");
  // Nothing was started, and nothing was made for a run.
  assert.match(r.stdout, /CLUSTER_DEV_DRY_RUN=1, exiting before spawn/);
  assert.deepEqual(printedBy(r.stdout, "front").concat(printedBy(r.stdout, "tool")), []);
  assert.equal(existsSync(join(dir, "run")), false);
  assert.equal(existsSync(join(dir, "do")), false);
});

test("a process is given its bundle's declared rows over this shell's environment, and no secret (ADR-0074 §4)", async (t) => {
  const names = ["LEVEL", "ORIGIN", "KEY", "PLACED", "GATEWAY_KEY", "CLOISTER_DO_STORAGE_DIR", "DECLARED", "OVER", "LISTEN", "SHELL_ONLY"];
  const { dir, standIn } = await checkout(t, clusterToml(SECRET_ROWS), names);
  const r = launch(dir, { ...SHELL, ...runsStandIn(dir, standIn, ["tool"]) });
  assert.equal(r.status, 0, r.stderr);
  // The gateway's host: each literal it declares, in its process and as a var
  // of `wrangler dev`. A row that reads a secret is not set, under its own
  // name or as a var: the shell's variable compose reads it from is the
  // shell's, and stays where it was.
  assert.deepEqual(printedBy(r.stdout, "front"), [
    `argv dev --config ${join(dir, "wrangler.toml")} --local --ip 127.0.0.1 --port 8787 --inspector-port 9229 --env-file ${join(dir, ".env.local")} --var LEVEL:debug --var ORIGIN:http://localhost:8787`,
    "LEVEL=debug",
    "ORIGIN=http://localhost:8787",
    "KEY=<unset>",
    "PLACED=<unset>",
    `GATEWAY_KEY=${SHELL.GATEWAY_KEY}`,
    `CLOISTER_DO_STORAGE_DIR=${join(dir, "do")}`,
    "DECLARED=<unset>",
    "OVER=from the shell",
    "LISTEN=<unset>",
    "SHELL_ONLY=from the shell",
  ]);
  // Any other bundle: its rows, the declared value over the shell's, and the
  // rest of the shell's environment beneath them.
  assert.deepEqual(printedBy(r.stdout, "tool"), [
    "argv --flag",
    "LEVEL=<unset>",
    "ORIGIN=<unset>",
    "KEY=<unset>",
    "PLACED=<unset>",
    `GATEWAY_KEY=${SHELL.GATEWAY_KEY}`,
    "CLOISTER_DO_STORAGE_DIR=<unset>",
    "DECLARED=declared",
    "OVER=declared",
    "LISTEN=127.0.0.1:9000",
    "SHELL_ONLY=from the shell",
  ]);
});

test("in a checkout with no .env.local the gateway's wrangler is named an empty file, and the plan says the checkout has none (ADR-0042)", async (t) => {
  const { dir, standIn } = await checkout(t, clusterToml());
  rmSync(join(dir, ".env.local"));
  // wrangler is a Node program, and Node reads the files its command line
  // names before the program starts.
  const script = join(dir, "wrangler.mjs");
  writeFileSync(script, "console.log(process.argv.slice(2).join(' '));\n");
  const r = launch(dir, {
    [binVariable("front")]: program(dir, "wrangler", [`exec "${process.execPath}" "${script}" "$@"`]),
    [binVariable("tool")]: standIn,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.split("\n").includes(
    "    .env.local: this checkout has none, so wrangler dev binds no value from it. `cloister dev bootstrap` writes one",
  ), r.stdout);
  assert.deepEqual(printedBy(r.stdout, "front"), [
    `dev --config ${join(dir, "wrangler.toml")} --local --ip 127.0.0.1 --port 8787 --inspector-port 9229 --env-file ${devNull}`,
  ]);
});

test("the run stops where the checkout's .env.local has a vault beside it, and says which file to remove (ADR-0042)", async (t) => {
  const { dir, standIn } = await checkout(t, clusterToml());
  const file = join(dir, ".env.local");
  writeFileSync(`${file}.vault`, "");
  const r = launch(dir, { [binVariable("front")]: standIn, [binVariable("tool")]: standIn });
  assert.equal(r.status, 1, r.stdout);
  assert.equal(
    r.stderr,
    `cluster-dev: ${file}.vault is read in place of ${file} where DOTENV_KEY is set, and a file wrangler is named can set it: ` +
    `remove ${file}.vault, so ${file} is bound as written\n`,
  );
  // Nothing was planned or started.
  assert.equal(r.stdout, "");
  assert.equal(existsSync(join(dir, "run")), false);
});

test("the run stops where the declaration its gateway would serve is not what cluster.toml renders now, and so does a dry run (ADR-0090 §4)", async (t) => {
  const { dir, standIn } = await checkout(t, clusterToml());
  appendFileSync(join(dir, "cluster.toml"), '\n[gateway.metadata]\nname = "renamed"\nversion = "0.1.0"\n');
  for (const dry of ["", "1"]) {
    const r = launch(dir, { CLUSTER_DEV_DRY_RUN: dry, [binVariable("front")]: standIn, [binVariable("tool")]: standIn });
    assert.deepEqual([r.status, r.stdout, r.stderr], [1, "", `cluster-dev: ${staleDeclaration(realpathSync(dir), FROM_TOML)}\n`]);
    assert.equal(existsSync(join(dir, "run")), false);
  }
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

test("a dry run plans every external bundle of this repository's cluster, the gateway's host on this checkout's wrangler, and its plan holds no row without a value", async (t) => {
  const cluster = await parseTomlToCluster(readFileSync(join(ROOT, "cluster.toml"), "utf8"));
  const external = cluster.bundles.filter((b) => "external" in b.kind).map((b) => b.name);
  assert.ok(external.length > 1, "the cluster declares one external bundle or none, so the plan was not read");
  const gateway = cluster.bundles.find(runsGateway).name;
  // A directory that holds what the launcher looks for where notme's Worker is.
  const dir = mkdtempSync(join(tmpdir(), "cluster-dev-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "no-binaries"));
  writeFileSync(join(dir, "wrangler.toml"), "");
  const r = spawnSync(process.execPath, [LAUNCHER], {
    cwd: ROOT,
    env: {
      ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
      PATH: join(dir, "no-binaries"),
      CLUSTER_DEV_DRY_RUN: "1",
      CLUSTER_DEV_RUN_DIR: join(dir, "run"),
      CLUSTER_DEV_DO_DIR: join(dir, "do"),
      CLUSTER_DEV_DIR_NOTME_IDENTITY: dir,
      // No program is named for the gateway's host.
      ...Object.fromEntries(external.filter((name) => name !== gateway).map((name) => [binVariable(name), join(dir, "stand-in")])),
    },
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const planned = r.stdout.split("\n").filter((line) => line.startsWith("  ✓ ")).map((line) => line.slice(4).split(" ")[0]);
  assert.deepEqual(planned, external);
  assert.equal(r.stdout.includes("undefined"), false, r.stdout);
  const installed = wranglerBin(ROOT);
  assert.ok(installed, "this checkout has no wrangler installed: run pnpm install");
  const host = r.stdout.split("\n").find((line) => line.startsWith(`  ✓ ${gateway} `));
  assert.ok(host?.includes(` ${process.execPath} ${installed.bin} dev --config ${join(ROOT, "wrangler.toml")} --local `), r.stdout);
  // notme's wrangler is named the config its directory holds.
  const notme = r.stdout.split("\n").find((line) => line.startsWith("  ✓ notme-identity "));
  assert.ok(notme?.includes(` dev --config ${join(dir, "wrangler.toml")} --local `), r.stdout);
});

test("a dry run skips notme's Worker when its directory holds no wrangler config, naming the directory, and plans the rest", async (t) => {
  const cluster = await parseTomlToCluster(readFileSync(join(ROOT, "cluster.toml"), "utf8"));
  const external = cluster.bundles.filter((b) => "external" in b.kind).map((b) => b.name);
  assert.ok(external.includes("notme-identity"), "the cluster declares notme's Worker");
  // A directory as notme's worker directory is checked out: an example
  // config, and none wrangler reads.
  const dir = mkdtempSync(join(tmpdir(), "cluster-dev-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "no-binaries"));
  writeFileSync(join(dir, "wrangler.toml.example"), "");
  const r = spawnSync(process.execPath, [LAUNCHER], {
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
  const lines = r.stdout.split("\n");
  assert.ok(lines.includes(
    `  ✗ notme-identity     skipped: ${dir} holds no wrangler config (wrangler.json, wrangler.jsonc, wrangler.toml) — ` +
    "set CLUSTER_DEV_DIR_NOTME_IDENTITY to the directory wrangler serves notme's Worker from",
  ), r.stdout);
  const planned = lines.filter((line) => line.startsWith("  ✓ ")).map((line) => line.slice(4).split(" ")[0]);
  assert.deepEqual(planned, external.filter((name) => name !== "notme-identity"));
});

// ── What runs a bundle ────────────────────────────────────────────────────

/**
 * A wrangler installed for `dir`, as a package manager lays a package out: the
 * release `version`, a script that runs `before`, then prints which wrangler it
 * is, the Node that runs it, where it runs and its arguments. Returns the script.
 */
function installWrangler(dir, { version = "0.0.0-fixture", before = "" } = {}) {
  const at = join(dir, "node_modules", "wrangler");
  const script = join(at, "bin", "wrangler.js");
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(join(at, "package.json"), JSON.stringify({ name: "wrangler", version, type: "module", bin: { wrangler: "./bin/wrangler.js" } }));
  writeFileSync(script, `import { existsSync, writeFileSync } from "node:fs";
${before}
console.log(JSON.stringify({ wrangler: ${JSON.stringify(script)}, node: process.execPath, cwd: process.cwd(), args: process.argv.slice(2) }));
`);
  return script;
}

/** The plan's line for each bundle, from a run that exits 0. */
function planOf(r) {
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split("\n").filter((line) => /^ {2}[✓✗] /.test(line)).map((line) => line.trimEnd());
}

test("a Worker is run by the wrangler installed for its directory, with the Node that runs the launcher, whatever wrangler PATH holds (ADR-0042)", async (t) => {
  const { dir } = await checkout(t, clusterToml({ others: [NOTME] }));
  const notmeDir = join(dir, "notme", "worker");
  mkdirSync(notmeDir, { recursive: true });
  writeFileSync(join(notmeDir, "wrangler.toml"), "");
  // The gateway's host is hypervisor-tier, so its end stops the run. It ends
  // once notme's wrangler has ended, for thirty seconds at most.
  const over = JSON.stringify(join(dir, "notme-is-over"));
  const front = installWrangler(dir, { before: `for (let i = 0; i < 600 && !existsSync(${over}); i++) await new Promise((next) => setTimeout(next, 50));` });
  const notme = installWrangler(notmeDir, { before: `process.on("exit", () => writeFileSync(${over}, ""));` });
  // The one wrangler on PATH is neither, and nothing there is a Node.
  const onPath = join(dir, "on-path");
  mkdirSync(onPath);
  program(onPath, "wrangler", ['echo "the wrangler on PATH"', "exit 9"]);
  const r = launch(dir, { PATH: onPath, CLUSTER_DEV_DIR_NOTME_IDENTITY: notmeDir });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(printedBy(r.stdout, "front").map((line) => JSON.parse(line)), [{
    wrangler: front,
    node: process.execPath,
    cwd: realpathSync(dir),
    args: ["dev", "--config", join(dir, "wrangler.toml"), "--local", "--ip", "127.0.0.1", "--port", "8787", "--inspector-port", "9229", "--env-file", join(dir, ".env.local")],
  }]);
  assert.deepEqual(printedBy(r.stdout, "notme-identity").map((line) => JSON.parse(line)), [{
    wrangler: notme,
    node: process.execPath,
    cwd: realpathSync(notmeDir),
    args: ["dev", "--config", join(notmeDir, "wrangler.toml"), "--local", "--ip", "127.0.0.1", "--port", "8788", "--inspector-port", "9230"],
  }]);
});

test("each Worker is told to listen on this host's loopback, whatever its config says, and its debugger too where its wrangler takes the flag (ADR-0078 §5)", async (t) => {
  const { dir, standIn } = await checkout(t, clusterToml({ others: [NOTME] }));
  const notmeDir = join(dir, "notme", "worker");
  mkdirSync(notmeDir, { recursive: true });
  writeFileSync(join(notmeDir, "wrangler.toml"), "");
  // The last release that takes no flag for its debugger, and the first that does.
  const front = installWrangler(dir, { version: "4.60.0" });
  const notme = installWrangler(notmeDir, { version: "4.61.0" });
  const shell = { CLUSTER_DEV_DRY_RUN: "1", CLUSTER_DEV_DIR_NOTME_IDENTITY: notmeDir, [binVariable("tool")]: standIn };
  assert.deepEqual(planOf(launch(dir, shell)), [
    `  ✓ front              ${process.execPath} ${front} dev --config ${join(dir, "wrangler.toml")} --local --ip 127.0.0.1 --port 8787 --inspector-port 9229 --env-file ${join(dir, ".env.local")}`,
    `  ✓ tool               ${standIn} --flag`,
    `  ✓ notme-identity     ${process.execPath} ${notme} dev --config ${join(notmeDir, "wrangler.toml")} --local --ip 127.0.0.1 --inspector-ip 127.0.0.1 --port 8788 --inspector-port 9230`,
  ]);
});

test("each Worker's port answers as the Worker alone, unless this shell turns wrangler's explorer on (ADR-0042, amended 2027-01-01)", async (t) => {
  const { dir, standIn } = await checkout(t, clusterToml({ others: [NOTME] }));
  const notmeDir = join(dir, "notme", "worker");
  mkdirSync(notmeDir, { recursive: true });
  writeFileSync(join(notmeDir, "wrangler.toml"), "");
  const stands = Object.fromEntries(["front", "tool", NOTME.name].map((name) => [binVariable(name), standIn]));
  const shell = { CLUSTER_DEV_DRY_RUN: "1", CLUSTER_DEV_DIR_NOTME_IDENTITY: notmeDir, ...stands };
  for (const [set, explorer] of [[{}, "false"], [{ X_LOCAL_EXPLORER: "true" }, "true"]]) {
    const r = launch(dir, { ...shell, ...set });
    assert.equal(r.status, 0, r.stderr);
    // The plan says it of the gateway and of notme's Worker, and of no bundle
    // that is no Worker.
    const said = r.stdout.split(/\n(?= {2}✓ )/).slice(1).map((bundle) => [/^ {2}✓ (\S+)/.exec(bundle)?.[1], / X_LOCAL_EXPLORER=(\S*)/.exec(bundle)?.[1]]);
    assert.deepEqual(said, [["front", explorer], ["tool", undefined], [NOTME.name, explorer]], r.stdout);
  }
});

test("a Worker whose directory has no wrangler installed is skipped, and so is one whose wrangler names no command: the plan says what to install, and which variable names another program", async (t) => {
  const { dir, standIn } = await checkout(t, clusterToml({ others: [NOTME] }));
  const notmeDir = join(dir, "notme-worker");
  const manifest = join(notmeDir, "node_modules", "wrangler", "package.json");
  mkdirSync(dirname(manifest), { recursive: true });
  writeFileSync(join(notmeDir, "wrangler.toml"), "");
  writeFileSync(manifest, JSON.stringify({ name: "wrangler", version: "0.0.0-fixture" }));
  // A wrangler on PATH is installed for neither.
  const onPath = join(dir, "on-path");
  mkdirSync(onPath);
  program(onPath, "wrangler", exits(9));
  const shell = { CLUSTER_DEV_DRY_RUN: "1", PATH: onPath, CLUSTER_DEV_DIR_NOTME_IDENTITY: notmeDir, [binVariable("tool")]: standIn };
  // A variable set empty names no program.
  assert.deepEqual(planOf(launch(dir, { ...shell, [binVariable("front")]: "" })), [
    `  ✗ front              skipped: no wrangler is installed in ${dir} (install its dependencies there, or set CLUSTER_DEV_BIN_FRONT to override)`,
    `  ✓ tool               ${standIn} --flag`,
    `  ✗ notme-identity     skipped: the wrangler in ${notmeDir} could not be read (${manifest} names no wrangler command: its "bin" has no "wrangler")`,
  ]);
  // A program the operator names runs in place of either, on the same arguments.
  assert.deepEqual(planOf(launch(dir, { ...shell, [binVariable("front")]: standIn, [binVariable("notme-identity")]: standIn })), [
    `  ✓ front              ${standIn} dev --config ${join(dir, "wrangler.toml")} --local --ip 127.0.0.1 --port 8787 --inspector-port 9229 --env-file ${join(dir, ".env.local")}`,
    `  ✓ tool               ${standIn} --flag`,
    `  ✓ notme-identity     ${standIn} dev --config ${join(notmeDir, "wrangler.toml")} --local --ip 127.0.0.1 --port 8788 --inspector-port 9230`,
  ]);
});

test("a bundle whose Worker `wrangler dev` runs declares one TCP port: with none, or with several, the run stops and names the bundle", async (t) => {
  for (const [ports, said] of [[["/run/cloister-uds/notme.sock"], "no TCP port"], [[8788, 8789], "TCP ports 8788, 8789"]]) {
    const { dir, standIn } = await checkout(t, clusterToml({ others: [{ ...NOTME, ports }] }));
    const notmeDir = join(dir, "notme-worker");
    mkdirSync(notmeDir);
    writeFileSync(join(notmeDir, "wrangler.toml"), "");
    const r = launch(dir, { CLUSTER_DEV_DIR_NOTME_IDENTITY: notmeDir, ...Object.fromEntries(["front", "tool", NOTME.name].map((name) => [binVariable(name), standIn])) });
    assert.equal(r.status, 1, r.stdout);
    assert.equal(r.stderr, `cluster-dev: bundle "notme-identity" declares ${said}, and wrangler dev serves a Worker at one\n`);
    assert.doesNotMatch(r.stdout, /argv/, "nothing was started");
  }
});

/**
 * A run directory of the test's own directly under /tmp, whose path leaves a
 * socket's in it within what the kernel takes, wherever the tests' temp
 * directory is. Removed when the test ends.
 */
function shortRunDirectory(t) {
  const dir = mkdtempSync("/tmp/cluster-dev-run-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a socket a bundle serves is one of the run's own, named for the bundle and its port, in the bundle's arguments and in the env row of the bundle that dials it", async (t) => {
  // Each is in its own container's directory, so the two files have one name.
  const names = ["store", "index"];
  const declared = (name) => `/run/cloister-uds/${name}/server.sock`;
  const { dir, standIn } = await checkout(t, `${clusterToml({
    toolRows: names.map((name) => [`${name.toUpperCase()}_SOCK`, `connection = "${name}"`]),
    others: names.map((name, i) => ({ name, args: ["--listen", declared(name), `${declared(name)}.log`], ports: [9100 + i, declared(name)] })),
  })}${names.map((name) => `
[[connections]]
from = "tool"
name = "${name}"
appProtocol = "art.http"

[[connections.targets]]
env = "compose"
bundle = "${name}"
port = "p1"
`).join("")}`, ["STORE_SOCK", "INDEX_SOCK"]);
  const run = shortRunDirectory(t);
  const r = launch(dir, { CLUSTER_DEV_RUN_DIR: run, ...runsStandIn(dir, standIn, ["tool", ...names]) });
  assert.equal(r.status, 0, r.stderr);
  const here = (name) => join(run, `${name}.p1.sock`);
  for (const name of names) {
    assert.deepEqual(printedBy(r.stdout, name), [`argv --listen ${here(name)} ${declared(name)}.log`, "STORE_SOCK=<unset>", "INDEX_SOCK=<unset>"]);
  }
  assert.deepEqual(printedBy(r.stdout, "tool"), ["argv --flag", `STORE_SOCK=${here("store")}`, `INDEX_SOCK=${here("index")}`]);
});

test("a program is given, where its arguments and its rows name a connection, the address its target listens at on this host, and the run stops where it has none here (ADR-0078 §5)", async (t) => {
  const at = (form) => `\${CLOISTER_CONNECTION_${form}_store}`;
  const ports = [9100, "/run/cloister-uds/store/server.sock"];
  const cluster = (more, target = 'bundle = "store"\nport = "p0"') => `${clusterToml({ others: [{ name: "store", args: ["--listen", "${CLOISTER_ADDR_p0}"], ports }], ...more })}
[[connections]]
from = "tool"
name = "store"
appProtocol = "art.http"

[[connections.targets]]
env = "compose"
${target}
`;
  const { dir, standIn } = await checkout(t, cluster({
    toolArgs: ["--store", at("URL"), `--peers=${at("ADDR")},${at("ADDR")}`],
    toolRows: [["STORE_HOST", `value = "${at("HOST")}"`], ["STORE_PORT", `value = "${at("PORT")}"`], ["STORE_URL", 'connection = "store"\npath = "/v1"']],
  }), ["STORE_HOST", "STORE_PORT", "STORE_URL"]);
  const r = launch(dir, runsStandIn(dir, standIn, ["tool", "store"]));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(printedBy(r.stdout, "tool"), [
    "argv --store http://127.0.0.1:9100 --peers=127.0.0.1:9100,127.0.0.1:9100",
    "STORE_HOST=127.0.0.1",
    "STORE_PORT=9100",
    "STORE_URL=http://127.0.0.1:9100/v1",
  ]);
  assert.equal(printedBy(r.stdout, "store")[0], "argv --listen 127.0.0.1:9100");

  // The connection reaches a Service in another environment, and nothing in this one.
  for (const [more, what] of [[{ toolArgs: [at("HOST")] }, "args[0]"], [{ toolRows: [["STORE_HOST", `value = "${at("HOST")}"`]] }, 'env "STORE_HOST"']]) {
    const elsewhere = await checkout(t, editToml(cluster(more), (doc) => {
      doc.bundles.find((b) => b.name === "tool").placements = [{ env: "compose", kind: "compose" }, { env: "prod", kind: "kubernetes", manifest: "tool.yaml" }];
      doc.connections[0].targets = [{ env: "prod", kubernetesService: { name: "store", namespace: "platform", port: 80 } }];
    }));
    const stopped = launch(elsewhere.dir, runsStandIn(elsewhere.dir, elsewhere.standIn, ["tool", "store"]));
    assert.deepEqual([stopped.status, stopped.stderr, stopped.stdout], [1, `cluster-dev: bundle "tool" ${what} names connection "store", which has no target for env "compose", the one a run on this host runs
`, ""]);
  }
});

test("a run directory that leaves a socket's path over the limit stops the run before anything starts, by the path", async (t) => {
  const socket = "/run/cloister-uds/store/server.sock";
  const { dir, standIn } = await checkout(t, clusterToml({ others: [{ name: "store", args: [socket], ports: [9100, socket] }] }));
  const within = shortRunDirectory(t);
  /** The run directory in which the socket's path is `bytes` long. */
  const giving = (bytes) => join(within, "r".repeat(bytes - Buffer.byteLength(join(within, "x", "store.p1.sock")) + 1));
  const started = (run) => launch(dir, { CLUSTER_DEV_RUN_DIR: run, ...runsStandIn(dir, standIn, ["tool", "store"]) });
  const longest = started(giving(103));
  assert.equal(longest.status, 0, longest.stderr);
  assert.deepEqual(printedBy(longest.stdout, "store"), [`argv ${join(giving(103), "store.p1.sock")}`]);
  const over = started(giving(104));
  assert.equal(over.status, 1, over.stdout);
  assert.equal(over.stderr, `cluster-dev: ${join(giving(104), "store.p1.sock")} is 104 bytes, over the 103 that macOS takes for a unix socket's path: set CLUSTER_DEV_RUN_DIR to a shorter directory\n`);
  assert.doesNotMatch(over.stdout, /argv/, "nothing was started");
});

test("any other bundle is run by its binary on PATH, rosary's being rsry and llo's leyline, and one PATH holds none for is skipped: the plan names the binary, and the variable that names another program", async (t) => {
  const { dir, standIn } = await checkout(t, clusterToml({ others: ["rosary", "llo", "absent", "unmarked"] }));
  const onPath = join(dir, "on-path");
  mkdirSync(onPath);
  const tool = program(onPath, "tool", exits(0));
  const rsry = program(onPath, "rsry", exits(0));
  const leyline = program(onPath, "leyline", exits(0));
  program(onPath, "rosary", exits(9));
  // The names first as no program's: a directory's, and a file's that no one
  // may execute.
  const first = join(dir, "first");
  mkdirSync(join(first, "tool"), { recursive: true });
  writeFileSync(join(first, "rsry"), "", { mode: 0o644 });
  writeFileSync(join(first, "unmarked"), "", { mode: 0o644 });
  const r = launch(dir, { CLUSTER_DEV_DRY_RUN: "1", PATH: `${first}:${onPath}`, [binVariable("front")]: standIn });
  assert.deepEqual(planOf(r).slice(1), [
    `  ✓ tool               ${tool} --flag`,
    `  ✓ rosary             ${rsry}`,
    `  ✓ llo                ${leyline}`,
    '  ✗ absent             skipped: binary "absent" not found on PATH (set CLUSTER_DEV_BIN_ABSENT to override, or install it)',
    '  ✗ unmarked           skipped: binary "unmarked" not found on PATH (set CLUSTER_DEV_BIN_UNMARKED to override, or install it)',
  ]);
});

// ── What a process writes ─────────────────────────────────────────────────

/** The most of one line the launcher relays as one (LINE_MAX, dev/cluster-dev.mjs). */
const LINE_MAX = 48 * 1024;

test("a process's output is relayed a line at a time: a line written in two writes is one line, with its bundle's name once and its characters whole, another process's line between them is a line of its own, and the last, with no newline, is given one", async (t) => {
  const { dir } = await checkout(t, clusterToml({ others: ["other"] }));
  const half = join(dir, "half-written");
  const between = join(dir, "written-between");
  // The first write ends inside "é" (0xc3 0xa9), and the other bundle writes
  // a line before the rest is written. printf writes the byte an octal
  // escape names.
  const tool = program(dir, "halves", [
    String.raw`printf 'one line, \303'`,
    `: > "${half}"`,
    ...waitsFor(between),
    String.raw`printf '\251 written in two\n'`,
    "printf 'no newline at the end' >&2",
  ]);
  const other = program(dir, "between", [...waitsFor(half), 'echo "a line of its own"', `: > "${between}"`]);
  const r = launch(dir, { [binVariable("tool")]: tool, [binVariable("other")]: other });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(printedBy(r.stdout, "tool"), ["one line, é written in two"], r.stdout);
  assert.deepEqual(printedBy(r.stdout, "other"), ["a line of its own"], r.stdout);
  // The last line is printed before the run says how its process ended.
  const said = r.stderr.split("\n");
  const last = said.indexOf("[tool]               no newline at the end");
  assert.ok(last !== -1 && last < said.indexOf("[tool]               terminated (exit 0)"), r.stderr);
});

test("a line longer than 48 KiB is relayed as lines of 48 KiB at most, each cut where a character ends", async (t) => {
  const { dir } = await checkout(t, clusterToml());
  // A line of 48 KiB, then a longer one, in which the second byte of "é"
  // (0xc3 0xa9) is the first past 48 KiB.
  const long = program(dir, "long", [`printf '%0${LINE_MAX}d\\n' 0`, `printf '%0${LINE_MAX - 1}d' 0`, String.raw`printf '\303\251 and the rest\n'`]);
  const r = launch(dir, { [binVariable("tool")]: long });
  assert.equal(r.status, 0, r.stderr);
  const zeros = (line) => line.replace(/^0+/, (run) => `<${run.length} zeros>`);
  assert.deepEqual(printedBy(r.stdout, "tool").map(zeros), [`<${LINE_MAX} zeros>`, `<${LINE_MAX - 1} zeros>`, "é and the rest"]);
});

// ── How a run ends ────────────────────────────────────────────────────────

test("a run is over when every process has ended: RUN_DIR is removed, and the exit status is the highest one of them ended with", async (t) => {
  const { dir } = await checkout(t, clusterToml({ others: ["other"] }));
  // The gateway's host has no binary here, so it is not run.
  const r = launch(dir, { [binVariable("tool")]: program(dir, "fails", exits(3)), [binVariable("other")]: program(dir, "succeeds", exits(0, "nothing to say")) });
  assert.equal(r.status, 3, r.stderr);
  const said = r.stderr.split("\n");
  // What a process wrote last is printed before the run says how it ended.
  assert.ok(said.indexOf("[tool]               last words") !== -1, r.stderr);
  assert.ok(said.indexOf("[tool]               last words") < said.indexOf("[tool]               terminated (exit 3)"), r.stderr);
  assert.ok(said.includes("[other]              terminated (exit 0)"), r.stderr);
  // Nothing was stopped: each ended by itself.
  assert.equal(r.stderr.includes("shutting down"), false, r.stderr);
  assert.equal(existsSync(join(dir, "run")), false, "RUN_DIR was left");
  // What the Durable Objects hold outlives a run.
  assert.equal(existsSync(join(dir, "do")), true);
});

test("a cluster-tier bundle's end stops nothing, a stop signal stops the rest, and a process the launcher stopped gives the run no status", { timeout: 60_000 }, async (t) => {
  const { dir } = await checkout(t, clusterToml());
  const run = start(t, dir, { [binVariable("front")]: program(dir, "serves", SERVES), [binVariable("tool")]: program(dir, "fails", exits(3)) });
  await run.seen("[tool]               terminated (exit 3)", "[front]              serving as ");
  assert.equal(existsSync(join(dir, "run")), true);
  // The gateway's host is asked whether it still serves, after the other
  // bundle's end was printed. Its answer comes on the stream that end was
  // printed on, and so does the launcher's word that it is stopping.
  process.kill(servingAs(run.out.stdout, "front"), "SIGUSR1");
  await run.seen("[front]              still serving");
  run.child.kill("SIGTERM");
  const r = await run.over;
  const said = r.stderr.split("\n");
  const [ended, serving, stopping] = ["[tool]               terminated (exit 3)", "[front]              still serving", "cluster-dev: shutting down"].map((line) => said.indexOf(line));
  assert.ok(ended !== -1 && ended < serving && serving < stopping, r.stderr);
  assert.equal(said.filter((line) => line === "cluster-dev: shutting down").length, 1, r.stderr);
  assert.ok(printedBy(r.stdout, "front").includes("stopped by TERM"), r.stdout);
  // The host exited with 7 when it was stopped, which is not the run's status.
  assert.equal(r.status, 3, r.stderr);
  assert.equal(r.signal, null);
  assert.equal(existsSync(join(dir, "run")), false, "RUN_DIR was left");
});

test("the end of a hypervisor-tier bundle's process stops the run, by the tier cluster.toml declares and not by a name", async (t) => {
  const { dir } = await checkout(t, clusterToml());
  // The gateway's host ends once the other bundle serves.
  const serving = join(dir, "tool-serves");
  const r = launch(dir, { [binVariable("front")]: program(dir, "fails", exitsOnce(serving, 4)), [binVariable("tool")]: program(dir, "serves", serves(serving)) });
  assert.equal(r.status, 4, r.stderr);
  const said = r.stderr.split("\n");
  assert.ok(said.includes("[front]              terminated (exit 4)"), r.stderr);
  assert.ok(said.includes('cluster-dev: hypervisor-tier bundle "front" ended — tearing down'), r.stderr);
  assert.ok(printedBy(r.stdout, "tool").includes("stopped by TERM"), r.stdout);
  assert.equal(existsSync(join(dir, "run")), false, "RUN_DIR was left");
});

test("a signal sent to the launcher's process group, as a terminal sends one, reaches the launcher alone, which stops each bundle's group and then ends by the signal", { timeout: 120_000 }, async (t) => {
  for (const signal of STOP_SIGNALS) {
    const { dir } = await checkout(t, clusterToml());
    // What the host starts is in its group: it says so when it is stopped.
    const started = program(dir, "started", [`trap 'echo "started program stopped by TERM"; kill $! 2>/dev/null; exit 0' TERM`, ...SLEEPS, 'echo "started program serving"', 'wait "$sleeper"']);
    const host = program(dir, "host", [`"${started}" &`, ...SERVES]);
    const run = start(t, dir, { [binVariable("front")]: host, [binVariable("tool")]: program(dir, "serves", SERVES) });
    await run.seen("[front]              serving as ", "[front]              started program serving", "[tool]               serving as ");
    process.kill(-run.child.pid, signal);
    const r = await run.over;
    // SIGQUIT would write a core, so the launcher exits with its status (`endWith`).
    const ending = signal === "SIGQUIT" ? { status: 131, signal: null } : { status: null, signal };
    assert.deepEqual({ status: r.status, signal: r.signal }, ending, `${signal}: ${r.stderr}`);
    const stopped = (bundle) => printedBy(r.stdout, bundle).filter((line) => line.includes("stopped by")).sort();
    assert.deepEqual(stopped("front"), ["started program stopped by TERM", "stopped by TERM"], `${signal}: ${r.stdout}`);
    assert.deepEqual(stopped("tool"), ["stopped by TERM"], `${signal}: ${r.stdout}`);
    assert.equal(existsSync(join(dir, "run")), false, `${signal}: RUN_DIR was left`);
  }
});

test("a process that does not stop is killed with its group when the grace period is over, one that has exited leaving its output open is named and left, and the run fails", { timeout: 60_000 }, async (t) => {
  const { dir } = await checkout(t, clusterToml({ others: ["other"] }));
  // Ignores the signal that asks it to stop, and so does what it starts.
  const stubborn = program(dir, "stubborn", ["trap '' TERM", "/bin/sleep 30 &", 'echo "serving as $$ with $!"', "wait $!"]);
  // Exits at once, and what it started holds its output.
  const leaves = program(dir, "leaves", ["/bin/sleep 30 &", 'echo "left $! as $$"', "printf 'and a last line, with no newline'", "exit 0"]);
  const run = start(t, dir, { [binVariable("tool")]: stubborn, [binVariable("other")]: leaves });
  await run.seen("[tool]               serving as ", "[other]              left ");
  const ids = (bundle, pattern) => printedBy(run.out.stdout, bundle).map((line) => pattern.exec(line)).find(Boolean).slice(1).map(Number);
  const [leader, started] = ids("tool", /^serving as (\d+) with (\d+)$/);
  const [left, exited] = ids("other", /^left (\d+) as (\d+)$/);
  t.after(() => { if (stillRuns(left)) process.kill(left, "SIGKILL"); });
  // The launcher learns that a process has exited when it reaps it, and until
  // then the process's group is the launcher's to stop, with what it left in
  // it (`signalGroup`). So the run is stopped once the launcher has reaped
  // it: a reaped process is no longer listed, and a zombie is.
  await eventually(() => stateOf(exited) === "", () => "the launcher did not reap the process that exited");
  const asked = Date.now();
  run.child.kill("SIGTERM");
  const r = await run.over;
  // The grace period was given.
  assert.ok(Date.now() - asked >= 4000, `the run ended ${Date.now() - asked}ms after it was asked to stop`);
  const said = r.stderr.split("\n");
  assert.ok(said.includes("cluster-dev: tool didn't exit in 5s — SIGKILL"), r.stderr);
  assert.ok(said.includes("cluster-dev: other has exited, and its output is still open: something it started is still running, and is left running"), r.stderr);
  // A stop that had to kill a process, or left one running, fails the run.
  assert.deepEqual({ status: r.status, signal: r.signal }, { status: 1, signal: null }, r.stderr);
  assert.equal(existsSync(join(dir, "run")), false, "RUN_DIR was left");
  // A kill is delivered after the call that sends it returns.
  await eventually(() => !stillRuns(leader) && !stillRuns(started), () => "the process that did not stop, or what it started, still runs");
  // What the exited process left is not this launcher's to signal.
  assert.equal(stillRuns(left), true);
  // What it wrote after its last newline is relayed when the run is over.
  assert.ok(printedBy(r.stdout, "other").includes("and a last line, with no newline"), r.stdout);
});

test("a process that cannot be started is said so, counts as 1, and stops the run when its bundle is hypervisor-tier", async (t) => {
  // An event: no such file.
  {
    const { dir } = await checkout(t, clusterToml({ others: ["other"] }));
    const missing = join(dir, "missing");
    const r = launch(dir, { [binVariable("tool")]: missing, [binVariable("other")]: program(dir, "succeeds", exits(0)) });
    assert.equal(r.status, 1, r.stderr);
    const said = r.stderr.split("\n");
    assert.ok(said.includes(`[tool]               could not be started: spawn ${missing} ENOENT`), r.stderr);
    // The run went on without it, and the launcher did not fail.
    assert.ok(said.includes("[other]              terminated (exit 0)"), r.stderr);
    assert.equal(r.stderr.includes("shutting down"), false, r.stderr);
    assert.equal(r.stderr.includes("    at "), false, r.stderr);
    assert.equal(existsSync(join(dir, "run")), false, "RUN_DIR was left");
  }
  // A throw: an argument list the kernel refuses as too long.
  {
    const { dir } = await checkout(t, clusterToml({ toolArgs: ["x".repeat(2 * 1024 * 1024)], others: ["other"] }));
    const r = launch(dir, { [binVariable("tool")]: program(dir, "unreached", exits(0)), [binVariable("other")]: program(dir, "succeeds", exits(0)) });
    assert.equal(r.status, 1, r.stderr);
    const said = r.stderr.split("\n");
    assert.ok(said.includes("[tool]               could not be started: spawn E2BIG"), r.stderr);
    // The bundle after it was started all the same.
    assert.ok(said.includes("[other]              terminated (exit 0)"), r.stderr);
    assert.equal(r.stderr.includes("    at "), false, r.stderr);
    assert.equal(existsSync(join(dir, "run")), false, "RUN_DIR was left");
  }
  // The gateway's host: without the platform there is no run. The other
  // bundle is stopped as it starts, when a shell that starts a program can
  // lose the signal, so it is one that starts nothing. It ends while the run
  // is stopping, and gives it no status.
  {
    const { dir } = await checkout(t, clusterToml());
    const missing = join(dir, "missing");
    const r = launch(dir, { [binVariable("front")]: missing, [binVariable("tool")]: program(dir, "fails", exits(3)) });
    assert.equal(r.status, 1, r.stderr);
    const said = r.stderr.split("\n");
    assert.ok(said.includes(`[front]              could not be started: spawn ${missing} ENOENT`), r.stderr);
    assert.ok(said.includes('cluster-dev: hypervisor-tier bundle "front" ended — tearing down'), r.stderr);
    assert.ok(said.includes("cluster-dev: shutting down"), r.stderr);
    assert.equal(r.stderr.includes("SIGKILL"), false, r.stderr);
    assert.equal(r.stderr.includes("left running"), false, r.stderr);
    assert.equal(existsSync(join(dir, "run")), false, "RUN_DIR was left");
  }
});

test("a process a signal ends counts as 128 plus the signal's number", async (t) => {
  const { dir } = await checkout(t, clusterToml({ others: ["other"] }));
  const r = launch(dir, { [binVariable("tool")]: program(dir, "killed", ["kill -KILL $$"]), [binVariable("other")]: program(dir, "fails", exits(3)) });
  assert.ok(r.stderr.split("\n").includes("[tool]               terminated (signal SIGKILL)"), r.stderr);
  assert.equal(r.status, 128 + 9, r.stderr);
  assert.equal(existsSync(join(dir, "run")), false, "RUN_DIR was left");
});

test("an error of the launcher's own stops what it started, and the run fails", { timeout: 60_000 }, async (t) => {
  const { dir } = await checkout(t, clusterToml());
  // Says a line ten times a second, for thirty seconds at most.
  const ticks = program(dir, "ticks", [`trap 'echo "stopped by TERM" >&2; exit 0' TERM`, "i=0", "while [ $i -lt 300 ]; do echo tick; /bin/sleep 0.1; i=$((i+1)); done"]);
  const run = start(t, dir, { [binVariable("tool")]: ticks });
  await run.seen("[tool]               tick");
  // The launcher's output is closed under it, so its next write fails.
  run.child.stdout.destroy();
  const r = await run.over;
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^cluster-dev: Error: write EPIPE$/m);
  assert.ok(r.stderr.split("\n").includes("cluster-dev: shutting down"), r.stderr);
  assert.ok(r.stderr.split("\n").includes("[tool]               stopped by TERM"), r.stderr);
  assert.equal(existsSync(join(dir, "run")), false, "RUN_DIR was left");
});
