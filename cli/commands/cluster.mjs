// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister cluster up|down` — bring a declared cluster up, and take it down.
// `cloister cluster k8s` — lower kubernetes placements (ADR-0070 §4).
//
// ── Why this is a CLI verb and not (only) a Taskfile task ──────────────────
//
// `task cluster:up` originally worked only in THIS repo. Early scaffolded
// clusters (`cloister init --recipe … --out <dir>`) shipped `cluster.toml`,
// `cloister.capnp` and `cluster.compose.yaml` but no Taskfile, even though their
// README told an operator to run a task there:
//
//     $ cd <scaffolded>; task dev
//     task: No Taskfile found at ""
//
// The command lives here so a cluster the operator owns is runnable from the
// CLI. Cloister's Taskfile and the scaffold's Taskfile both delegate here, so
// there is one implementation of "bring a cluster up" rather than one per
// directory.
//
// ── Why it takes --dir ─────────────────────────────────────────────────────
//
// The near-term shape is one cloister running MANY tools. The shape after that
// is many cloisters — and a verb that only ever operates on the current working
// directory quietly forecloses the second. `--dir` costs nothing now and means
// the multi-cluster case is a loop rather than a rewrite.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve, isAbsolute, join, relative, sep } from "node:path";
import { commandOnPath } from "../lib/executable.mjs";
import { EXIT_FINDINGS, FailOnError, failingCounts, parseFailOn } from "../lib/fail-on.mjs";
import { FlagsError, parseFlags } from "../lib/flags.mjs";

/** The `cluster` subcommands, each parsed from its declaration in cli/surface.mjs. */
export const DECLARED_PARSE = Object.freeze(["generate", "resolve", "up", "down", "k8s", "lower", "graph"]);
import { signalStatus } from "../lib/stop-signals.mjs";
import { helpFor } from "../help.mjs";

export class ClusterUsageError extends Error {}

/** Compose runtimes, in the order cloister's Taskfile has always tried them. */
export const COMPOSE_RUNTIMES = Object.freeze([
  { bin: "nerdctl", args: ["compose"] },
  { bin: "podman", args: ["compose"] },
  { bin: "docker", args: ["compose"] },
]);

/**
 * Pick a compose runtime, the first of COMPOSE_RUNTIMES that `env`'s PATH
 * holds, or explain what to install.
 *
 * `COMPOSE_CMD` overrides — the same env var the Taskfile honours, so an
 * operator's existing muscle memory keeps working.
 *
 * @param {{env?: Record<string,string|undefined>}} [deps]
 */
export function resolveComposeCmd(deps = {}) {
  const env = deps.env ?? process.env;
  if (env.COMPOSE_CMD) return env.COMPOSE_CMD.split(/\s+/).filter(Boolean);
  for (const rt of COMPOSE_RUNTIMES) {
    if (commandOnPath(rt.bin, env) !== null) return [rt.bin, ...rt.args];
  }
  throw new ClusterUsageError(
    `no compose-capable runtime found (tried ${COMPOSE_RUNTIMES.map((r) => r.bin).join(", ")}). ` +
    `Install one, or set COMPOSE_CMD to the command that runs compose here.`,
  );
}

/**
 * Parse `cloister cluster <sub> …`: each subcommand's flags from its
 * declaration in cli/surface.mjs (ADR-0077 Part 3), and only those. A flag the
 * declaration gives no default and the user does not give keeps the base value
 * here, so `env` and `out` stay null when absent: `up` without `--env` is the
 * compose path, as it always was.
 *
 * @param {string[]} argv
 * @returns {{help:boolean, sub:string|null, dir:string, check:boolean, detach:boolean, destroy:boolean, locked:boolean, passthrough:string[], env:string|null, out:string|null, json:boolean}}
 */
export function parseArgs(argv) {
  const base = {
    help: false, sub: null, dir: ".", check: false, detach: false, destroy: false, locked: false, passthrough: [],
    env: null, out: null, json: false,
  };
  const [sub, ...rest] = argv;
  if (sub === undefined) return base;
  if (!DECLARED_PARSE.includes(sub)) {
    throw new ClusterUsageError(sub.startsWith("-") ? `unknown option ${JSON.stringify(sub)}` : `unexpected argument ${JSON.stringify(sub)}`);
  }
  let flags;
  try {
    flags = parseFlags(`cluster ${sub}`, rest);
  } catch (error) {
    if (error instanceof FlagsError) throw new ClusterUsageError(error.message);
    throw error;
  }
  const given = Object.fromEntries(Object.entries(flags).filter(([, value]) => value !== undefined));
  return { ...base, sub, ...given };
}

/**
 * The compose file a cluster directory must carry.
 *
 * Checked BEFORE spawning, so a directory that is not a cluster gets a sentence
 * naming what is missing rather than compose's own error about a file it cannot
 * find — which reads as a compose problem and sends people to the wrong docs.
 */
export function clusterComposePath(dir) {
  const root = resolve(dir);
  const file = join(root, "cluster.compose.yaml");
  if (!existsSync(file)) {
    throw new ClusterUsageError(
      `no cluster.compose.yaml in ${root}. Either this is not a cluster directory, or it ` +
      `has not been emitted yet — scaffold one with \`cloister init --recipe <name> --out <dir>\`, ` +
      `or run \`cloister cluster generate --dir ${root}\`.`,
    );
  }
  return { root, file };
}

/**
 * `cloister cluster lower`: for each bundle placed "kubernetes" or "knative" in `env`,
 * write the manifest its placement row names, from the bundle as cluster.toml
 * declares it (ADR-0074 §7).
 *
 * A manifest that already exists is left alone: it may be one the operator
 * rendered, or a lowered one they have edited. Nothing is ever overwritten.
 */
export async function lowerDir({ root, env }) {
  const { checkableBundle } = await import("../lib/cluster/toml-to-cluster.mjs");
  const { placementFor, requireManifest } = await import("../lib/cluster/connections.mjs");
  const { kubernetesWorkload, knativeWorkload, LOWERED_KINDS } = await import("../lib/cluster/emit-workload.mjs");
  const { readResolvedCluster } = await import("../lib/cluster/cluster-lock.mjs");
  // A workload's image is decided from cluster.toml and the lock, as every
  // placement decides it, and run by digest (ADR-0083 §1).
  const { cluster, lock } = await readResolvedCluster(root);
  const bundles = cluster.bundles.map(checkableBundle);
  const connections = cluster.connections ?? [];
  const written = [];
  const kept = [];
  const pending = [];
  for (const bundle of cluster.bundles) {
    const checkable = bundles.find((b) => b.name === bundle.name);
    const kind = placementFor(checkable, env);
    if (!LOWERED_KINDS.includes(kind)) continue;
    const manifest = requireManifest(checkable, env, "cloister cluster lower");
    const dest = resolve(root, manifest);
    if (existsSync(dest)) { kept.push(manifest); continue; }
    pending.push({ manifest, dest, content: (kind === "knative" ? knativeWorkload : kubernetesWorkload)(bundle, { bundles, connections, env, lock: lock ?? {}, declared: cluster }) });
  }
  // Every manifest is worked out before any is written: a bundle that cannot
  // be lowered stops the run with nothing half-done on disk.
  for (const { manifest, dest, content } of pending) {
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
    written.push(manifest);
  }
  if (written.length === 0 && kept.length === 0) {
    throw new ClusterUsageError(`no bundle is placed "kubernetes" or "knative" for env "${env}"; those are the placements lowering writes a manifest for`);
  }
  return { written, kept };
}

/**
 * Every edge cluster.toml declares, for one environment (ADR-0075).
 * Reads cluster.toml; writes and starts nothing.
 */
export async function graphDir({ root, env }) {
  const { readCluster } = await import("../lib/cluster/cluster-directory.mjs");
  const { clusterGraph } = await import("../lib/cluster/graph.mjs");
  return clusterGraph(await readCluster(root), env);
}

/** `--locked` refused these (ADR-0083 §5); nothing was written or started. */
export class LockedRefusal extends Error {
  constructor(problems) {
    super(problems.join("\n"));
    this.problems = problems;
  }
}

/**
 * `--fail-on` named a kind the address check reported (ADR-0070 §2, amendment
 * of 2026-12-08); nothing was written.
 */
export class FindingsRefusal extends Error {
  constructor(findings, failOn) {
    super(findings.map((f) => `${f.kind}: ${f.text}`).join("\n"));
    this.findings = findings;
    this.failOn = failOn;
  }
}

/**
 * A note of the address check as `cluster k8s` prints it, in a run that is
 * refused and in one that is not: its kind first, which is the word
 * `--fail-on` takes, and what more it says on a line under it.
 */
const noteLines = (note) => [`cloister cluster k8s: ${note.kind}: ${note.text}`, ...(note.more ? [`  ${note.more}`] : [])];

/**
 * Write `files` under the directory `out`, and nowhere else. A path that is
 * not a file under it (an absolute one, or one that climbs out with `..`) is
 * refused before anything is written. The names written here come from
 * cluster.toml, and what holds them to a directory's name is a rule of the
 * parser. This holds the command to its `--out` whatever that rule is.
 *
 * A file's `mode` is used when the file is created, less what the process's
 * umask takes away: a script is executable for whoever may read it, and one
 * that is already there keeps the mode it has.
 *
 * @param {string} out
 * @param {Array<{path: string, content: string, mode?: number}>} files
 */
export function writeUnder(out, files) {
  const root = resolve(out);
  const placed = files.map((file) => {
    const dest = resolve(root, file.path);
    const inside = relative(root, dest);
    if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      throw new Error(`${JSON.stringify(file.path)} is not a file under ${root}; nothing was written`);
    }
    return { ...file, dest };
  });
  for (const { dest, content, mode } of placed) {
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, mode === undefined ? {} : { mode });
  }
}

/**
 * `cloister cluster k8s`: read the cluster directory `root`'s cluster.toml,
 * validate it, lower its kubernetes placements for `env`, and write them
 * under `out`.
 *
 * `out` may already exist, but only holding files this run writes: a stale
 * file from an earlier run (a bundle since removed, a renamed manifest) would
 * otherwise be applied by `kubectl apply -f`, so it is refused by name rather
 * than deleted or silently kept.
 *
 * @param {object} opts
 * @param {string[]} [opts.failOn] the kinds of address note to refuse (`ADDRESS_FAIL_ON`)
 */
export async function emitK8sDir({ root, env, out, locked = false, failOn = [] }) {
  const { checkableBundle } = await import("../lib/cluster/toml-to-cluster.mjs");
  const { clusterFiles, readCluster } = await import("../lib/cluster/cluster-directory.mjs");
  const { lowerK8s, bridgedEdges, addressNotes } = await import("../lib/cluster/emit-k8s.mjs");
  const cluster = await readCluster(root);
  const lowering = {
    bundles: cluster.bundles.map(checkableBundle),
    connections: cluster.connections ?? [],
    env,
    readManifest: (path) => readFileSync(resolve(root, path), "utf8"),
  };
  const { files, applies, checked, references, unreferenced, unread, images: manifests } = lowerK8s(lowering);
  // A microvm bundle's connection into a kubernetes bundle, dialled at the
  // target Service's node port through LLO's broker (cloister-55424e).
  const bridged = bridgedEdges(lowering);
  if (locked) {
    // Before anything is written: a locked lowering applies only pinned images (ADR-0083 §5).
    const { lockedManifestProblems } = await import("../lib/cluster/emit-k8s.mjs");
    const { decidedImage } = await import("../lib/oci-artifact.mjs");
    const { clusterLock } = await import("../lib/cluster/cluster-lock.mjs");
    const lock = clusterLock(cluster, clusterFiles(root).lock) ?? {};
    // The image each bundle runs, as every placement decides it (ADR-0083 §1).
    const decided = new Map(manifests.map(({ bundle }) => [bundle, decidedImage(lock, bundle, cluster).source?.ref ?? ""]));
    const problems = lockedManifestProblems({ manifests, decided });
    if (problems.length > 0) throw new LockedRefusal(problems);
  }
  // What the containers' own strings say about the graph, and what could not
  // be read. cluster.toml may already account for two of them: a connection
  // whose address it says is in a secret, and a variable it says reads one.
  const { secretBorne, secretReads } = await import("../lib/cluster/connections.mjs");
  const inSecret = secretBorne(cluster.bundles, env);
  const reads = secretReads(cluster.bundles, env);
  const found = {
    references,
    unreferenced: unreferenced.map((c) => {
      const declared = inSecret.get(`${c.from}\u0000${c.name}`);
      return declared ? { ...c, declaredIn: declared } : c;
    }),
    unread: unread.map((u) => {
      // Only a `valueFrom` reference fills one variable, which is what an
      // env row declares. The declaration accounts for it when the two name
      // the same key of the same Secret; when they differ, the note says what
      // cluster.toml declares.
      const declared = u.variable === undefined ? undefined : reads.get(`${u.bundle}\u0000${u.variable}`);
      if (!declared) return u;
      const same = u.kind === "Secret" && declared.secret === u.name && declared.key === u.key;
      if (!same) return { ...u, declaredAs: declared };
      // Defined twice with different values is not read, declared or not.
      return u.definedIn ? u : { ...u, declared: true };
    }),
  };
  const notes = addressNotes(found);
  // Before anything is written, as for --locked: a refused run leaves no
  // directory behind that looks ready to apply.
  const failing = notes.filter((n) => failOn.includes(n.kind));
  if (failing.length > 0) throw new FindingsRefusal(failing, failOn);
  if (files.length === 0 && checked.length === 0) {
    throw new ClusterUsageError(`no bundle is placed "kubernetes" or "knative" for env "${env}"`);
  }
  // How what is written is run, beside it: the script that applies every
  // directory, and a kind cluster they can be applied to (ADR-0070 §4,
  // amendment of 2026-12-08).
  const { runFiles } = await import("../lib/cluster/k8s-run.mjs");
  const run = runFiles({ applies, bridged });
  const writes = [...files, ...run];
  const expected = new Set(writes.map((f) => f.path));
  const stale = existsSync(out)
    ? readdirSync(out, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => join(d.parentPath ?? d.path, d.name).slice(out.length + 1))
      .filter((p) => !expected.has(p))
      .sort()
    : [];
  if (stale.length > 0) {
    throw new ClusterUsageError(
      `${out} holds files this run would not write (${stale.join(", ")}); ` +
        `kubectl would apply them too. Remove them or choose an empty --out.`,
    );
  }
  writeUnder(out, writes);
  return { bridged, files: files.map((f) => f.path), run: run.map((f) => f.path), applies, checked, ...found, notes };
}

/** What `down` sets each variable the compose file requires to: compose reads it, and nothing uses it. */
export const NOT_READ_BY_DOWN = "not read by cloister cluster down";

/** What a refusal ends the command with: 2 when it was called wrongly, else 1. */
async function refusalStatus(error) {
  const { NoClusterError } = await import("../lib/cluster/cluster-directory.mjs");
  return error instanceof ClusterUsageError || error instanceof NoClusterError ? 2 : 1;
}

export async function main(argv, deps = {}) {
  const log = deps.log ?? console.log;
  const errLog = deps.errLog ?? console.error;
  const spawnImpl = deps.spawn ?? spawn;

  // Help is the declaration's (cli/help.mjs), however main is reached.
  const help = helpFor(["cluster", ...argv]);
  if (help !== undefined) {
    log(help);
    return 0;
  }
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (e instanceof ClusterUsageError) { errLog(`cloister cluster: ${e.message}`); return 2; }
    throw e;
  }
  if (!args.sub) {
    // `cloister cluster` names no subcommand: say which there are.
    errLog(helpFor(["cluster", "--help"]));
    return 2;
  }

  const selectedRoot = resolve(args.dir);
  if (args.sub === "generate") {
    try {
      const generate = deps.generateClusterArtifacts
        ?? (await import("../lib/cluster/generate.mjs")).generateClusterArtifacts;
      const result = await generate({
        root: selectedRoot,
        check: args.check,
        env: deps.env ?? process.env,
        warn: errLog,
      });
      const relative = (files) => files.map((file) => file.slice(selectedRoot.length + 1));
      const removed = result.removed ?? [];
      const written = relative(result.changed.filter((file) => !removed.includes(file)));
      if (args.check && result.changed.length > 0) {
        for (const file of written) errLog(`cloister cluster generate: drift: ${file}`);
        for (const file of relative(removed)) errLog(`cloister cluster generate: drift: ${file}, which cluster.toml no longer renders`);
        return 1;
      }
      if (args.check) log("cloister cluster generate: all projections match cluster.toml");
      else if (result.changed.length === 0) log("cloister cluster generate: generated files already current");
      else {
        if (written.length > 0) log(`cloister cluster generate: generated ${written.join(", ")}`);
        if (removed.length > 0) log(`cloister cluster generate: removed ${relative(removed).join(", ")}, which cluster.toml no longer renders`);
      }
      // --check asks whether the files are current, and this is no answer to it.
      if (!args.check) for (const note of result.notes) errLog(`cloister cluster generate: ${note}`);
      return 0;
    } catch (error) {
      errLog(`cloister cluster generate: ${error.message}`);
      return 2;
    }
  }

  if (args.sub === "resolve") {
    try {
      const resolveInputs = deps.resolveClusterInputs
        ?? (await import("../lib/cluster/resolve-inputs.mjs")).resolveClusterInputs;
      const result = await resolveInputs({
        root: selectedRoot,
        fetchImpl: deps.fetchImpl ?? fetch,
        log,
        errLog,
      });
      log(`cloister cluster resolve: ${result.resolvedCount} input(s) pinned`);
      return 0;
    } catch (error) {
      errLog(`cloister cluster resolve: ${error.message}`);
      return refusalStatus(error);
    }
  }

  if (args.sub === "lower") {
    try {
      const env = args.env;
      const { written, kept } = await lowerDir({ root: selectedRoot, env });
      for (const f of written) log(`cloister cluster lower: wrote ${join(args.dir, f)}`);
      for (const f of kept) log(`cloister cluster lower: kept ${join(args.dir, f)} (it exists; a manifest is never overwritten)`);
      log(`  next: cloister cluster k8s --dir ${args.dir} --env ${env} --out <dir>`);
      return 0;
    } catch (error) {
      errLog(`cloister cluster lower: ${error.message}`);
      return refusalStatus(error);
    }
  }

  if (args.sub === "graph") {
    // Its default, "local", is declared in cli/surface.mjs.
    const env = args.env;
    try {
      const graph = await graphDir({ root: selectedRoot, env });
      if (args.json) {
        const { declaredOutput } = await import("../lib/output-format.mjs");
        log(JSON.stringify(await declaredOutput("Graph", graph), null, 2));
      }
      else {
        const { renderGraph } = await import("../lib/cluster/graph.mjs");
        log(renderGraph(graph));
      }
      return 0;
    } catch (error) {
      errLog(`cloister cluster graph: ${error.message}`);
      return refusalStatus(error);
    }
  }

  if (args.sub === "k8s") {
    try {
      // --out is required and --env defaults to local, both by the declaration.
      const outDir = args.out;
      const { ADDRESS_FAIL_ON, ADDRESS_FAIL_ON_RETIRED } = await import("../lib/cluster/emit-k8s.mjs");
      const failOn = args.failOn === undefined ? [] : parseFailOn(args.failOn, ADDRESS_FAIL_ON, ADDRESS_FAIL_ON_RETIRED);
      const written = await emitK8sDir({ root: selectedRoot, env: args.env, out: resolve(process.cwd(), outDir), locked: args.locked, failOn });
      for (const f of [...written.files, ...written.run]) log(`cloister cluster k8s: wrote ${join(outDir, f)}`);
      // How it is run: each directory's apply, the script that is all of
      // them, and a kind cluster to run it on.
      const { runLines, KIND_CONFIG } = await import("../lib/cluster/k8s-run.mjs");
      const pathOf = (file) => join(outDir, file);
      for (const line of runLines({ applies: written.applies, pathOf, knative: written.checked.map((k) => k.bundle) })) log(line);
      for (const k of written.checked) {
        const address = `${k.service}${k.namespace ? `.${k.namespace}.svc` : ""}:${k.port}`;
        log(`cloister cluster k8s: checked "${k.bundle}" (knative, strength "none"): reached at ${address} (${k.wire}); its manifest is copied, and no policy is written`);
        for (const c of k.connectionsIn) log(`  connection "${c.name}" from "${c.from}": checked, not enforced`);
      }
      // What the containers' own env, args and command say about the graph.
      for (const note of written.notes) for (const line of noteLines(note)) log(line);
      for (const e of written.bridged) {
        log(
          `cloister cluster k8s: bridged: ${e.dialer === e.from ? e.from : `${e.from} (a Worker inside ${e.dialer})`} → ${e.to}.${e.port} through host 127.0.0.1:${e.hostPort} ` +
            `(node port ${e.hostPort}). Any local user or process on this host reaches it there, and any pod in the ` +
            `cluster reaches port "${e.port}" of "${e.to}", so every edge into "${e.to}" is "none". ` +
            `The cluster must publish that node port on host loopback. A kind cluster created from ` +
            `${pathOf(KIND_CONFIG)} does.`,
        );
      }
      return 0;
    } catch (error) {
      if (error instanceof LockedRefusal) {
        for (const problem of error.problems) errLog(`cloister cluster k8s: ${problem}`);
        errLog("cloister cluster k8s: nothing was written");
        return 1;
      }
      if (error instanceof FindingsRefusal) {
        for (const finding of error.findings) for (const line of noteLines(finding)) errLog(line);
        errLog(`cloister cluster k8s: ${failingCounts(error.findings, error.failOn)} (--fail-on ${error.failOn.join(",")}); nothing was written`);
        return EXIT_FINDINGS;
      }
      errLog(`cloister cluster k8s: ${error.message}`);
      return error instanceof FailOnError ? 2 : refusalStatus(error);
    }
  }

  // `up --env <env>`: start the env's microVM-placed bundles from cluster.toml
  // (ADR-0070 §4). Without --env, `up` is the compose path below, unchanged —
  // scaffolded clusters' Taskfiles call it.
  if (args.sub === "up" && args.env !== null) {
    if (args.detach) {
      errLog("cloister cluster up: --detach is a compose option; `up --env` runs in the foreground (no daemon)");
      return 2;
    }
    // The microVM placement runs only the rootfs the lock records, by digest,
    // so `--locked` changes nothing here (ADR-0083 §5).
    if (args.locked) log("cloister cluster up: --locked: the microVM placement runs only the rootfs cluster.lock.toml records, by digest");
    try {
      const up = deps.clusterUp ?? (await import("../lib/cluster/up.mjs")).clusterUp;
      const { nodePortReader } = await import("../lib/cluster/emit-k8s.mjs");
      return await up({ root: selectedRoot, env: args.env, deps: { log, errLog, env: deps.env ?? process.env, nodePortReader } });
    } catch (error) {
      errLog(`cloister cluster up: ${error.message}`);
      return refusalStatus(error);
    }
  }

  let root, file, compose;
  try {
    ({ root, file } = clusterComposePath(args.dir));
    compose = deps.composeCmd ?? resolveComposeCmd(deps);
  } catch (e) {
    if (e instanceof ClusterUsageError) { errLog(`cloister cluster: ${e.message}`); return 2; }
    throw e;
  }

  // `up`: every image resolved to a content address when it starts, and
  // recorded on its container (ADR-0083 §4).
  if (args.sub === "up") {
    // The bundle that runs the gateway is given gateway/, which must be what
    // cluster.toml renders now, as the compose file must (ADR-0090 §4).
    let stale;
    let notes = [];
    try {
      const { gatewayDrift } = await import("../lib/cluster/generate.mjs");
      ({ stale, notes } = await gatewayDrift({ root, env: deps.env ?? process.env }));
    } catch (error) {
      stale = [error.message];
    }
    if (stale.length > 0) {
      for (const problem of stale) errLog(`cloister cluster up: ${problem}`);
      errLog("cloister cluster up: nothing was started");
      return 1;
    }
    for (const note of notes) errLog(`cloister cluster up: ${note}`);
    const { composeUp } = await import("../lib/cluster/compose-up.mjs");
    return await composeUp(
      { root, file, compose, detach: args.detach, locked: args.locked },
      { log, errLog, spawn: spawnImpl, env: deps.env ?? process.env, ...(deps.exec ? { exec: deps.exec } : {}) },
    );
  }

  // Compose reads the whole file before it takes anything down, and refuses
  // while a variable the file requires is unset or empty: the variable of a
  // secret the gateway's host reads (emit-compose.mjs, ADR-0074 §4). Taking
  // the cluster down starts nothing, so compose is given no secret for it:
  // each such variable is set to a text that says so, and what compose builds
  // from the file does not depend on it (`requiredVariables`).
  let required, env, ofCluster;
  try {
    const { withoutSecrets } = await import("../lib/cluster/compose-file.mjs");
    const { composeArgs, composeProject } = await import("../lib/cluster/compose-up.mjs");
    const text = readFileSync(file, "utf8");
    ({ env, required } = withoutSecrets(text, deps.env ?? process.env, NOT_READ_BY_DOWN));
    ofCluster = composeArgs(composeProject(text), file);
  } catch (error) {
    errLog(`cloister cluster ${args.sub}: ${error.message}`);
    return 1;
  }

  // Volumes survive by default: a `down` that silently destroyed DO SQLite
  // state would be an unrecoverable action behind a routine-looking verb.
  const downArgs = [...ofCluster, "down", ...(args.destroy ? ["-v"] : [])];

  log(`cloister cluster ${args.sub}: ${compose.join(" ")} ${downArgs.join(" ")}`);
  if (args.sub === "down" && !args.destroy) {
    log("  (volumes preserved — pass --destroy to remove them too)");
  }
  if (required.length > 0) {
    log(`  (compose is given no secret to take the cluster down: ${required.join(", ")} set to ${JSON.stringify(NOT_READ_BY_DOWN)})`);
  }

  return await new Promise((res) => {
    const child = spawnImpl(compose[0], [...compose.slice(1), ...downArgs], {
      cwd: root, stdio: "inherit", env,
    });
    child.on("error", (e) => { errLog(`cloister cluster: ${e.message}`); res(1); });
    // A compose that a signal ended is reported as a shell reports it.
    child.on("close", (code, signal) => res(code ?? (signal ? signalStatus(signal) : 1)));
  });
}
