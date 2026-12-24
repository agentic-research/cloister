// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The wrangler a directory runs (ADR-0042, amended 2026-12-23). cloister runs
// wrangler's own bin with the Node that runs cloister, so no package
// manager's wrapper starts between them: pnpm reads settings of its own from
// the environment, and may fetch another release of itself before it runs a
// command. A run starts each `wrangler dev` so (cli/lib/harness/launch.mjs,
// ./router.mjs), the cluster launcher each Worker's (dev/cluster-dev.mjs), and
// the image's build its wrangler (gen/emit-workerd-code.mjs).

import { existsSync as nodeExistsSync, readFileSync as nodeReadFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * @typedef {object} InstalledWrangler
 * @property {string} bin      the script the package names as its `wrangler` command
 * @property {string} version  the package's version
 */

/**
 * The wrangler installed for `dir`: the package in the nearest `node_modules`
 * at `dir` or above it, looked for as Node looks for a package imported there
 * (NODE_MODULES_PATHS, which looks in no `node_modules` inside another), and
 * the script its manifest names as the `wrangler` command (`bin`), which a
 * package manager links as `node_modules/.bin/wrangler`.
 *
 * Node's resolver looks in its global folders as well, and in each directory
 * NODE_PATH names, which the environment of the process resolving it decides:
 * this looks in neither, so the wrangler a directory runs is the one installed
 * for it.
 *
 * @param {string} dir
 * @param {{existsSync?: (path: string) => boolean,
 *   readFileSync?: (path: string, encoding: "utf8") => string}} [io]
 * @returns {InstalledWrangler | null}  null when no wrangler is installed for `dir`
 * @throws when the installed package's manifest names no `wrangler` command
 */
export function wranglerBin(dir, { existsSync = nodeExistsSync, readFileSync = nodeReadFileSync } = {}) {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (basename(at) !== "node_modules") {
      const manifestPath = join(at, "node_modules", "wrangler", "package.json");
      if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        const bin = typeof manifest?.bin === "string" ? manifest.bin : manifest?.bin?.wrangler;
        if (typeof bin !== "string" || bin === "") {
          throw new Error(`${manifestPath} names no wrangler command: its "bin" has no "wrangler"`);
        }
        return { bin: resolve(dirname(manifestPath), bin), version: String(manifest.version) };
      }
    }
    if (dirname(at) === at) return null;
  }
}
