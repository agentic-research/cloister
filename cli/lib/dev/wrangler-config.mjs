// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The config each wrangler cloister starts reads (ADR-0042, amended
// 2026-12-24). cloister names it to wrangler, with `--config`: a run's
// gateway and each companion Worker (cli/lib/harness/launch.mjs, ./router.mjs,
// which `cloister dev serve` runs too), `task cluster:dev`
// (dev/cluster-dev.mjs), the image's build (gen/emit-workerd-code.mjs),
// `task build`, the smoke (dev/e2e-smoke.sh) and the cold-start bench.
//
// ── Why the config is named, not found ─────────────────────────────────────
//
// Named none, wrangler finds its config from the directory it runs in
// (`findWranglerConfig`, wrangler 4.177): it looks for `wrangler.json` there
// and in each directory above it, up to the root, then for `wrangler.jsonc`
// the same way, then for `wrangler.toml`, and reads the first file it finds.
// It looks upward, too, for a file a build writes to send it elsewhere,
// `.wrangler/deploy/config.json`, and reads the config that file names. So
// the Worker a wrangler serves would depend on the directories above the one
// it runs in: in a directory that holds no config it reads one from a
// directory above, and a `wrangler.json` in any directory above wins over the
// directory's own `wrangler.toml`. Named a config, it reads that file and
// looks for no other. cli/test/dev/wrangler-config.test.mjs holds that
// reading to the pinned wrangler.

import { statSync as nodeStatSync } from "node:fs";
import { join, resolve } from "node:path";

/** The files wrangler reads as its config, in the order it looks for them. */
export const WRANGLER_CONFIG_NAMES = Object.freeze(["wrangler.json", "wrangler.jsonc", "wrangler.toml"]);

/**
 * The config of the checkout's Worker: the `wrangler.toml` the repository
 * tracks, which its rails read (`lint:binding-parity`, `lint:no-dev-mode`,
 * the metrics and secrets tests).
 *
 * @param {string} root  the checkout
 */
export function checkoutWranglerConfig(root) {
  return resolve(root, "wrangler.toml");
}

/**
 * The config wrangler reads in `dir` alone: the first of its names
 * (`WRANGLER_CONFIG_NAMES`, in its order) that is a file there, and none from
 * a directory above it.
 *
 * @param {string} dir
 * @param {{statSync?: typeof nodeStatSync}} [io]
 * @returns {string | null}  its absolute path; null when `dir` holds none
 * @throws when a name cannot be read for a reason other than its absence
 */
export function wranglerConfigIn(dir, { statSync = nodeStatSync } = {}) {
  for (const name of WRANGLER_CONFIG_NAMES) {
    const path = join(resolve(dir), name);
    // As wrangler reads a name: a file is a config, and a directory is not.
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path;
  }
  return null;
}
