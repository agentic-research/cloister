// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where a Worker listens whose config is another repository's (ADR-0078 §5,
// amended 2026-12-26).
//
// `wrangler dev` listens where its config's `[dev]` says: `ip` for the Worker
// and `inspector_ip` for its debugger. With neither, both listen on this
// machine's loopback, and no config this repository tracks moves either
// (lint/test/server-addresses.test.mjs). Another repository's may, to serve its
// Worker from a container for instance. So a launcher that starts one says where
// it listens, by flags wrangler reads before the config: a run, each companion
// Worker (cli/lib/harness/launch.mjs), and the cluster launcher, each Worker it
// runs (dev/cluster-dev.mjs). cli/test/harness/run-wrangler.test.mjs holds the
// pinned wrangler to that.

/** Where each launcher asks a Worker it starts. */
const LOOPBACK = "127.0.0.1";

/**
 * The flags that have `wrangler dev` listen at 127.0.0.1 alone, whatever its
 * config says.
 *
 * `--inspector-ip` came in wrangler 4.61.0, with the config's `inspector_ip`.
 * One before it has its debugger listen at 127.0.0.1, and ends at a flag it does
 * not know, so it is given `--ip` alone. So is a program named in wrangler's
 * place, whose version nothing here reads.
 *
 * @param {string} [version]  the wrangler's, as `wranglerBin` reads it
 * @returns {string[]}
 */
export function listenArgs(version = "") {
  const [major, minor] = version.split(".").map(Number);
  const takesInspectorIp = major > 4 || (major === 4 && minor >= 61);
  return ["--ip", LOOPBACK, ...(takesInspectorIp ? ["--inspector-ip", LOOPBACK] : [])];
}
