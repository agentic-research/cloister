// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The worker tests' pool, the Wrangler config it runs on, and what its process
// reads from its environment (vitest.config.ts, vitest.bench.config.ts).
//
// The pool hands wrangler a config's path and nothing more: it names no file
// for wrangler to bind, since a config's path and an environment's name are
// all its `wrangler` option takes. Named no file, wrangler binds `.dev.vars`
// beside the config, or else `.env` and `.env.local` there, each over the
// config's `[vars]`, and the variables of its own process too when
// CLOUDFLARE_INCLUDE_PROCESS_ENV says so (wrangler 4, `getVarsForDev`). So the
// pool is given the checkout's `wrangler.toml` linked into a directory made
// for this process, which holds nothing else and is removed when the process
// exits, and wrangler is told to read no `.env` file: the test Worker is bound
// the config's `[vars]` and what vitest.config.ts declares over them, and no
// file kept beside the config or variable the shell sets.
//
// The rest of what the pool's process would take from the shell is set too.
// Miniflare gives a Worker's requests a `Request.cf` it fetches from
// Cloudflare and keeps in the checkout (`node_modules/.mf`) where the shell
// sets NODE_ENV to anything but `test`, which vitest sets only where the shell
// sets none, and one it reads from, or fetches into, a file the shell names
// (CLOUDFLARE_CF_FETCH_PATH), whatever NODE_ENV says. And wrangler writes a
// debug log under the home in any process it does not take for a test's
// (`shouldLogToDisk` looks for a `vitest` global, which vitest's main
// process, where the pool runs wrangler, does not have), so each run of the
// worker tests left one there. And Miniflare starts workerd with its own
// environment, where workerd reads the address of a collector and sends it
// what each Worker does and logs.
//
// wrangler reads each setting when it uses it, and logs from the moment its
// module starts (a proxy the shell names, say, is a warning), and the pool
// imports wrangler. So the pool is imported here, once the settings are set,
// and a config takes the pool from here: one that imports the pool itself
// imports it before its own code runs, wherever the import is written.
//
// dev/test/worker-test-config.test.mjs holds each to wrangler's,
// Miniflare's and workerd's own readers.

import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The checkout's Wrangler config, which the worker tests run on. */
const CHECKOUT_CONFIG = resolve(dirname(fileURLToPath(import.meta.url)), "..", "wrangler.toml");

/** What the pool's process reads from its environment, set over the shell's. */
export const WORKER_TEST_SETTINGS = Object.freeze({
  // wrangler reads no `.env` file, and so binds no variable of the process.
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
  // Miniflare gives `Request.cf` its own placeholder, fetched from nowhere.
  CLOUDFLARE_CF_FETCH_ENABLED: "false",
  // wrangler writes no debug log under the home.
  WRANGLER_WRITE_LOGS: "false",
  // workerd sends its traces nowhere: it reads an empty address as none.
  OTEL_EXPORTER_OTLP_ENDPOINT: "",
});

/**
 * Set WORKER_TEST_SETTINGS in this process's environment, then import the
 * pool, and return its plugin and runner, with the path the pool reads the
 * Wrangler config at: the checkout's, linked into a directory made for this
 * process, where it is alone, and removed when the process exits.
 *
 * @returns {Promise<{
 *   configPath: string,
 *   cloudflarePool: typeof import("@cloudflare/vitest-plugin").cloudflarePool,
 *   cloudflareTest: typeof import("@cloudflare/vitest-plugin").cloudflareTest,
 * }>}
 */
export async function workerTestPool() {
  Object.assign(process.env, WORKER_TEST_SETTINGS);
  const dir = mkdtempSync(join(tmpdir(), "cloister-worker-tests-"));
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, "wrangler.toml");
  symlinkSync(CHECKOUT_CONFIG, configPath);
  const { cloudflarePool, cloudflareTest } = await import("@cloudflare/vitest-plugin");
  return { configPath, cloudflarePool, cloudflareTest };
}
