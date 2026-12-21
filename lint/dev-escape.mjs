// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:dev-escape — enforce the ADR-0026 rule that `manifest/cluster.capnp`
// already states in prose but nothing checked:
//
//   "Optional: dev-loop override pointing at a local checkout.
//    Format: file:///abs/path. CI rejects manifests with non-empty `from`
//    (per ADR-0026 §'Why filesystem from = ... is the dev-loop escape only')."
//
// The rule was documented and unenforced, so it drifted:
// `recipes/rosary-dev/cluster.toml` shipped
// `from = "file:///Users/<author>/remotes/art/ley-line-open/server.json"` — an
// absolute path from one machine, committed into a RECIPE that other people
// scaffold from via `task init --recipe`. It resolves for exactly one person on
// exactly one machine, and it leaks that machine's layout into the repo.
//
// `from` is the dev-loop escape hatch: it wins over `ref` (see
// cli/lib/cluster/resolve-inputs.mjs), so a committed `from` silently overrides the
// durable, content-addressed `ref` for everyone who checks the tree out. That is
// the same class as the empty-value footguns from cloister-21e42e: a value whose
// presence quietly changes resolution, with no signal.
//
// IMPORTANT — `from` is overloaded in cluster.toml, and a naive check is wrong:
//
//   [[connections]]
//   from = "cloister-router"        ← a BUNDLE NAME. Legitimate.
//
//   [inputs.llo]
//   from = "file:///abs/path"       ← the ADR-0026 dev escape. Never committed.
//
// So this rail reads the `from` of an input only, and reads it with smol-toml's
// parser. It was a line scan of `[inputs.*]` sections, which missed the same
// `from` written as a dotted key (`llo.from = ...` under `[inputs]`) or in an
// inline table (`llo = { from = ... }`), both of which every TOML reader,
// cloister's own included, reads as the input's `from`.
//
// It reads every cluster.toml git tracks, wherever it is, and no other
// (lint/lib/tracked-files.mjs): a cluster.toml git does not track is an
// operator's own, which may hold a `from`, and nobody who checks the tree out
// reads it.

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { trackedFiles } from "./lib/tracked-files.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");

/**
 * Find committed dev-escape violations in one cluster.toml's text: a non-empty
 * `from` on an input, however the TOML writes it. Pure — exported for tests.
 * `rel` is the repo-relative POSIX path (for messages), and each violation
 * names its input.
 */
export function findDevEscapes(rel, text) {
  const violations = [];
  for (const [input, spec] of Object.entries(parse(text).inputs ?? {})) {
    const value = spec?.from;
    if (value !== undefined && value !== "") violations.push({ rel, input, value });
  }
  return violations;
}

/** Every cluster.toml git tracks, at the root and beneath it, relative to `root`. */
export function clusterTomls(root = REPO_ROOT) {
  return trackedFiles(root, "cluster.toml", "*/cluster.toml");
}

/** Read the committed cluster.toml surface and collect violations. */
export function collectDevEscapes(rootDir = REPO_ROOT) {
  return clusterTomls(rootDir).flatMap((rel) => findDevEscapes(rel, readFileSync(resolve(rootDir, rel), "utf8")));
}

// ── CLI ──
if (startedAsScript(import.meta)) {
  const violations = collectDevEscapes();
  if (violations.length > 0) {
    console.error("lint-dev-escape: FAIL — a committed cluster.toml carries an [inputs.*] `from` dev-escape (ADR-0026):");
    for (const v of violations) {
      console.error(`  ✘ ${v.rel}  [inputs.${v.input}] from = ${JSON.stringify(v.value)}`);
    }
    console.error("\n  `from` is the dev-loop escape hatch and WINS over `ref`, so committing it");
    console.error("  silently overrides the durable content-addressed ref for everyone who checks");
    console.error("  the tree out — and an absolute path resolves on exactly one machine.");
    console.error("  Fix: delete the `from` key (the `ref` already resolves), or keep it in a");
    console.error("  cluster.toml git does not track. See manifest/cluster.capnp `from @4` + ADR-0026.");
    process.exit(1);
  }
  console.log("lint-dev-escape: OK — no committed [inputs.*] dev-escape overrides.");
}
