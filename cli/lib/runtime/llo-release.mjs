// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ley-line-open's release assets, by the digest a checkout pins.
//
// `schema-bridge.lock.json`, at a checkout's root, names one LLO release and a
// sha256 for each asset cloister takes from it: the schema-bridge generators,
// the engine, the wasm32 modules the Worker imports, and the microVM worker.
// The CLI fetches two of them, so this is the CLI's: `cloister runtime install`
// takes the microVM worker and `cloister dev wasm` the Worker's module. The
// repository's own tasks reach it through `gen/fetch-schema-bridge.mjs`, the
// script that prints a verified generator's path.
//
// ── Why the digest, not the tag ───────────────────────────────────────────
//
// A tag is mutable and a release asset can be replaced under a stable name.
// What a replaced generator writes looks plausible either way, so the failure
// is silent, the same shape as an OCI tag that moves. The lock pins a digest
// per asset and every function here fails closed on a mismatch.
//
// The release also ships SHA256SUMS, which is deliberately NOT trusted here:
// it arrives from the same place as the asset, so a compromised release
// supplies both. It is a convenience for people, not a trust root.
//
// ── Caching ──────────────────────────────────────────────────────────────
//
// An asset is downloaded once into the checkout's `rs/target/`, and verified
// by digest on every call: a cached file that no longer matches is fetched
// again, never trusted. A warm cache needs no network, which keeps
// `task lint` able to run offline after a first fetch.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, join, resolve } from "node:path";

/** The file at a checkout's root that pins the release and each asset's digest. */
export const LOCK_FILE = "schema-bridge.lock.json";

/**
 * What the lock holds, as this module reads it.
 *
 * @typedef {object} ReleaseLock
 * @property {string} repo the GitHub repository that publishes the release
 * @property {string} version the release's tag
 * @property {Record<string, Record<string, string>>} [binaries] a binary's sha256, by its name and then its target
 * @property {Record<string, string>} [wasm] a wasm32 module's sha256, by its name
 */

/**
 * The checkout a call names, or a refusal: a function here reads the pins of
 * one and caches in it.
 *
 * @param {string} root
 * @returns {string} its absolute path
 */
function checkout(root) {
  if (typeof root !== "string" || root === "") {
    throw new Error("schema-bridge: a checkout directory is required, to read its schema-bridge.lock.json");
  }
  return resolve(root);
}

/**
 * The suffix of a release asset built for a host, e.g. "darwin-arm64".
 *
 * @param {string} [p] the platform, as Node names it
 * @param {string} [a] the architecture, as Node names it
 * @returns {string}
 */
export function assetTarget(p = platform(), a = arch()) {
  const os = p === "darwin" ? "darwin" : p === "linux" ? "linux" : null;
  const cpu = a === "x64" ? "amd64" : a === "arm64" ? "arm64" : null;
  if (!os || !cpu) {
    throw new Error(
      `schema-bridge: no published binary for ${p}/${a}. Published targets are ` +
      `darwin|linux × amd64|arm64. Build from source against the pinned rev if you ` +
      `need another host, and say so — silently falling back to a source build is how ` +
      `the stale-generator bug happened.`,
    );
  }
  return `${os}-${cpu}`;
}

/**
 * The pins of the checkout at `root`.
 *
 * @param {string} root
 * @returns {ReleaseLock}
 */
export function readLock(root) {
  return JSON.parse(readFileSync(join(checkout(root), LOCK_FILE), "utf8"));
}

/**
 * @param {string | Uint8Array} bytes
 * @returns {string} their sha256, in hex
 */
export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * A verified binary of the pinned release, downloaded only when the checkout's
 * cache is cold or stale.
 *
 * @param {string} name
 * @param {{root: string, lock?: ReleaseLock, target?: string, fetchImpl?: typeof fetch,
 *          signal?: AbortSignal}} options
 *   `root` is the checkout whose pins are read and whose cache is used, and
 *   `signal` ends the download when it is aborted
 * @returns {Promise<string>} absolute path
 */
export async function ensureBinary(name, options) {
  const root = checkout(options?.root);
  const { lock = readLock(root), target = assetTarget(), fetchImpl = fetch, signal } = options;
  const expected = lock.binaries?.[name]?.[target];
  if (!expected) {
    throw new Error(
      `schema-bridge: ${name} has no pinned digest for ${target} in schema-bridge.lock.json. ` +
      `Add one rather than skipping verification.`,
    );
  }
  return ensureAsset({
    label: `${name}-${target}`,
    url: `https://github.com/${lock.repo}/releases/download/${lock.version}/${name}-${target}`,
    expected,
    cached: join(root, "rs/target/schema-bridge", lock.version, name),
    mode: 0o755,
    fetchImpl,
    signal,
  });
}

/**
 * Where `ensureWasm` places a verified module in the checkout at `root`. A
 * fixed path, because the Worker imports it statically. The digest check, not
 * the path, carries the version: a module left over from another pin fails it
 * and is fetched again.
 *
 * @param {string} root
 * @returns {string}
 */
export function wasmDir(root) {
  return join(checkout(root), "rs/target/llo-wasm");
}

/**
 * A verified wasm32 module of the pinned release (cloister-dbe9c3). It is the
 * same on every platform, so it has one digest, not one per target.
 *
 * @param {string} name
 * @param {{root: string, lock?: ReleaseLock, fetchImpl?: typeof fetch, dir?: string,
 *          signal?: AbortSignal}} options  `signal` ends the download when it is aborted.
 *   `root` is the checkout whose pins are read, and whose cache is used unless `dir` names another
 * @returns {Promise<string>} absolute path
 */
export async function ensureWasm(name, options) {
  const root = checkout(options?.root);
  const { lock = readLock(root), fetchImpl = fetch, dir = wasmDir(root), signal } = options;
  const expected = lock.wasm?.[name];
  if (!expected) {
    throw new Error(
      `llo-wasm: ${name} has no pinned digest under "wasm" in schema-bridge.lock.json. ` +
      `Add one rather than skipping verification.`,
    );
  }
  return ensureAsset({
    label: name,
    url: `https://github.com/${lock.repo}/releases/download/${lock.version}/${name}`,
    expected,
    cached: join(dir, name),
    mode: 0o644,
    fetchImpl,
    signal,
  });
}

/**
 * The asset at `cached`, verified: as it is when its digest is the pinned one,
 * and fetched from `url` otherwise.
 *
 * @param {{label: string, url: string, expected: string, cached: string, mode: number, fetchImpl: typeof fetch,
 *          signal?: AbortSignal}} asset  `signal` ends the download when it is aborted.
 * @returns {Promise<string>} `cached`
 */
async function ensureAsset({ label, url, expected, cached, mode, fetchImpl, signal }) {
  // Verify on EVERY run, not just after download: a cached file that no longer
  // matches has been tampered with or half-written, and trusting it because it
  // exists is exactly the assumption this rail removes.
  if (existsSync(cached)) {
    if (sha256(readFileSync(cached)) === expected) return cached;
    console.error(`schema-bridge: cached ${label} failed digest check — refetching`);
  }

  const res = await fetchImpl(url, signal ? { signal } : undefined);
  if (!res.ok) {
    throw new Error(`schema-bridge: download failed ${res.status} ${url}`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const got = sha256(bytes);
  if (got !== expected) {
    throw new Error(
      `schema-bridge: DIGEST MISMATCH for ${label}\n` +
      `  expected ${expected}\n  got      ${got}\n` +
      `  from ${url}\n` +
      `  The published asset does not match the pinned digest. Do not "fix" this by ` +
      `updating the lockfile without knowing why it changed — a release asset replaced ` +
      `under a stable tag is precisely what the pin exists to catch.`,
    );
  }

  // Never write the cache path in place (cloister-fb0616). `task lint` runs
  // several tasks in parallel that each resolve the same generator; one that
  // found the file complete may be exec'ing it while another, which read it
  // half-written, rewrites it — and exec of a file open for writing fails with
  // "Text file busy". Write a private file, then rename: the cache path only
  // ever names complete, verified bytes, and a process already running the
  // old file keeps its inode.
  mkdirSync(dirname(cached), { recursive: true });
  const partial = `${cached}.${process.pid}.${randomBytes(6).toString("hex")}.partial`;
  try {
    writeFileSync(partial, bytes, { mode, flag: "wx" });
    chmodSync(partial, mode);
    renameSync(partial, cached);
  } finally {
    rmSync(partial, { force: true });
  }
  return cached;
}
