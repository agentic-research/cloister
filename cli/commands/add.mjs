#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister add <ref>` subcommand
// (cloister-66b6a6 / ADR-0026 Phase 2 subpiece 2).
//
// Adds a new [inputs.<name>] block to cluster.toml and resolves it, so
// cluster.lock.toml records it. Nothing is written until both files are
// known: (a) read cluster.toml through the parser (`parseTomlToCluster`),
// add the input, and read the result again, refusing a file the parser
// refuses; (b) resolve every input it would declare as `cloister cluster
// resolve` does (`resolveDeclaredInputs`), and read back the lock that
// would record them (`regeneratedLockText`); then (c) write cluster.toml as
// `cloister cluster generate` writes it (`clusterToToml`), and the lock,
// each atomically. So an input that does not resolve, or a lock no command
// could read, leaves both files as they were, as a failed `cloister cluster
// resolve` leaves the lock. `add` resolves inputs only: each operator image
// keeps the row the lock records (ADR-0083 §5).
//
// Usage:
//   cloister add <ref> [--name <name>] [--version <ver>]
//                       [--provides <cap>...] [--requires <cap>...]
//
// Examples:
//   cloister add github://agentic-research/rosary@main
//     → named "rosary", its repository's name; the repository's root server.json pinned.
//   cloister add github://agentic-research/mache/server.json@main \
//                --name mache --provides cloister/code-intelligence/v1
//     → the server.json the path names + explicit interface declaration.
//   cloister add file:///abs/path/to/server.json --name local-tool
//     → a server.json on the local filesystem.
//
// Every ref names the input's server.json. It is read by its grammar
// (`readRef`) before anything is read or fetched, and bytes that are not a
// server.json are refused (ADR-0026, amended 2026-12-23).
//
// Exit codes per ADR-0026 implementation convention:
//   0 — added + resolved cleanly.
//   1 — duplicate input name, an input the parser refuses, a failed resolve,
//       or a lock no command could read; nothing is written.
//   2 — usage error (a missing or refused ref, no name, malformed args,
//       cluster.toml absent).
//
// Per cloister-66b6a6.

import { existsSync, readFileSync } from "node:fs";
import { resolve as resolvePath, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { buildLockfile, readRef, resolveDeclaredInputs } from "../lib/cluster/resolve-inputs.mjs";
import { regeneratedLockText } from "../lib/cluster/lockfile.mjs";
import { writeGeneratedFile } from "../lib/atomic-write.mjs";
import { parseTomlToCluster } from "../lib/cluster/toml-to-cluster.mjs";
import { clusterToToml } from "../lib/cluster/cluster-to-toml.mjs";
import { startedAsScript } from "../lib/started-as-script.mjs";
import { FlagsError, parseFlags } from "../lib/flags.mjs";
import { helpFor } from "../help.mjs";
import { renderCommandHelp } from "../surface.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolvePath(HERE, "../..");

// Read env at function-call time (not module-load time) so tests can
// override CLOISTER_CLUSTER_TOML / CLOISTER_LOCKFILE after importing.
function clusterTomlPath() {
  return process.env.CLOISTER_CLUSTER_TOML
    ? resolvePath(process.env.CLOISTER_CLUSTER_TOML)
    : resolvePath(REPO_ROOT, "cluster.toml");
}

function lockfilePath() {
  return process.env.CLOISTER_LOCKFILE
    ? resolvePath(process.env.CLOISTER_LOCKFILE)
    : resolvePath(REPO_ROOT, "cluster.lock.toml");
}

class UsageError extends Error {}
class AddError extends Error {}

// ── Argument parsing ────────────────────────────────────────────────────

/**
 * Parse `cloister add`'s arguments from its declaration in cli/surface.mjs
 * (cli/lib/flags.mjs, ADR-0077 Part 3): the required `<ref>`, `--name`,
 * `--version`, and the repeatable `--provides` and `--requires`. Anything else
 * is refused by name, as a UsageError, and so is a ref the resolver's reader
 * refuses (`readRef`), before anything is read or fetched. `--name` defaults
 * to the name the ref names (`deriveName`), and is required when it names
 * none.
 *
 * Exported for unit tests.
 */
export function parseArgs(argv) {
  let flags;
  try {
    flags = parseFlags("add", argv);
  } catch (error) {
    if (error instanceof FlagsError) throw new UsageError(error.message);
    throw error;
  }
  let read;
  try {
    read = readRef(flags.ref);
  } catch (error) {
    // readRef's words repeat a ref only where it holds no credential.
    throw new UsageError(`<ref> is refused: ${error.message}`);
  }
  if (flags.name === "") throw new UsageError("--name is empty");
  const name = flags.name ?? deriveName(read);
  if (name === "") {
    throw new UsageError(
      "--name is required: a ref names an input only when it is a github ref to a repository's root server.json, " +
        "which takes the repository's name",
    );
  }
  return {
    ref:      flags.ref,
    name,
    version:  flags.version ?? "",
    provides: flags.provides,
    requires: flags.requires,
  };
}

/**
 * The input name a ref names, or "" when it names none. A github ref to a
 * repository's root server.json, `github://<owner>/<repo>@<git-ref>` or
 * `github://<owner>/<repo>/server.json@<git-ref>` (ADR-0026, amended
 * 2026-12-23), names the repository's tool, and the input takes the
 * repository's name. Any other ref names a file, and a file's name is not its
 * tool's: every server.json is named server.json.
 *
 * Exported for unit tests.
 *
 * @param {ReturnType<typeof readRef>} read the ref as `readRef` reads it
 * @returns {string}
 */
export function deriveName(read) {
  if (read.scheme !== "github") return "";
  return read.path === "" || read.path === "server.json" ? read.repo : "";
}

// ── cluster.toml mutation ───────────────────────────────────────────────

/**
 * The cluster.toml text with a new [inputs.<name>] block, written as
 * `cloister cluster generate` writes the file (`clusterToToml`). The file is
 * read through the parser before the input is added and after, so a file the
 * parser refuses is refused here, and so is one the input would make it
 * refuse (a capability no input provides, say). Throws AddError then, and
 * when the named input already exists.
 *
 * Exported for unit tests.
 */
export async function addInputToClusterToml(tomlString, name, spec) {
  let raw;
  try {
    await parseTomlToCluster(tomlString);
    raw = parseToml(tomlString);
  } catch (e) {
    throw new AddError(`failed to parse cluster.toml: ${e.message}`);
  }

  if (raw.inputs?.[name] !== undefined) {
    throw new AddError(
      `input "${name}" already exists in cluster.toml ` +
      `(edit the [inputs.${name}] block directly, or pick a different --name)`,
    );
  }

  raw.inputs = {
    ...raw.inputs,
    [name]: {
      ref: spec.ref,
      version: spec.version ?? "",
      provides: spec.provides ?? [],
      requires: spec.requires ?? [],
    },
  };
  let cluster;
  try {
    cluster = await parseTomlToCluster(stringifyToml(raw));
  } catch (e) {
    throw new AddError(`input "${name}" cannot be added: ${e.message}`);
  }
  return clusterToToml(cluster);
}

// ── Entry ───────────────────────────────────────────────────────────────

export async function main(argv, deps = {}) {
  const log = deps.log ?? ((line) => console.log(line));
  const errLog = deps.errLog ?? ((line) => console.error(line));
  // Help is the declaration's (cli/help.mjs), however main is reached.
  const help = helpFor(["add", ...argv]);
  if (help !== undefined) {
    log(help);
    return 0;
  }
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      errLog(`error: ${e.message}`);
      errLog("");
      errLog(renderCommandHelp("add"));
      return 2;
    }
    throw e;
  }

  const clusterPath = clusterTomlPath();
  const lockPath = lockfilePath();

  if (!existsSync(clusterPath)) {
    errLog(`error: cluster.toml not found at ${clusterPath}`);
    return 2;
  }

  let added;
  try {
    added = await addInputToClusterToml(readFileSync(clusterPath, "utf8"), opts.name, {
      ref:      opts.ref,
      version:  opts.version,
      provides: opts.provides,
      requires: opts.requires,
    });
  } catch (e) {
    if (e instanceof AddError) {
      errLog(`cloister add: ${e.message}`);
      return 1;
    }
    throw e;
  }

  // Resolve every input the file would declare, as `cloister cluster resolve`
  // does, and read back the lock that would record them, before either file
  // is written. `add` resolves inputs only: the lock keeps the row of each
  // operator image cluster.toml declares as it records it, with its rootfs
  // rows, and drops one no bundle declares (ADR-0083 §5).
  const cluster = await parseTomlToCluster(added);
  const { resolved, failures } = await resolveDeclaredInputs(cluster, { fetchImpl: deps.fetchImpl ?? fetch, log, errLog });
  if (failures.length > 0) {
    errLog(`cloister add: ${failures.length} input(s) failed to resolve; ${clusterPath} and ${lockPath} are left as they were`);
    return 1;
  }
  let lock;
  try {
    lock = regeneratedLockText(lockPath, buildLockfile(cluster.metadata, resolved), cluster);
  } catch (e) {
    errLog(`cloister add: ${e.message}`);
    errLog(`${clusterPath} is left as it was.`);
    return 1;
  }
  writeGeneratedFile(clusterPath, added);
  writeGeneratedFile(lockPath, lock);
  log(`cloister add: added [inputs.${opts.name}] to ${clusterPath}`);
  log(`cloister add: ${opts.name} resolved; wrote ${lockPath}`);
  return 0;
}

// Run when invoked as a script (not when imported by tests).
const invokedAsScript = startedAsScript(import.meta);
if (invokedAsScript) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`cloister add: unexpected error: ${e.message}`);
      process.exit(2);
    },
  );
}
