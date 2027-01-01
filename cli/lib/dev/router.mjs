// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawn as nodeSpawn } from "node:child_process";
import { existsSync as nodeExistsSync } from "node:fs";
import { resolve } from "node:path";

import { assertConfigSourcesSafe as defaultAssertConfigSourcesSafe } from "./config-sources.mjs";
import { wranglerBin as defaultWranglerBin } from "./wrangler-bin.mjs";
import { checkoutWranglerConfig } from "./wrangler-config.mjs";
import { ENV_FILE_SETTINGS, envFileArgs } from "./wrangler-env-files.mjs";
import { explorerSettings } from "./wrangler-explorer.mjs";

export class LocalDevError extends Error {}

/**
 * The port the local router serves at, which a run's health check and shim
 * reach it at. Its wrangler is named it: named none, wrangler serves at another
 * free port when this one is taken, and what holds this one answers instead
 * (ADR-0042, amended 2026-12-24).
 */
export const ROUTER_PORT = 8787;

/**
 * Start the local Worker router directly; Taskfile is only an optional alias.
 *
 * It runs the checkout's wrangler, `wrangler dev`, by its own bin with the
 * Node that runs this, and no package manager (./wrangler-bin.mjs), named
 * the checkout's `wrangler.toml`, so it reads no config from a directory
 * above (./wrangler-config.mjs), and its port, so it serves there or ends.
 * wrangler binds the checkout's `.env.local`, then each of `envFiles`, a later file's
 * value over an earlier one's, and no other file (./wrangler-env-files.mjs).
 * It is given `env`, the settings that it bind those files alone, and the one
 * that its port answer as the Worker alone, unless `env` says otherwise
 * (./wrangler-explorer.mjs): a run gives the environment it states for each
 * `wrangler dev` it starts (`wranglerEnvironment`,
 * cli/lib/harness/environment.mjs), and `cloister dev serve` the operator's.
 *
 * @param {{root?:string, env?:Record<string,string|undefined>, spawn?:Function,
 *          existsSync?:(path:string)=>boolean, assertConfigSourcesSafe?:Function,
 *          envFiles?:string[],
 *          wranglerBin?:(dir:string)=>import("./wrangler-bin.mjs").InstalledWrangler|null}} [options]
 *          `envFiles` are absolute
 */
export function startLocalRouter({
  root,
  env = process.env,
  spawn = nodeSpawn,
  existsSync = nodeExistsSync,
  assertConfigSourcesSafe = defaultAssertConfigSourcesSafe,
  envFiles = [],
  wranglerBin = defaultWranglerBin,
} = {}) {
  if (!root) throw new LocalDevError("a Cloister checkout directory is required");
  const checkout = resolve(root);
  const localEnv = resolve(checkout, ".env.local");
  if (!existsSync(localEnv)) {
    throw new LocalDevError(
      ".env.local is missing.\nRun: cloister dev bootstrap",
    );
  }
  assertConfigSourcesSafe(checkout);
  const wrangler = wranglerBin(checkout);
  if (wrangler === null) {
    throw new LocalDevError(`wrangler is not installed in ${checkout}.\nRun: cloister install`);
  }
  return spawn(process.execPath, [
    wrangler.bin, "dev", "--config", checkoutWranglerConfig(checkout), "--port", String(ROUTER_PORT),
    ...envFileArgs([localEnv, ...envFiles], { existsSync }),
  ], {
    cwd: checkout,
    stdio: "inherit",
    detached: true,
    env: { ...env, ...explorerSettings(env), ...ENV_FILE_SETTINGS },
  });
}
