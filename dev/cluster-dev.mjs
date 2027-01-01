#!/usr/bin/env node
/**
 * cluster-dev — mac-native launcher for the cluster `cluster.toml` declares. Runs the same
 * bundle topology as `task cluster:up` but without containers. Per
 * cloister-be0607c.
 *
 * Pipeline:
 *
 *   cluster.toml   (read as every command reads it)
 *           │
 *           │  this script
 *           ▼
 *   N child processes (workerd via wrangler-dev / mache / rsry / etc.)
 *   UDS sockets in /tmp/cloister-dev/run/
 *   DO storage in  $HOME/.cache/cloister-dev/do/
 *
 * Design choices:
 *
 * - **No containers** — each bundle is a process of this host: a Worker's is
 *   the wrangler installed for its directory, and any other bundle's is its
 *   native binary, found on PATH. $CLUSTER_DEV_BIN_<bundle> names another
 *   program for either. The whole point of mac-dev mode is skipping the OCI
 *   build loop for iteration.
 * - **UDS in /tmp** — macOS doesn't have writable /run; we use a fresh
 *   /tmp/cloister-dev/run/ each invocation. The dir is removed when the
 *   run ends, so stale sockets don't accumulate.
 * - **DO storage in $HOME/.cache** — persists across invocations (so
 *   beads / attestations / lease counters survive a Ctrl-C). Wipe
 *   manually if you want a clean slate.
 * - **The gateway's host (cloister-router) and notme's Worker are launched
 *   via `wrangler dev`**, the gateway's on this checkout's wrangler.toml and
 *   notme's on the config its worker directory holds. Each runs the wrangler
 *   installed for its directory, by its bin with the Node that runs this, as
 *   `cloister run` starts one (cli/lib/dev/wrangler-bin.mjs): the version its
 *   checkout pins, whatever wrangler the shell has on PATH. Each listens on
 *   this host's loopback, whatever that config says
 *   (cli/lib/dev/wrangler-listen.mjs). The mache, rosary and llo bundles are
 *   spawned as their native binaries with the cluster.toml-declared args.
 * - **The gateway serves what cluster.toml declares now.** The Worker its
 *   wrangler bundles holds gateway/gateway.json, which `cloister cluster
 *   generate` writes, so a run where that file is not what cluster.toml
 *   renders says so and starts nothing (`declarationDrift`, ADR-0090 §4).
 * - **A missing program is surfaced, not fatal** — if `mache` isn't on
 *   PATH, or no wrangler is installed for a Worker's directory, that bundle
 *   is skipped, and the plan says what to install. The router still boots;
 *   you just lose the mache_* tools. This matches the user expectation that
 *   "I haven't built rosary yet" shouldn't block cloister dev.
 * - **Each process's output is relayed a line at a time**, on the stream
 *   it was written to, headed by its bundle's name. A line goes once its
 *   newline arrives, with the bytes the process wrote, so a line of one
 *   process never holds another's, and a character split between two reads
 *   arrives whole. What follows a process's last newline goes when its
 *   output ends, or when the run is over, with a newline. A line is held to
 *   LINE_MAX bytes, as journald holds a service's line (`LineMax=`): past
 *   that, what is held goes as a line of its own, cut where a character ends.
 *
 * What a process is given:
 *
 * - **Its bundle's env rows.** A literal is its value, and a row bound to a
 *   connection is its target's address on this host.
 * - **No secret.** A row that reads one is held to the rule of the compose
 *   env, the env a run on this host runs (`secretVariables`, ADR-0074 §4):
 *   only the gateway's host reads a secret, and this run stops at any other
 *   such row, as `cloister cluster generate` does. The gateway's host runs
 *   through `wrangler dev` here, which gives its Worker no variable of its
 *   process and takes a secret from the checkout's `.env.local`, under the
 *   row's name: the one file it is named (cli/lib/dev/wrangler-env-files.mjs).
 *   So the plan names each such row, and this launcher reads no secret's value.
 *   A checkout with no `.env.local` runs too, as one with a binary missing
 *   does, and the plan says it has none.
 *   Compose and `task serve:local` read one from the variable its secret
 *   names.
 * - **This shell's environment beneath those.** Each process is a program of
 *   this host, so its base environment is the host's, as a container's is its
 *   image's. A declared row is set over it. Only workerd
 *   started on the rendered config is given nothing of the shell's
 *   (`task serve:local`, ADR-0013).
 *
 * Usage:
 *
 *   node dev/cluster-dev.mjs        # default
 *   task cluster:dev                    # via Taskfile
 *
 * Env overrides:
 *
 *   CLUSTER_DEV_BIN_<NAME>=/path        # the program to run for bundle NAME, in place
 *                                       # of the one found for it
 *                                       # (NAME is upper-cased, hyphens → underscores)
 *   CLUSTER_DEV_INSPECTOR_PORT_<NAME>=N # override wrangler dev inspector port
 *   CLUSTER_DEV_INSPECTOR_PORT_BASE=N   # first auto-assigned inspector port (default 9229)
 *   CLUSTER_DEV_INTERLACE_ROOT_PUBKEY=B64
 *                                       # pass --var INTERLACE_ROOT_PUBKEY:B64
 *                                       # to the router's wrangler dev process
 *   CLUSTER_DEV_INTERLACE_MASTER_PUBKEY=B64
 *                                       # pass --var <name>:B64, the name
 *                                       # [gateway.actor].pubkeyBinding gives
 *                                       # the actor's public key (either is
 *                                       # refused when cluster.toml gives the
 *                                       # router that value)
 *   CLUSTER_DEV_RUN_DIR=/path           # default /tmp/cloister-dev/run
 *   CLUSTER_DEV_DO_DIR=/path            # default $HOME/.cache/cloister-dev/do
 *   CLUSTER_DEV_DRY_RUN=1               # print the plan, don't spawn anything
 *
 * How a run ends:
 *
 * - **Each bundle's process leads a process group of its own.** A signal
 *   from the terminal goes to the terminal's foreground group, so it reaches
 *   this launcher alone, and the launcher stops each group: the process it
 *   started for the bundle, and what that process started. `cloister cluster
 *   up` starts its runs the same way.
 * - **What stops the run:** a signal that stops `cloister cluster up` (SIGINT,
 *   which is Ctrl-C, SIGTERM, SIGHUP, SIGQUIT); the end of a hypervisor-tier
 *   bundle's process, by the tier cluster.toml declares, since the platform
 *   is gone; and an error of this launcher's own. Stopping sends SIGTERM to
 *   every group, and SIGKILL five seconds later to one whose process has not
 *   ended.
 * - **A cluster-tier bundle's end stops nothing.** The run goes on without
 *   it, as it does without a bundle whose binary is missing.
 * - **The run is over when every process has ended and its output is
 *   closed**, or when the five seconds are. RUN_DIR is removed, and the run
 *   ends as `cloister cluster up` does: with the highest status a process
 *   that ended by itself gave it (its own status, 128 plus the signal's
 *   number when a signal ended it, and 1 when it could not be started); with
 *   at least 1 when a process had to be killed, one left what it started
 *   running, or the launcher had an error of its own; else by the signal
 *   that stopped it (`endWith`, cli/lib/child-processes.mjs), and with 0
 *   when none did. A process this launcher stopped gives it no status.
 * - **A launcher that is killed outright (SIGKILL) stops nothing.** What it
 *   started runs on: no native binary here watches for its parent.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { devNull, homedir } from "node:os";
import { join, resolve } from "node:path";

import { readCluster } from "../cli/lib/cluster/cluster-directory.mjs";
import { secretVariables } from "../cli/lib/cluster/compose-placement.mjs";
import { MAX_UNIX_SOCKET_PATH, channelSocketPath, envSource, hostAddresses, hostTarget, isSocketPort, rowValue, startOf, urlOf } from "../cli/lib/cluster/connections.mjs";
import { declarationDrift } from "../cli/lib/cluster/generate.mjs";
import { placedEnvRows, runsGateway } from "../cli/lib/cluster/hosts.mjs";
import { WORKSPACE_PATH } from "../cli/lib/cluster/workspace.mjs";
import { endWith, isRunning as childIsRunning, listenForStop, signalGroup as signalChildGroup } from "../cli/lib/child-processes.mjs";
import { wranglerBin } from "../cli/lib/dev/wrangler-bin.mjs";
import { WRANGLER_CONFIG_NAMES, checkoutWranglerConfig, wranglerConfigIn } from "../cli/lib/dev/wrangler-config.mjs";
import { ENV_FILE_SETTINGS, envFileArgs, localEnvFile } from "../cli/lib/dev/wrangler-env-files.mjs";
import { explorerSetting } from "../cli/lib/dev/wrangler-explorer.mjs";
import { listenArgs } from "../cli/lib/dev/wrangler-listen.mjs";
import { commandOnPath } from "../cli/lib/executable.mjs";
import { signalStatus } from "../cli/lib/stop-signals.mjs";

const REPO  = process.cwd();
const ENV   = process.env;
const DRY   = ENV.CLUSTER_DEV_DRY_RUN === "1";

const RUN_DIR = ENV.CLUSTER_DEV_RUN_DIR ?? "/tmp/cloister-dev/run";
const DO_DIR  = ENV.CLUSTER_DEV_DO_DIR  ?? join(homedir(), ".cache/cloister-dev/do");
const INSPECTOR_PORT_BASE = parsePositiveInt(ENV.CLUSTER_DEV_INSPECTOR_PORT_BASE, 9229);
// Inspector ports the operator pinned via CLUSTER_DEV_INSPECTOR_PORT_<NAME>.
// Auto-assignment skips these so an override can't collide with an
// auto-assigned port regardless of bundle iteration order (cloister-31c844).
const RESERVED_INSPECTOR_PORTS = new Set(
  Object.entries(ENV)
    .filter(([k]) => k.startsWith("CLUSTER_DEV_INSPECTOR_PORT_") && k !== "CLUSTER_DEV_INSPECTOR_PORT_BASE")
    .map(([, v]) => parsePositiveInt(v, INSPECTOR_PORT_BASE)),
);

// ── Load the cluster, as the parser reads cluster.toml ────────────────────

const stale = await declarationDrift(REPO);
if (stale !== null) {
  console.error(`cluster-dev: ${stale}`);
  process.exit(1);
}
const cluster = await readCluster(REPO);

/**
 * Where a bundle run on this host finds the addresses its args and env rows
 * name (ADR-0078 §5): each port of its own on this host's loopback
 * (`hostAddresses`), and each connection at its target in the compose env, the
 * env `task cluster:up` starts (`hostTarget`, ADR-0075 §9). A port served on a
 * unix socket is the socket its bundle serves here (`socketHere`), and one on
 * a number is where this launcher starts the bundle that listens on it. A
 * Service cloister does not place is refused: only a pod of its cluster
 * resolves its name (ADR-0069 §1, amendment of 2026-12-08).
 *
 * @returns {import("../cli/lib/cluster/connections.mjs").Addresses}
 */
function addressesHere(bundle) {
  return {
    ...hostAddresses(bundle),
    dialled: (name, what) => {
      const { connection, bundle: target, port, address, problem } = hostTarget(cluster, bundle.name, name);
      if (problem) throw new Error(`bundle "${bundle.name}" ${what} names connection "${name}", ${problem}`);
      if (isSocketPort(port)) return { bound: socketHere(target, port.name) };
      return { ...address, bound: urlOf(connection.appProtocol, `${address.host}:${address.number}`) };
    },
  };
}

// ── Resolve per-bundle launch plans ───────────────────────────────────────
//
// Each external bundle is one of:
//   - the gateway's host (cloister-router): workerd via `wrangler dev`, on
//                       this checkout's wrangler.toml (HTTP on its port, DO
//                       storage in DO_DIR)
//   - notme-identity:  workerd via wrangler too, on the config its worker
//                       directory holds
//   - mache:           native `mache` binary, args from cluster.toml
//   - rosary:          native `rsry` binary (binary name differs from
//                       bundle name; the convention is bundle-name →
//                       known-binary mapping below)
//   - llo:             native `leyline` binary, ley-line-open's daemon
//
// The bundle-name → binary mapping is intentionally explicit (not
// "look up bundle name on PATH") because some bundles' names don't
// match their binary (rosary → rsry). When in doubt, set
// CLUSTER_DEV_BIN_<BUNDLE>.

/**
 * bundle-name → the native binary found on PATH for it. Overridable via env.
 * A bundle `wrangler dev` runs has no entry: the gateway's host, which is the
 * one that runs this checkout's Worker (`runsGateway`), whatever it is named,
 * and notme's Worker. Each is run by the wrangler installed for its directory.
 */
const BUNDLE_TO_BIN = {
  "mache":           "mache",
  "rosary":          "rsry",            // binary name differs from bundle name
  "llo":             "leyline",         // the bundle is named for its input
};

/** A planned subprocess to spawn. */
class Launch {
  constructor({ name, tier, bin, args, env, secrets, note, cwd, ignoredReason }) {
    this.name = name;
    // The bundle's declared tier: the end of a hypervisor-tier bundle's
    // process stops the run.
    this.tier = tier;
    this.bin  = bin;
    this.args = args ?? [];
    this.env  = env ?? {};
    // The rows that read a secret, each with the variable compose reads it
    // from. This launcher gives none: `wrangler dev` reads them itself.
    this.secrets = secrets ?? [];
    // What else the plan says of it, or null.
    this.note = note ?? null;
    this.cwd  = cwd ?? REPO;
    this.ignoredReason = ignoredReason ?? null;
  }
}

// A row that reads a secret is held to the rule of the compose env, the env
// a run on this host runs (ADR-0074 §4): only the gateway's host reads one,
// from a variable that can be named. `cloister cluster generate` refuses any
// other such row, and so does this run: a bundle started without a value it
// declares is not the one declared.
let secretRows;
try {
  secretRows = [...secretVariables(cluster.bundles).values()];
} catch (error) {
  console.error(`cluster-dev: ${error.message}`);
  process.exit(1);
}

const launches = [];
let nextInspectorOffset = 0;
for (const b of cluster.bundles) {
  // A process per external bundle. A Worker inside another bundle's workerd
  // runs in that bundle's process, so it has no launch of its own (ADR-0089 §3).
  if (!("external" in b.kind)) continue;
  const ext = b.kind.external;
  // The bundle that runs the gateway's Worker is run by `wrangler dev`, on
  // this checkout's wrangler.toml.
  const gateway = runsGateway(b);
  /** Leave the bundle out of the run, for the reason the plan gives. */
  const skip = (ignoredReason) => launches.push(new Launch({ name: b.name, tier: b.tier, ignoredReason }));

  // The Worker `wrangler dev` runs for the bundle: its directory, and the
  // config wrangler is named there, since named none it reads one from a
  // directory above (cli/lib/dev/wrangler-config.mjs). The gateway's is this
  // checkout's. notme's is at ../notme/worker/, in a sibling checkout, or
  // where CLUSTER_DEV_DIR_NOTME_IDENTITY says, for a different layout.
  let worker = null;
  if (gateway) {
    worker = { dir: REPO, config: checkoutWranglerConfig(REPO) };
  } else if (b.name === "notme-identity") {
    const dir = ENV.CLUSTER_DEV_DIR_NOTME_IDENTITY ?? resolve(REPO, "../notme/worker");
    let config;
    try {
      config = wranglerConfigIn(dir);
    } catch (error) {
      skip(`the wrangler config in ${dir} could not be read (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    if (config === null) {
      skip(
        `${dir} holds no wrangler config (${WRANGLER_CONFIG_NAMES.join(", ")}) — ` +
        "set CLUSTER_DEV_DIR_NOTME_IDENTITY to the directory wrangler serves notme's Worker from",
      );
      continue;
    }
    worker = { dir, config };
  }

  // The program the bundle's process runs, and what it is given before the
  // bundle's own arguments: the one the operator names, else a Worker's
  // wrangler, by its bin with this Node, else the bundle's binary on PATH.
  const overrideKey = `CLUSTER_DEV_BIN_${b.name.toUpperCase().replace(/-/g, "_")}`;
  let bin = ENV[overrideKey];
  let binArgs = [];
  let wranglerVersion; // of the wrangler found for a Worker
  if (!bin && worker !== null) {
    let installed;
    try {
      installed = wranglerBin(worker.dir);
    } catch (error) {
      skip(`the wrangler in ${worker.dir} could not be read (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    if (installed === null) {
      skip(`no wrangler is installed in ${worker.dir} (install its dependencies there, or set ${overrideKey} to override)`);
      continue;
    }
    bin = process.execPath;
    binArgs = [installed.bin];
    wranglerVersion = installed.version;
  } else if (!bin) {
    const binary = BUNDLE_TO_BIN[b.name] ?? b.name;
    bin = commandOnPath(binary, ENV);
    if (!bin) {
      skip(`binary "${binary}" not found on PATH (set ${overrideKey} to override, or install it)`);
      continue;
    }
  }

  // Translate bundle-declared args by substituting each socket the bundle
  // serves with where it is here (`socketHere`, which its callers' env rows
  // hold too: `addressesHere`), and the workspace's path (/work, ADR-0078) with
  // the workspace on this host: a native process is given the directory
  // itself, as compose mounts it. CLOISTER_WORKSPACE chooses it, as it does
  // for compose. An address token is on this host's loopback, where the
  // processes dial one another (`addressesHere`, ADR-0078 §5).
  const sockets = new Map((b.ports ?? []).filter(isSocketPort).map((p) => [p.socket, p.name]));
  const workspaceDir = resolve(ENV.CLOISTER_WORKSPACE ?? REPO);
  const declaresWorkspace = typeof ext.workspace === "string" && ext.workspace !== "";
  let started;
  try {
    started = startOf(ext, addressesHere(b)).args;
  } catch (error) {
    console.error(`cluster-dev: ${error.message}`);
    process.exit(1);
  }
  const declaredArgs = started.map((a) => {
    if (sockets.has(a)) return socketHere(b.name, sockets.get(a));
    if (!declaresWorkspace) return a;
    if (a === WORKSPACE_PATH) return workspaceDir;
    if (a.startsWith(`${WORKSPACE_PATH}/`)) return `${workspaceDir}${a.slice(WORKSPACE_PATH.length)}`;
    return a;
  });

  // Build env: an env row bound to a connection holds its target's address
  // here (a relocated socket, or loopback), and a literal row its value. A
  // bundle that names a Worker gets only the gateway's configuration values,
  // which its workerd config takes from its environment (ADR-0090 §5): each
  // of its other rows is a service binding in that config (ADR-0075 §14).
  // `wrangler dev` gives a Worker no variable of its own process, so the
  // router's are also passed to it as vars, below. A row that reads a secret
  // is none of this launcher's to give (`secretRows`, above): only the
  // gateway's host has one, and `wrangler dev` reads it from `.env.local`.
  const env = {};
  for (const e of placedEnvRows(b)) {
    if (envSource(e) === "secret") continue;
    try {
      env[e.name] = rowValue(e, addressesHere(b));
    } catch (error) {
      console.error(`cluster-dev: ${error.message}`);
      process.exit(1);
    }
  }

  // The gateway's host: wrangler dev needs to know about
  // local DO storage. wrangler.toml handles that in this repo via
  // `[[durable_objects.bindings]]` + the `local_persistence` flag.
  // We just set CLOISTER_DO_STORAGE_DIR so the worker code can read it
  // if it needs to (and so the operator can see what we picked).
  if (gateway) {
    env.CLOISTER_DO_STORAGE_DIR = DO_DIR;
    // wrangler binds the files it is named, and none of its own variables.
    Object.assign(env, ENV_FILE_SETTINGS);
  }
  // Each Worker's port answers as the Worker alone, unless this shell says
  // otherwise (cli/lib/dev/wrangler-explorer.mjs).
  if (worker !== null) Object.assign(env, explorerSetting(ENV));

  // `wrangler dev` listens at the one TCP port the bundle declares, on this
  // host's loopback as every bundle here does (ADR-0078 §5), whatever its
  // config says.
  // The gateway's binds the checkout's .env.local, and the values its host
  // declares over it.
  let note = null;
  let bound = [];
  if (gateway) {
    let localEnv;
    try {
      localEnv = localEnvFile(REPO);
    } catch (error) {
      console.error(`cluster-dev: ${error.message}`);
      process.exit(1);
    }
    if (localEnv === devNull) {
      note = ".env.local: this checkout has none, so wrangler dev binds no value from it. `cloister dev bootstrap` writes one";
    }
    bound = [...envFileArgs([localEnv]), ...gatewayVarArgs(b), ...interlaceWranglerVarArgs(b)];
  }
  const numbers = (b.ports ?? []).filter((p) => !isSocketPort(p)).map((p) => p.port);
  if (worker !== null && numbers.length !== 1) {
    console.error(`cluster-dev: bundle "${b.name}" declares ${numbers.length === 0 ? "no TCP port" : `TCP ports ${numbers.join(", ")}`}, and wrangler dev serves a Worker at one`);
    process.exit(1);
  }
  const args = worker === null ? declaredArgs : [
    "dev",
    "--config",
    worker.config,
    "--local",
    ...listenArgs(wranglerVersion),
    "--port",
    String(numbers[0]),
    "--inspector-port",
    String(inspectorPortFor(b.name)),
    ...bound,
  ];

  launches.push(new Launch({
    name: b.name,
    tier: b.tier,
    bin,
    args: [...binArgs, ...args],
    env,
    secrets: secretRows.filter((s) => s.bundle === b.name),
    note,
    cwd: worker?.dir ?? REPO,
  }));
}

// ── Print the plan ────────────────────────────────────────────────────────

console.log(`cluster-dev: ${cluster.metadata.name} v${cluster.metadata.version}`);
console.log(`  RUN_DIR = ${RUN_DIR}`);
console.log(`  DO_DIR  = ${DO_DIR}`);
console.log("");
for (const l of launches) {
  if (l.ignoredReason) {
    console.log(`  ✗ ${l.name.padEnd(18)} skipped: ${l.ignoredReason}`);
  } else {
    const envStr = Object.entries(l.env).map(([k, v]) => `${k}=${v}`).join(" ");
    console.log(`  ✓ ${l.name.padEnd(18)} ${l.bin} ${l.args.join(" ")}`);
    if (envStr) console.log(`    env: ${envStr}`);
    // Named, never read. Only the gateway's host has one (`secretRows`), and
    // it runs through wrangler dev.
    for (const s of l.secrets) {
      console.log(`    secret: ${s.row} is not given here. wrangler dev reads it from .env.local; compose and \`task serve:local\` read it from the variable ${s.variable}`);
    }
    if (l.note !== null) console.log(`    ${l.note}`);
    if (l.cwd !== REPO) console.log(`    cwd: ${l.cwd}`);
  }
}
console.log("");

const runnable = launches.filter(l => !l.ignoredReason);
if (runnable.length === 0) {
  console.error("cluster-dev: nothing to run — install missing binaries above");
  process.exit(2);
}

if (DRY) {
  console.log("cluster-dev: CLUSTER_DEV_DRY_RUN=1, exiting before spawn");
  process.exit(0);
}

// ── Start the processes, and end the run ──────────────────────────────────
//
// What this section does is "How a run ends", in the header.

/** How long a process is given to stop once asked, before it is killed. */
const STOP_GRACE_MS = 5000;

/**
 * The most of one line held before it is relayed: 48 KiB, the length
 * journald holds a line of a service's output to by default (`LineMax=`).
 */
const LINE_MAX = 48 * 1024;
const NEWLINE = Buffer.from("\n");

/**
 * One per bundle that is run: `{ launch, prefix, child, ended, flush }`.
 * `child` is null when `spawn` threw. `flush` relays what each of its
 * process's streams holds after its last newline (`relayLines`).
 */
const runs = [];
/** The run's exit status: the highest a process that ended by itself gave it. */
let status = 0;
/** The signal that stopped the run, or null for a run that ended otherwise. */
let stoppedBy = null;
/** Whether the stop had to kill a process, or left one whose output is still open. */
let unclean = false;
let stopping = false;
let killTimer = null;
let finished = false;
let failed = false;

/**
 * Whether a run's process is still this launcher's child: started, and not
 * yet reaped.
 */
const isRunning = (run) => childIsRunning(run.child);

/**
 * Send `signal` to a run's process group: the process started for the bundle,
 * and what it started. Only while that process is this launcher's child: its
 * id is the group's, and once it has been reaped the id names nothing this
 * launcher started, and may come to name another program's group.
 */
function signalGroup(run, signal) {
  if (!isRunning(run)) return;
  const problem = signalChildGroup(run.child, signal);
  if (problem !== null) console.error(`cluster-dev: ${signal} to ${run.launch.name} (process group ${run.child.pid}) failed: ${problem}`);
}

/**
 * Stop the run: ask every process group to stop, and kill the ones whose
 * process has not ended when the grace period is over.
 */
function stop() {
  if (stopping) return;
  stopping = true;
  console.error("\ncluster-dev: shutting down");
  for (const run of runs) signalGroup(run, "SIGTERM");
  killTimer = setTimeout(() => {
    const left = runs.filter((r) => !r.ended);
    if (left.length > 0) unclean = true;
    for (const run of left) {
      if (isRunning(run)) {
        console.error(`cluster-dev: ${run.launch.name} didn't exit in ${STOP_GRACE_MS / 1000}s — SIGKILL`);
        signalGroup(run, "SIGKILL");
      } else {
        // Exited, and something that holds its output has not: its group is
        // not signalled, since its process is no longer this launcher's child.
        console.error(`cluster-dev: ${run.launch.name} has exited, and its output is still open: something it started is still running, and is left running`);
      }
    }
    finish();
  }, STOP_GRACE_MS);
}

/**
 * The run is over: remove RUN_DIR, and end once what was printed is written,
 * by the signal that stopped the run or with its status (the header says
 * which). DO_DIR is kept: what the Durable Objects hold outlives a run.
 */
function finish() {
  if (finished) return;
  finished = true;
  clearTimeout(killTimer);
  // A process whose output is still open has not had its last line relayed.
  for (const flush of runs.flatMap((run) => run.flush)) flush();
  try {
    rmSync(RUN_DIR, { recursive: true, force: true });
  } catch (error) {
    console.error(`cluster-dev: could not remove ${RUN_DIR}: ${error.message}`);
  }
  const ending = unclean ? Math.max(status, 1) : status === 0 && stoppedBy !== null ? signalStatus(stoppedBy) : status;
  endWith(ending, { signal: stoppedBy, now: true });
}

function finishIfOver() {
  if (runs.every((run) => run.ended)) finish();
}

/**
 * A bundle's process has ended. `how` is what `close` reports, its exit
 * status or the signal that ended it, or the `error` of a process that could
 * not be started.
 */
function ended(run, how) {
  // A process that could not be started reports twice: `error`, then `close`.
  if (run.ended) return;
  run.ended = true;
  // One that ends while the run is stopping was stopped by this launcher, and
  // gives the run no status.
  if (!stopping) {
    const said = how.error ? `could not be started: ${how.error.message}` : `terminated (${how.signal ? `signal ${how.signal}` : `exit ${how.code}`})`;
    console.error(`${run.prefix} ${said}`);
    status = Math.max(status, how.error ? 1 : how.signal ? signalStatus(how.signal) : how.code);
    if (run.launch.tier === "hypervisor") {
      console.error(`cluster-dev: hypervisor-tier bundle "${run.launch.name}" ended — tearing down`);
      stop();
    }
  }
  finishIfOver();
}

// Installed before anything is started, so nothing started outlives a stop. A
// write that fails is an error of the launcher's own (below), not a stop. A
// signal is what stopped the run only when nothing had stopped it before.
listenForStop({
  streams: [],
  onStop: (request) => {
    if (!stopping) stoppedBy = request.signal;
    stop();
  },
});
// An error of this launcher's own stops the run as a signal does, and the
// run fails: a write to an output that has been closed is one.
process.on("uncaughtException", (error) => {
  status = Math.max(status, 1);
  // The first is printed: a later one is most often the same again, or a
  // write to an output that the first says is closed.
  if (!failed) console.error(`cluster-dev: ${error?.stack ?? error}`);
  failed = true;
  stop();
  finishIfOver();
});

// Fresh UDS dir each run. It is removed when the run ends (`finish`).
if (existsSync(RUN_DIR)) rmSync(RUN_DIR, { recursive: true, force: true });
mkdirSync(RUN_DIR, { recursive: true });
mkdirSync(DO_DIR,  { recursive: true });

for (const l of runnable) {
  const run = { launch: l, prefix: `[${l.name}]`.padEnd(20), child: null, ended: false, flush: [] };
  runs.push(run);
  try {
    run.child = spawn(l.bin, l.args, {
      cwd: l.cwd,
      env: { ...ENV, ...l.env },
      stdio: ["ignore", "pipe", "pipe"],
      // A process group of its own, which this launcher stops (`signalGroup`).
      detached: true,
    });
  } catch (error) {
    // `spawn` throws what it does not report as an `error` event: an argument
    // list the kernel refuses as too long is one. Either way the process
    // could not be started, which is said once the rest have been.
    setImmediate(ended, run, { error });
    continue;
  }

  run.flush = [
    relayLines(run.child.stdout, run.prefix, process.stdout),
    relayLines(run.child.stderr, run.prefix, process.stderr),
  ];
  // `close`, not `exit`: it follows the end of the process's output, so what
  // it wrote last is printed before the run says how it ended.
  run.child.on("close", (code, signal) => ended(run, { code, signal }));
  run.child.on("error", (error) => ended(run, { error }));
}

console.log(`cluster-dev: ${runnable.length} bundle(s) running. Ctrl-C to stop.`);

/**
 * The gateway's configuration values its host gives as literals, as
 * `wrangler dev` takes a var. A secret row has no value here: wrangler dev
 * reads a secret from `.env.local`, which the operator writes.
 */
function gatewayVarArgs(b) {
  return placedEnvRows(b).flatMap((row) => (typeof row.value === "string" && row.value !== "" ? ["--var", `${row.name}:${rowValue(row, hostAddresses(b))}`] : []));
}

function interlaceWranglerVarArgs(b) {
  // The actor's public key is read through the binding the declaration names
  // ([gateway.actor].pubkeyBinding, ADR-0090 §8), so its value goes under
  // that name.
  const actorKey = cluster.gateway?.actor?.pubkeyBinding ?? "";
  if (actorKey === "" && ENV.CLUSTER_DEV_INTERLACE_MASTER_PUBKEY !== undefined) {
    console.error("cluster-dev: CLUSTER_DEV_INTERLACE_MASTER_PUBKEY is set, and cluster.toml names no binding for the actor's public key ([gateway.actor].pubkeyBinding): unset it (ADR-0090 §8)");
    process.exit(1);
  }
  const pairs = [
    ["INTERLACE_ROOT_PUBKEY", "CLUSTER_DEV_INTERLACE_ROOT_PUBKEY"],
    ...(actorKey === "" ? [] : [[actorKey, "CLUSTER_DEV_INTERLACE_MASTER_PUBKEY"]]),
  ];
  // One name with two sources is refused, so a dev override never replaces
  // a value cluster.toml declares without saying so.
  const declared = new Set(placedEnvRows(b).map((row) => row.name));
  for (const [name, variable] of pairs) {
    if (ENV[variable] !== undefined && declared.has(name)) {
      console.error(`cluster-dev: ${variable} is set, and cluster.toml gives ${name} to ${b.name}: unset one (ADR-0090 §5)`);
      process.exit(1);
    }
  }
  return pairs.flatMap(([name, variable]) =>
    ENV[variable] === undefined ? [] : ["--var", `${name}:${ENV[variable]}`],
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────

/**
 * Where bundle `bundle` serves the unix socket its port `name` declares, in
 * this run. The path cluster.toml declares (`/run/cloister-uds/app/app.sock`)
 * is one of the bundle's own container, where two bundles may each have a file
 * of one name. Here they share a file system, so the socket is in RUN_DIR under
 * the name `cloister cluster up` gives a port's.
 */
function socketHere(bundle, name) {
  const path = channelSocketPath(RUN_DIR, bundle, name);
  const bytes = Buffer.byteLength(path);
  if (bytes > MAX_UNIX_SOCKET_PATH) {
    console.error(`cluster-dev: ${path} is ${bytes} bytes, over the ${MAX_UNIX_SOCKET_PATH} that macOS takes for a unix socket's path: set CLUSTER_DEV_RUN_DIR to a shorter directory`);
    process.exit(1);
  }
  return path;
}

function inspectorPortFor(bundleName) {
  const overrideKey = `CLUSTER_DEV_INSPECTOR_PORT_${bundleName.toUpperCase().replace(/-/g, "_")}`;
  if (ENV[overrideKey]) return parsePositiveInt(ENV[overrideKey], INSPECTOR_PORT_BASE);
  let port = INSPECTOR_PORT_BASE + nextInspectorOffset++;
  while (RESERVED_INSPECTOR_PORTS.has(port)) port = INSPECTOR_PORT_BASE + nextInspectorOffset++;
  return port;
}

function parsePositiveInt(value, fallback) {
  if (value == null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0 || n > 65535) {
    console.error(`cluster-dev: invalid port value "${value}"`);
    process.exit(1);
  }
  return n;
}

/**
 * Relay what `stream` carries to `out` a line at a time, each headed by
 * `prefix`, as the header says. It reads bytes, not text: no byte of a
 * multi-byte UTF-8 character is a newline (0x0a), so a line ends where a
 * character does.
 * Returns the function that relays what is held after the last newline.
 */
function relayLines(stream, prefix, out) {
  const head = Buffer.from(`${prefix} `);
  let line = Buffer.alloc(0);
  const write = (parts) => {
    if (parts.length > 0) out.write(Buffer.concat(parts));
  };
  stream.on("data", (chunk) => {
    const parts = [];
    for (let from = 0; ;) {
      const newline = chunk.indexOf(NEWLINE, from);
      line = Buffer.concat([line, chunk.subarray(from, newline === -1 ? chunk.length : newline)]);
      while (line.length > LINE_MAX) {
        const cut = characterStart(line, LINE_MAX);
        parts.push(head, line.subarray(0, cut), NEWLINE);
        line = line.subarray(cut);
      }
      if (newline === -1) break;
      parts.push(head, line, NEWLINE);
      line = Buffer.alloc(0);
      from = newline + 1;
    }
    write(parts);
  });
  const flush = () => {
    const parts = line.length === 0 ? [] : [head, line, NEWLINE];
    line = Buffer.alloc(0);
    write(parts);
  };
  // `end` comes before the stream's `close`, so before the process's, which
  // says how the process ended.
  stream.on("end", flush);
  return flush;
}

/**
 * The last offset at or before `at` where `bytes` can be cut without
 * cutting a UTF-8 character: a character is four bytes at most, and its
 * first is never a continuation byte (0b10xxxxxx). Where there is none, the
 * bytes are not UTF-8, and are cut at `at`. `bytes` is longer than `at`.
 */
function characterStart(bytes, at) {
  for (let cut = at; cut > at - 4; cut--) if ((bytes[cut] & 0xc0) !== 0x80) return cut;
  return at;
}
