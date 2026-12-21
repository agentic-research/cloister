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

import { readdirSync, readFileSync, lstatSync } from "node:fs";
import { resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";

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

// Directories that are not repo source: build output, deps, and the libkrun
// spike's VM rootfs (which contains dangling symlinks — `stat` on those throws
// ENOENT, so the walk uses `lstat` and never follows a link out of the tree).
const SKIP_DIRS = new Set(["node_modules", ".git", "target", "dist", "rootfs", ".task", "workspace"]);

/** Every cluster.toml in the tree (repo root + recipes/). */
function listClusterTomls(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir); } catch { return out; }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue;
    const abs = resolve(dir, name);
    let st;
    // lstat, not stat: a broken symlink must not abort the whole walk, and a
    // symlinked directory must not be recursed into.
    try { st = lstatSync(abs); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) listClusterTomls(abs, out);
    else if (name === "cluster.toml") out.push(abs);
  }
  return out;
}

/** Walk the committed cluster.toml surface and collect violations. */
export function collectDevEscapes(rootDir = REPO_ROOT) {
  const violations = [];
  for (const abs of listClusterTomls(rootDir)) {
    const rel = relative(rootDir, abs).split("\\").join("/");
    violations.push(...findDevEscapes(rel, readFileSync(abs, "utf8")));
  }
  return violations;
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
    console.error("  local uncommitted overlay. See manifest/cluster.capnp `from @4` + ADR-0026.");
    process.exit(1);
  }
  console.log("lint-dev-escape: OK — no committed [inputs.*] dev-escape overrides.");
}
