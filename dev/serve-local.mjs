#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/serve-local.mjs — `task serve:local`: workerd on dist/config.capnp, run
// on this host, with the address of each external service the config names
// (ADR-0075 §14).
//
// The config the image ships writes no address a placement chooses: every
// external service in it is at 127.0.0.1:0, where nothing can listen. The
// placement gives each address on workerd's command line,
// `--external-addr=<service>=<address>`. Every placement that runs the
// gateway writes one flag per connection, from cluster.toml
// (cli/lib/cluster/worker-connections.mjs, `hostFlags`), to the service named
// for the Worker and the binding (`cloister.MACHE_MCP`). A run on this host
// gives the addresses below: where each peer listens when a contributor
// starts it on this host with the command named beside it. A peer that is not
// a bundle has no placement that knows its address, and this run gives it:
// the LLO daemon, whose service is written from the llo input the same way
// (`cloister.LSP_MCP`), and the key helper, which config.capnp declares
// (`KEK_HELPER`).
//
// dev/test/serve-local.test.mjs holds the names to the external services of
// the config `task build:local` emits from this repository's config.capnp
// and cluster.toml. Both directions matter. workerd stops before it serves
// when a flag names a service its config does not define, and an external
// service with no flag stays at 127.0.0.1:0 and fails at its first dial.
//
// Arguments after `--` (`task serve:local -- …`) go to workerd after these.
// workerd takes the last `--external-addr` it is given for a service, so
// `task serve:local -- --external-addr=cloister.MACHE_MCP=127.0.0.1:9000`
// moves one peer for that run.

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { constants } from "node:os";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";

/** Where each peer of the gateway listens when it runs on this host, by the external service that reaches it. */
export const HOST_ADDRESSES = Object.freeze({
  // `mache serve --http 127.0.0.1:7532`, as cluster.toml's mache bundle runs.
  "cloister.MACHE_MCP": "127.0.0.1:7532",
  // `rsry serve --transport http --port 8383`, rosary's MCP server.
  "cloister.ROSARY_BUNDLE": "127.0.0.1:8383",
  // `wrangler dev --port 8788` in notme's worker (GETTING-STARTED.md §6b).
  "cloister.NOTME": "127.0.0.1:8788",
  // `task companion:stub` (dev/stub-companion.mjs).
  "cloister.COMPANION": "127.0.0.1:8385",
  // `leyline daemon --mcp-port 8384`, the LLO daemon (GETTING-STARTED.md §6a).
  "cloister.LSP_MCP": "127.0.0.1:8384",
  // `task helper:start`, the leyline-sign-helper (ADR-0019).
  KEK_HELPER: "127.0.0.1:8786",
});

/**
 * workerd's arguments for a run of `config` on this host.
 *
 * @param {string} config the config to serve
 * @param {Readonly<Record<string, string>>} addresses service name → address
 * @param {string[]} extra arguments given after `--`, last
 * @returns {string[]}
 */
export function serveArgs(config = "dist/config.capnp", addresses = HOST_ADDRESSES, extra = []) {
  return [
    "serve",
    config,
    "--experimental",
    ...Object.entries(addresses).map(([service, address]) => `--external-addr=${service}=${address}`),
    ...extra,
  ];
}

/**
 * The path of the workerd binary this repository depends on, for this
 * platform, as the workerd package exports it. The package is CommonJS and
 * the path is its exports' `default`; `import()` would yield the exports
 * object itself. Running the binary directly, not through a package
 * manager's wrapper, means a signal sent here reaches the process that serves.
 *
 * @returns {string}
 */
export function workerdBinary() {
  return createRequire(import.meta.url)("workerd").default;
}

async function main(argv) {
  const workerd = workerdBinary();
  const child = spawn(workerd, serveArgs(undefined, undefined, argv), { stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  child.on("error", (e) => {
    console.error(`serve:local: could not start ${workerd}: ${e.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(code ?? 128 + (constants.signals[signal] ?? 0)));
}

if (startedAsScript(import.meta.url)) await main(process.argv.slice(2));
