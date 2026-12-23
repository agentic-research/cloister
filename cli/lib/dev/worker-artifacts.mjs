// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Worker statically imports wasm modules. wrangler bundles them at start, so
// a missing file is not a degraded run — wrangler dies at bundle time and the
// run never binds :8787 (cloister-1b92fa).
//
// Only `task test` / `task lint` used to produce them. Every CLI path a user is
// told to follow — install, runtime install, dev serve, run — skipped that, so
// the documented path worked only on a machine where a developer had already
// run the test gate. This module is the one place that provides them, and
// `cli/test/dev/worker-artifacts.test.mjs` asserts that every `.wasm` import
// under src/ is one of WORKER_WASM, so a new import cannot repeat the gap.

import { spawn as nodeSpawn } from "node:child_process";
import { existsSync as nodeExistsSync } from "node:fs";
import { resolve } from "node:path";

import { runInGroup } from "../child-processes.mjs";
import { ensureWasm as fetchPinnedWasm } from "../runtime/llo-release.mjs";
import { LocalDevError } from "./router.mjs";

/** @typedef {{path: string, source: "llo", name: string} | {path: string, source: "cargo", pkg: string}} WorkerWasm */

/**
 * LLO's BLAKE3, the module the gateway hashes with (src/wire/cas-hash.ts). A
 * confined run hashes its confinement manifest with it too, so the digest its
 * certificates commit to is the one the gateway reads
 * (cli/lib/harness/dev-authority.mjs).
 *
 * @type {WorkerWasm}
 */
export const CAS_WASM = {
  path: "rs/target/wasm32-unknown-unknown/release/cloister_cas.wasm",
  source: "cargo",
  pkg: "cloister-cas",
};

/**
 * Every wasm module the Worker imports, by the path src/ imports it from.
 *
 * `llo`: LLO's published release asset, digest-pinned in
 *   schema-bridge.lock.json and fetched (verify-every-run, fail closed) —
 *   cloister-dbe9c3.
 * `cargo`: still built here, until LLO's cas-ffi asset carries the exports
 *   cloister-cas adds (ley-line-open-dbacd2).
 *
 * @type {ReadonlyArray<WorkerWasm>}
 */
export const WORKER_WASM = [
  { path: "rs/target/llo-wasm/leyline_sign.wasm", source: "llo", name: "leyline_sign.wasm" },
  CAS_WASM,
];

/**
 * Make every module in WORKER_WASM present and current before wrangler starts,
 * or the ones `modules` names: a run that starts no Worker but hashes its
 * confinement manifest asks for CAS_WASM alone.
 *
 * The LLO asset goes through ensureWasm, which re-verifies its digest on every
 * call, so a file from another pin is replaced, never trusted. The cargo module
 * is ALWAYS handed to cargo rather than skipped when present: cargo's own
 * freshness check makes a warm build a no-op, while "skip if it exists" would
 * serve a module built from an older pin after a bump.
 *
 * cargo runs in a process group of its own, and `stop` stops it, with every
 * rustc it started, as it stops the download (./child-processes.mjs): a stop
 * ends the build at once, not when the build ends. The caller hears the stop.
 *
 * @param {{root: string, env?: Record<string, string|undefined>,
 *          spawn?: Function, existsSync?: (p: string) => boolean,
 *          ensureWasm?: (name: string, options: {signal?: AbortSignal}) => Promise<string>,
 *          log?: (m: string) => void, stop?: AbortSignal,
 *          modules?: ReadonlyArray<WorkerWasm>}} options
 * @throws the stop's reason when `stop` is aborted
 */
export async function ensureWorkerArtifacts({
  root,
  env = process.env,
  spawn = nodeSpawn,
  existsSync = nodeExistsSync,
  ensureWasm,
  log = (m) => process.stderr.write(`${m}\n`),
  stop,
  modules = WORKER_WASM,
}) {
  if (!root) throw new LocalDevError("a Cloister checkout directory is required");
  const checkout = resolve(root);
  const fetchWasm = ensureWasm ?? ((name, options) => fetchPinnedWasm(name, { root: checkout, ...options }));

  for (const m of modules) {
    stop?.throwIfAborted();
    if (m.source === "llo") {
      try {
        await fetchWasm(m.name, { signal: stop });
      } catch (e) {
        stop?.throwIfAborted();
        throw new LocalDevError(
          `could not provide ${m.path}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      continue;
    }

    if (!existsSync(resolve(checkout, m.path))) {
      log(`cloister — building ${m.path} (first run in this checkout)`);
    }
    /** Why cargo did not build the module, or "" when it did. */
    let failure = "";
    try {
      const r = await runInGroup(
        "cargo",
        ["build", "--release", "--target", "wasm32-unknown-unknown", "-p", m.pkg],
        {
          spawn,
          cwd: resolve(checkout, "rs"),
          // Same as rs/Taskfile.yml: a machine-global wrapper (sccache) is not a
          // dependency of this build.
          env: { ...env, RUSTC_WRAPPER: "" },
          stop,
        },
      );
      if (r.status !== 0) failure = r.signal ? `ended by ${r.signal}` : `exit ${r.status}`;
    } catch (e) {
      stop?.throwIfAborted();
      failure = e instanceof Error ? e.message : String(e);
    }
    if (failure) {
      throw new LocalDevError(
        `building ${m.path} failed (cargo ${failure}).\n` +
        `  The Worker imports it, so wrangler cannot start without it.\n` +
        `  Needs Rust with the wasm32 target: rustup target add wasm32-unknown-unknown`,
      );
    }
    if (!existsSync(resolve(checkout, m.path))) {
      throw new LocalDevError(`cargo succeeded but ${m.path} does not exist`);
    }
  }
}
