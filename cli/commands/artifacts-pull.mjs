// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister artifacts pull` — ADR-0026 Phase 1c (cloister-cf7a3b follow-up)
//
// The "install" half of the resolve → install → run flow. `cluster:resolve`
// fetches each input's `server.json` and pins its self-declared `oci` image
// (ADR-0038 `packages[].oci`) into `cluster.lock.toml`. This script reads
// those pinned rows and pulls the image BYTES into the local container store
// so `task cluster:up` — which emits `pull_policy: never` for reproducible,
// no-surprise-fetch boots — has everything it needs offline. A producer that
// publishes several images names each bundle's in `[[inputs.<input>.ociBundles]]`,
// and compose runs those too, so each is pulled with its input's own `oci`.
//
// Analogy: `cluster:resolve` is `npm install` writing the lockfile;
// `inputs:pull` is `npm ci` materializing exactly what the lockfile pins.
// The runtime never pulls, because the fetch already happened here,
// deliberately, against committed digests.
//
// Pull-ref precedence (mirrors emit-compose's resolveBundleImage, ADR-0038):
//
//   identifier@digest   — digest-pinned, content-addressed, reproducible
//   identifier:version  — tag-pinned (WARN: not content-addressed)
//   identifier          — registry default/latest (WARN)
//
// Runtime: $CONTAINER_CMD, else the engine `cluster up`'s compose runtime
// drives (nerdctl, podman or docker, whichever it finds first, or COMPOSE_CMD's),
// so what is pulled here is in the store `cluster up` starts from (ADR-0083 §4).
//
// Images: each input's pins, and each operator image the lock pins in
// `[[images]]` (ADR-0083 §2), pulled by its digest.
//
// Flags:
//   --print   list the images the lockfile pins; pull nothing (CI / preview).
//   --yes     approve the displayed, digest-pinned pull plan (automation).
//   --allow-unpinned
//             explicitly permit mutable tag/bare refs. Separate from --yes:
//             consent to downloading is not consent to weaker provenance.
//
// Each pull runs in a process group of its own, with no terminal for its input
// (`runInGroup`). From the first pull to the last, the command hears SIGINT,
// SIGTERM, SIGHUP and SIGQUIT, and output it can no longer write
// (`listenForStop`): the first request ends the pull that runs, starts no
// other, and says how many were pulled.
//
// Wire:
//   Exit 0 — all images pulled (or --print).
//   Exit 1 — one or more pulls failed (unpublished image / not authed).
//   Exit 2 — toolchain error (lockfile missing, no runtime, unparseable).
//   Exit 128 plus the signal's number — stopped (141 when the reader of its
//     output is gone, 1 when its output fails another way).

import { existsSync, readFileSync } from "node:fs";
import { resolve as resolvePath, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn as nodeSpawn } from "node:child_process";

import { parse as parseToml } from "smol-toml";
import { ociBundleClaims, ociImageRef, isSha256Digest, parseImageRef } from "../lib/oci-artifact.mjs";
import { engineFor } from "../lib/cluster/compose-up.mjs";
import { ClusterUsageError, resolveComposeCmd } from "./cluster.mjs";
import { createOutputContext } from "../lib/output.mjs";
import {
  isAffirmative,
  requestOperatorConsent,
} from "../lib/operator-consent.mjs";
import { listenForStop, runInGroup, stopHeard } from "../lib/child-processes.mjs";
import { startedAsScript } from "../lib/started-as-script.mjs";
import { parseFlags } from "../lib/flags.mjs";
import { helpFor } from "../help.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolvePath(HERE, "../..");

/** The lockfile the pull reads: CLOISTER_LOCKFILE's, else the checkout's. */
function lockfilePath(env) {
  return env.CLOISTER_LOCKFILE
    ? resolvePath(env.CLOISTER_LOCKFILE)
    : resolvePath(REPO_ROOT, "cluster.lock.toml");
}

/**
 * Compute the pullable image reference for one lockfile `oci` row, using
 * the ADR-0038 precedence. Returns `null` when the row is absent or names
 * no identifier (→ the caller skips + warns).
 *
 * Exported for unit tests.
 */
export function ociPullRef(oci) {
  return ociImageRef(oci);
}

/**
 * Walk a parsed lockfile document's `[inputs.*]` tables and return one row
 * per image an input pins: `{ name, ref, pinned }`, plus `bundle` for an
 * image only a multi-image producer's `[[inputs.<input>.ociBundles]]` row
 * names (read through `ociBundleClaims`, as compose reads it). An image is
 * listed once per input, however many rows name it. An input that pins no
 * image is one row with `ref` null; `pinned` is true only for digest-pinned
 * refs (content-addressed, reproducible).
 *
 * Exported for unit tests.
 */
export function collectOciRefs(lockDoc) {
  const inputs = (lockDoc && typeof lockDoc === "object" && lockDoc.inputs) || {};
  const claimed = new Map();
  for (const [bundle, { input, row }] of ociBundleClaims(lockDoc)) {
    if (!claimed.has(input)) claimed.set(input, []);
    claimed.get(input).push({ bundle, row });
  }
  return Object.entries(inputs).flatMap(([name, spec]) => {
    const oci = spec && typeof spec === "object" ? spec.oci : null;
    const rows = [];
    const own = ociPullRef(oci);
    if (own !== null) rows.push({ name, ref: own, pinned: !!(oci && typeof oci === "object" && oci.digest) });
    for (const { bundle, row } of claimed.get(name) ?? []) {
      const ref = ociPullRef(row);
      if (ref === null || rows.some((r) => r.ref === ref)) continue;
      rows.push({ name, bundle, ref, pinned: !!row.digest });
    }
    return rows.length > 0 ? rows : [{ name, ref: null, pinned: false }];
  }).concat(imageRows(lockDoc));
}

/**
 * One row per operator image the lock pins in `[[images]]` (ADR-0083 §2),
 * named by its declared reference and pulled by its digest alone: a digest
 * names one set of bytes, and the tag is not the engine's to resolve again.
 */
function imageRows(lockDoc) {
  const images = Array.isArray(lockDoc?.images) ? lockDoc.images : [];
  return images
    .filter((row) => typeof row?.ref === "string" && isSha256Digest(row.digest))
    .map(({ ref, digest }) => {
      const { registry, repository } = parseImageRef(ref);
      return { name: ref, ref: `${registry ? `${registry}/` : ""}${repository}@${digest}`, pinned: true, image: true };
    });
}

/**
 * `cloister artifacts pull`'s arguments, parsed from its declaration in
 * cli/surface.mjs (cli/lib/flags.mjs, ADR-0077 Part 3): the inputs to pull,
 * `--print`, `--yes` (`-y`) and `--allow-unpinned`. Anything else is refused
 * by name.
 */
export function parsePullArgs(argv) {
  const flags = parseFlags("artifacts pull", argv);
  return {
    printOnly: flags.print,
    yes: flags.yes,
    allowUnpinned: flags.allowUnpinned,
    inputs: flags.input,
  };
}

/** The rows of the named inputs, every image of each; an unknown name is refused. */
export function selectOciRefs(rows, inputNames = []) {
  if (inputNames.length === 0) return rows;
  const requested = new Set(inputNames);
  const unknown = [...requested].filter((name) => !rows.some((row) => row.name === name));
  if (unknown.length > 0) {
    throw new Error(`unknown input selection: ${unknown.join(", ")}`);
  }
  return rows.filter((row) => requested.has(row.name));
}

export function validatePullSafety(rows, { allowUnpinned }) {
  const mutable = rows.filter((row) => row.ref && !row.pinned);
  if (mutable.length === 0 || allowUnpinned) return;
  const details = mutable.map((row) => `${row.name} → ${row.ref}`).join(", ");
  throw new Error(
    `refusing ${mutable.length} mutable artifact reference(s): ${details}. ` +
    `Resolve immutable digests first, or pass --allow-unpinned to accept this supply-chain downgrade.`,
  );
}

export { isAffirmative };

/**
 * The engine whose store `cluster up` starts from, by the rule `cluster up`
 * uses: CONTAINER_CMD when set, otherwise the engine its compose runtime
 * drives. A different order here filled one store while `cluster up` read
 * another, on any machine with two engines. Null when there is none.
 *
 * Exported for unit tests.
 */
export function detectRuntime(env = process.env, deps = {}) {
  if (env.CONTAINER_CMD) return env.CONTAINER_CMD;
  try {
    return engineFor(resolveComposeCmd({ ...deps, env }), env);
  } catch (error) {
    if (error instanceof ClusterUsageError) return null;
    throw error;
  }
}

function printPlan(rows, log, style) {
  log(style.bold("Artifacts requested by cluster.lock.toml:"));
  for (const row of rows) {
    const trust = row.pinned
      ? style.green("digest-pinned")
      : style.yellow("MUTABLE / UNPINNED");
    const label = row.bundle ? `${row.name} (bundle ${row.bundle})` : row.name;
    log(`  ${style.cyan(label)} → ${row.ref}  ${trust}`);
  }
}

async function askForConsent(rows, input, output, style) {
  return requestOperatorConsent({
    input,
    output,
    prompt:
      `Download ${rows.length} artifact${rows.length === 1 ? "" : "s"}? ` +
      `${style.dim("[y/N]")} `,
    nonInteractiveMessage:
      "refusing to download without confirmation on a non-interactive terminal; " +
      "review with --print, then pass --yes",
  });
}

/**
 * `cloister artifacts pull`. `io` gives where it writes and reads (`log`,
 * `warn`, `error`, `style`, `input`, `output`) and the environment it reads
 * and runs each pull in (`env`, the process's), and stands in, in a test, for
 * what starts a pull (`spawn`, node:child_process's) and what it hears a stop
 * on (`signals`, the process; `streams`, its output and standard error).
 *
 * @param {string[]} [argv]
 * @param {object} [io]
 * @returns {Promise<number>} the command's status (the header's "Wire")
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const log = io.log ?? ((line) => console.log(line));
  const warn = io.warn ?? ((line) => console.warn(line));
  const error = io.error ?? ((line) => console.error(line));
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const style = io.style ?? createOutputContext({ stdout: output }).style;

  // Help is the declaration's (cli/help.mjs), however main is reached.
  const help = helpFor(["artifacts", "pull", ...argv]);
  if (help !== undefined) {
    log(help);
    return 0;
  }
  let opts;
  try {
    opts = parsePullArgs(argv);
  } catch (e) {
    error(`pull-inputs: ${e.message}`);
    return 2;
  }

  const env = io.env ?? process.env;
  const lockfile = lockfilePath(env);
  if (!existsSync(lockfile)) {
    error(
      `pull-inputs: lockfile not found at ${lockfile} — run \`cloister cluster resolve\` first`,
    );
    return 2;
  }

  let doc;
  try {
    doc = parseToml(readFileSync(lockfile, "utf8"));
  } catch (e) {
    error(`pull-inputs: failed to parse ${lockfile}: ${e.message}`);
    return 2;
  }

  let rows;
  try {
    rows = selectOciRefs(collectOciRefs(doc), opts.inputs);
  } catch (e) {
    error(`pull-inputs: ${e.message}`);
    return 2;
  }
  const withImage = rows.filter((r) => r.ref);
  const noImage = rows.filter((r) => !r.ref);

  for (const r of noImage) {
    warn(
      `pull-inputs: input "${r.name}" has no oci image in the lockfile — skipping ` +
      `(add packages[].oci to its server.json, ADR-0038)`,
    );
  }

  if (withImage.length === 0) {
    log("pull-inputs: no oci images pinned in the lockfile — nothing to pull");
    return 0;
  }

  printPlan(withImage, log, style);
  if (opts.printOnly) {
    log("pull-inputs: --print — download skipped");
    return 0;
  }

  try {
    validatePullSafety(withImage, opts);
  } catch (e) {
    error(style.red(`pull-inputs: ${e.message}`));
    return 2;
  }

  if (opts.allowUnpinned && withImage.some((row) => !row.pinned)) {
    warn(style.yellow.bold(
      "pull-inputs: WARNING — proceeding with mutable artifact references by explicit operator request",
    ));
  }

  if (!opts.yes) {
    let approved;
    try {
      approved = await askForConsent(withImage, input, output, style);
    } catch (e) {
      error(`pull-inputs: ${e.message}`);
      return 2;
    }
    if (!approved) {
      log("pull-inputs: cancelled; downloaded nothing");
      return 0;
    }
  }

  const cmd = detectRuntime(env);
  if (!cmd) {
    error(
      "pull-inputs: no container runtime found (need docker, nerdctl, or podman; " +
      "set CONTAINER_CMD to override)",
    );
    return 2;
  }

  const spawn = io.spawn ?? nodeSpawn;
  const failures = [];
  let pulled = 0;
  const listening = listenForStop({
    signals: io.signals ?? process,
    streams: io.streams ?? [output, process.stderr],
    onStop: (stop) => error(`pull-inputs: ${stopHeard(stop)}: stopping the pull`),
    onSignalAgain: (signal, count) =>
      error(`pull-inputs: ${count === 1 ? signal : `${signal} again`}: still stopping the pull`),
  });
  const stop = listening.signal;
  try {
    for (const r of withImage) {
      if (!r.pinned) {
        warn(
          `pull-inputs: ${r.name} → ${r.ref} is tag-pinned (not content-addressed) — ` +
          `ask the maintainer to add a "digest" to packages[].oci for a reproducible pin`,
        );
      }
      log(`pull-inputs: ${cmd} pull ${r.ref}`);
      let res;
      try {
        res = await runInGroup(cmd, ["pull", r.ref], { spawn, env, stdout: "inherit", stop });
      } catch (e) {
        if (stop.aborted) throw stop.reason;
        error(`pull-inputs: could not start ${cmd}: ${e.message}`);
        failures.push(r);
        continue;
      }
      if (res.status === 0) pulled += 1;
      else failures.push(r);
    }
    stop.throwIfAborted();
  } catch (e) {
    if (!stop.aborted) throw e;
    error(
      `pull-inputs: stopped; pulled ${pulled} of ${withImage.length} image(s)` +
      (failures.length > 0 ? `, and ${failures.length} failed: ${failures.map((f) => f.ref).join(", ")}` : ""),
    );
    return /** @type {import("../lib/child-processes.mjs").StopRequested} */ (stop.reason).exitCode;
  } finally {
    listening.release();
  }

  if (failures.length > 0) {
    error(
      `\npull-inputs: ${failures.length} image(s) failed to pull: ` +
      `${failures.map((f) => f.ref).join(", ")}`,
    );
    error("  (is the image published to its registry, and are you authenticated?)");
    return 1;
  }

  log(
    `\npull-inputs: pulled ${withImage.length} image(s) — ` +
    `\`cloister cluster up\` (pull_policy: never) can now boot offline.`,
  );
  return 0;
}

const invokedAsScript = startedAsScript(import.meta);
if (invokedAsScript) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`pull-inputs: unexpected error: ${e.message}`);
      process.exit(2);
    },
  );
}
