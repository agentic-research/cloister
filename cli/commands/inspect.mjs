// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister inspect --terraform <file> --wrangler <file>`: read a rendered
// Terraform/OpenTofu document and/or wrangler configs and report what they
// describe beside what cluster.toml declares (ADR-0073). Read-only: it runs no
// tool and writes nothing.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { parse as parseToml } from "smol-toml";

import { parseTomlToCluster } from "../lib/cluster/toml-to-cluster.mjs";
import { checkoutRows, readWithCheckout } from "../lib/facts/checkout.mjs";
import { DraftChoiceError, draftCluster } from "../lib/facts/draft.mjs";
import { importFacts } from "../lib/facts/import.mjs";
import { buildReport, renderReport } from "../lib/facts/report.mjs";
import { importWrangler } from "../lib/facts/wrangler.mjs";
import { EXIT_FINDINGS, FailOnError, failingCounts, parseFailOn } from "../lib/fail-on.mjs";

export class InspectUsageError extends Error {}

/**
 * The finding kinds `--fail-on` may name. `evidenced` is not one: it is the
 * answer a check wants.
 */
export const FAIL_ON_KINDS = ["undeclared", "contradicted", "unknown"];

export { EXIT_FINDINGS };

export function parseArgs(argv) {
  const opts = { json: false, wrangler: [], crd: [], mapping: [], containers: new Map(), bundles: new Map() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) throw new InspectUsageError(`${arg} requires a value`);
      i += 1;
      return next;
    };
    if (arg === "--terraform") opts.terraform = value();
    else if (arg === "--wrangler") opts.wrangler.push(value());
    else if (arg === "--crd") opts.crd.push(value());
    else if (arg === "--mapping") opts.mapping.push(value());
    else if (arg === "--dir") opts.dir = value();
    else if (arg === "--env") opts.env = value();
    else if (arg === "--json") opts.json = true;
    else if (arg === "--draft") opts.draft = true;
    else if (arg === "--name") opts.name = value();
    else if (arg === "--local") opts.local = value();
    else if (arg === "--local-kind") opts.localKind = value();
    else if (arg === "--container") parseContainer(value(), opts.containers);
    else if (arg === "--bundle") parseBundle(value(), opts.bundles);
    else if (arg === "--fail-on") opts.failOn = failOnKinds(value());
    else if (arg === "--locked") opts.locked = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new InspectUsageError(`unknown argument: ${arg}`);
  }
  if (!opts.help && !opts.terraform && opts.wrangler.length === 0) {
    throw new InspectUsageError(
      "--terraform <file> (the output of `terraform show -json`) or --wrangler <file> is required",
    );
  }
  if (opts.draft && opts.failOn) throw new InspectUsageError("--fail-on checks a plan against cluster.toml; --draft writes one, so there is nothing to check");
  if (opts.draft && opts.locked) throw new InspectUsageError("--locked checks a plan's images against cluster.toml and its lock; --draft writes one, so there is nothing to check");
  // Each workload's image is compared with its bundle's for one environment
  // only, so without one a locked check would pass having checked nothing.
  if (opts.locked && !opts.env) throw new InspectUsageError("--locked needs --env <name>: each workload's image is compared with its bundle's for the environment the inputs describe");
  if (opts.draft) {
    if (!opts.terraform) throw new InspectUsageError("--draft needs --terraform <file>: a draft is written from a rendered plan or state");
    if (!opts.env) throw new InspectUsageError("--draft needs --env <name>: the environment its placements and connection targets are written for");
    if (opts.json) throw new InspectUsageError("--draft prints cluster.toml; it cannot be combined with --json");
    if (opts.local === opts.env) throw new InspectUsageError(`--local and --env are both "${opts.env}"; a second placement needs a second environment`);
    if (opts.localKind && !opts.local) throw new InspectUsageError("--local-kind needs --local <env>");
    if (opts.localKind && !["kubernetes", "knative"].includes(opts.localKind)) throw new InspectUsageError(`--local-kind "${opts.localKind}" is not one of kubernetes, knative`);
  } else {
    const draftOnly = [["--name", opts.name], ["--local", opts.local], ["--local-kind", opts.localKind], ["--container", opts.containers.size > 0], ["--bundle", opts.bundles.size > 0]];
    const given = draftOnly.find(([, set]) => set);
    if (given) throw new InspectUsageError(`${given[0]} is only used with --draft`);
  }
  return opts;
}

/**
 * `--container <workload>=<container>`: the container a workload's bundle is
 * drafted from, where the inputs do not say (ADR-0074, amendment of
 * 2026-12-03). Once per workload: a bundle is one container.
 */
function parseContainer(text, containers) {
  const at = text.indexOf("=");
  const workload = at === -1 ? "" : text.slice(0, at);
  const container = at === -1 ? "" : text.slice(at + 1);
  if (workload === "" || container === "") throw new InspectUsageError(`--container "${text}" is not <workload>=<container>`);
  if (containers.has(workload)) throw new InspectUsageError(`--container names a container for "${workload}" twice; a bundle is one container`);
  containers.set(workload, container);
}

/**
 * `--bundle <workload>=<name>`: the bundle a workload is drafted as, where that
 * is not the name these inputs give it (ADR-0074 §4, amendment of 2026-12-04).
 * Once per workload: a workload is one bundle.
 */
function parseBundle(text, bundles) {
  const at = text.indexOf("=");
  const workload = at === -1 ? "" : text.slice(0, at);
  const bundle = at === -1 ? "" : text.slice(at + 1);
  if (workload === "" || bundle === "") throw new InspectUsageError(`--bundle "${text}" is not <workload>=<name>`);
  if (bundles.has(workload)) throw new InspectUsageError(`--bundle names a bundle for "${workload}" twice; a workload is one bundle`);
  bundles.set(workload, bundle);
}

function failOnKinds(text) {
  try {
    return parseFailOn(text, FAIL_ON_KINDS);
  } catch (error) {
    if (error instanceof FailOnError) throw new InspectUsageError(error.message);
    throw error;
  }
}

/**
 * True when git tracks `file`. A rendered state or plan prints every secret
 * it holds in plain text, so a tracked copy is a leak already made or about to
 * be. Not being in a repository, or git being absent, is not tracked.
 */
export function isGitTracked(file, spawn = spawnSync, env = process.env) {
  const result = spawn("git", ["ls-files", "--error-unmatch", "--", basename(file)], {
    cwd: dirname(file),
    stdio: "ignore",
    env: withoutGitEnv(env),
  });
  return result.status === 0;
}

/**
 * `env` without git's own variables. Inside a git hook, git exports GIT_DIR
 * and GIT_INDEX_FILE, and with those set `cwd` no longer chooses the
 * repository: the question would be answered for the hook's repository, not
 * the file's, and a tracked document could be reported untracked
 * (cloister-10804d). Every `GIT_*` variable is dropped rather than a listed
 * few, so nothing here has to track git's list.
 */
export function withoutGitEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_")));
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? console.log;
  const errLog = deps.errLog ?? console.error;
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    if (error instanceof InspectUsageError) {
      errLog(`cloister inspect: ${error.message}`);
      return 2;
    }
    throw error;
  }
  if (opts.help) {
    log("Usage: cloister inspect [--terraform <file>] [--wrangler <file>]... [--crd <file>]... [--mapping <file>]... [--dir <path>] [--env <name> [--locked]] [--json] [--fail-on <kinds>]\n       cloister inspect --terraform <file> --draft --env <name> [--crd <file>]... [--mapping <file>]... [--local <env> [--local-kind kubernetes|knative]] [--container <workload>=<container>]... [--bundle <workload>=<name>]... [--name <cluster name>]");
    return 0;
  }

  const wranglerFiles = opts.wrangler.map((f) => resolve(f));
  for (const named of [...opts.wrangler, ...opts.crd, ...opts.mapping]) {
    if (!existsSync(resolve(named))) {
      errLog(`cloister inspect: no such file: ${named}`);
      return 2;
    }
  }
  let file;
  if (opts.terraform) {
    file = resolve(opts.terraform);
    if (!existsSync(file)) {
      errLog(`cloister inspect: no such file: ${opts.terraform}`);
      return 2;
    }
    // Only the rendered Terraform document is refused when tracked: a wrangler
    // config is normally committed and holds no secrets this tool reads.
    // Check the path as given AND what it resolves to: a symlink in an untracked
  // directory can point at a tracked file.
  const tracked = deps.isGitTracked ?? isGitTracked;
  if (tracked(file) || tracked(realpathSync(file))) {
      errLog(
        `cloister inspect: ${opts.terraform} is tracked by git. A rendered Terraform document ` +
          "prints secrets in plain text, so it must not be committed. Remove it from the " +
          "repository (and rotate anything it exposed), then pass an untracked copy.",
      );
      return 2;
    }
  }

  // Files a flag adds, for this run only: a CRD file may only add kinds.
  const flagged = {
    crds: opts.crd.map((f) => ({ file: f, path: resolve(f), env: "", replaces: [], from: "--crd" })),
    mappings: opts.mapping.map((f) => ({ file: f, path: resolve(f), from: "--mapping" })),
  };
  const read = (path) => readFileSync(path, "utf8");
  try {
    const document = file ? JSON.parse(readFileSync(file, "utf8")) : null;
    if (opts.draft) {
      // The draft is printed, never written: the operator chooses where it
      // goes, and an existing cluster.toml is not read and cannot be replaced.
      // So a checkout's files come from the flags only.
      const { registry } = readWithCheckout({ ...flagged, read, env: opts.env });
      const imported = importFacts(document, registry);
      for (const wranglerFile of wranglerFiles) imported.facts.push(importWrangler(wranglerFile));
      const draft = draftCluster(imported, { env: opts.env, name: opts.name, local: opts.local, localKind: opts.localKind, containers: opts.containers, bundles: opts.bundles });
      log(draft.toml);
      return 0;
    }
    let cluster;
    // The lock, from which with cluster.toml a bundle's image is decided as
    // every placement decides it (ADR-0083): it is compared as it runs.
    let lock = {};
    const dir = resolve(opts.dir ?? ".");
    const clusterPath = join(dir, "cluster.toml");
    if (existsSync(clusterPath)) {
      cluster = await parseTomlToCluster(readFileSync(clusterPath, "utf8"));
      const lockPath = join(dir, "cluster.lock.toml");
      if (existsSync(lockPath)) lock = parseToml(readFileSync(lockPath, "utf8"));
    } else if (opts.dir) {
      errLog(`cloister inspect: no cluster.toml in ${opts.dir}`);
      return 2;
    } else if (opts.failOn || opts.locked) {
      // Without a file there is nothing declared, so nothing could be
      // undeclared or contradicted: the check would pass having checked nothing.
      errLog(`cloister inspect: ${opts.locked ? "--locked" : "--fail-on"} needs a cluster.toml to check against, and there is none in ${dir}. Pass --dir`);
      return 2;
    }
    // The checkout's files: cluster.toml's [inspect], then the flags'.
    const declared = checkoutRows(cluster?.inspect, (f) => join(dir, f));
    const { registry, checkout } = readWithCheckout({
      crds: [...declared.crds, ...flagged.crds],
      mappings: [...declared.mappings, ...flagged.mappings],
      read,
      env: opts.env,
      cluster,
    });
    const imported = document
      ? importFacts(document, registry)
      : { kind: null, formatVersion: null, facts: [], skipped: {}, registry };
    for (const wranglerFile of wranglerFiles) imported.facts.push(importWrangler(wranglerFile));
    const report = buildReport(imported, cluster, { env: opts.env, checkout, lock, locked: opts.locked === true });
    if (opts.json) {
      // The declared projection, checked against its schema (ADR-0077).
      const { declaredOutput } = await import("../lib/output-format.mjs");
      const { declaredReport } = await import("../lib/facts/report-json.mjs");
      log(JSON.stringify(await declaredOutput("InspectReport", declaredReport(report)), null, 2));
    } else {
      log(renderReport(report));
    }
    if (opts.failOn) {
      const failing = report.findings.filter((f) => opts.failOn.includes(f.kind));
      if (failing.length) {
        errLog(`cloister inspect: ${failingCounts(failing, opts.failOn)} (--fail-on ${opts.failOn.join(",")})`);
        return EXIT_FINDINGS;
      }
    }
    return 0;
  } catch (error) {
    errLog(`cloister inspect: ${error.message}`);
    // A --container or --bundle these inputs cannot use was called wrongly;
    // anything else means the inspection could not run.
    return error instanceof DraftChoiceError ? 2 : 1;
  }
}
