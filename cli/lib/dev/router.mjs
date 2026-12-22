// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawn as nodeSpawn } from "node:child_process";
import { existsSync as nodeExistsSync } from "node:fs";
import { resolve } from "node:path";

import { assertConfigSourcesSafe as defaultAssertConfigSourcesSafe } from "./config-sources.mjs";
import { ENV_FILE_SETTINGS, envFileArgs } from "./wrangler-env-files.mjs";

export class LocalDevError extends Error {}

/**
 * Start the local Worker router directly; Taskfile is only an optional alias.
 *
 * wrangler dev binds the checkout's `.env.local`, then each of `envFiles`, a
 * later file's value over an earlier one's, and no other file
 * (./wrangler-env-files.mjs).
 *
 * @param {{root?:string, env?:Record<string,string|undefined>, spawn?:Function,
 *          existsSync?:(path:string)=>boolean, assertConfigSourcesSafe?:Function,
 *          envFiles?:string[]}} [options]  `envFiles` are absolute
 */
export function startLocalRouter({
  root,
  env = process.env,
  spawn = nodeSpawn,
  existsSync = nodeExistsSync,
  assertConfigSourcesSafe = defaultAssertConfigSourcesSafe,
  envFiles = [],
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
  return spawn("pnpm", ["exec", "wrangler", "dev", ...envFileArgs([localEnv, ...envFiles])], {
    cwd: checkout,
    stdio: "inherit",
    detached: true,
    env: { ...env, ...ENV_FILE_SETTINGS },
  });
}
