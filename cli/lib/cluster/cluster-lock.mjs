// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/cluster-lock.mjs — a cluster's lock, held to the
// cluster.toml it locks (ADR-0026, amended 2026-12-27).
//
// cluster.lock.toml is what `cloister cluster resolve` writes of a
// cluster.toml: each input's server.json by digest, the image it names, and
// the backends it declares. What a cluster runs is read from the two files
// together, so a lock written for another cluster.toml has the backends of an
// input this one does not declare, or an image its ref does not name. Every
// command that acts on both reads the lock here (`clusterLock`), and a lock
// that is not its cluster.toml's is refused, naming each difference and the
// command that writes it.
//
// What is compared is what the resolver writes of the declaration, by the
// functions it writes it with (`declaredRow`, `declaredVersion`, `declaredDigest`,
// `declaredTransport`, ./resolve-inputs.mjs). What it writes of a server.json
// is known by that document's digest, and no network is asked for one. The
// one read again is an input's own local file, which is there to compare.
//
// An operator image the lock has no row for is no difference: a render runs
// it by its tag and names it in its header, and a `--locked` run refuses it
// (ADR-0083 §3, §5).

import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { ociImageRef } from "../oci-artifact.mjs";
import { readLock } from "./lockfile.mjs";
import { clusterFiles, readCluster } from "./cluster-directory.mjs";
import {
  declaredDigest, declaredRow, declaredTransport, declaredVersion, inputSource, readRef, serverJsonDigest,
} from "./resolve-inputs.mjs";

/**
 * What a command that acts on a cluster directory reads there: the cluster
 * its cluster.toml declares, and that cluster's lock (`clusterLock`).
 *
 * @param {string} dir
 * @returns {Promise<{cluster: object, lock: object|null}>}
 */
export async function readResolvedCluster(dir) {
  const cluster = await readCluster(dir);
  return { cluster, lock: clusterLock(cluster, clusterFiles(dir).lock) };
}

/**
 * What renders a cluster directory's files, as the refusal of a stale one says
 * it: its cluster.toml, and the lock where there is one (`lock`, as
 * `readResolvedCluster` gives it).
 */
export function rendersNow(lock) {
  return lock === null ? "cluster.toml renders now" : "cluster.toml and cluster.lock.toml render now";
}

/**
 * The cluster.lock.toml at `path`, read as every command reads a lock
 * (`readLock`) and held to `cluster`, the cluster.toml beside it. Null when
 * there is none and the cluster declares no input, since a lock would then
 * say nothing of it. A command that needs one says so itself.
 *
 * @param {object} cluster the parsed cluster.toml (`parseTomlToCluster`)
 * @param {string} path
 * @returns {object|null}
 */
export function clusterLock(cluster, path) {
  const lock = readLock(path);
  const resolve = `\`cloister cluster resolve --dir ${dirname(path)}\` writes`;
  if (lock === null) {
    if (cluster.inputs.length === 0) return null;
    throw new Error(
      `there is no ${path}, and cluster.toml declares ${cluster.inputs.length === 1 ? "an input" : "inputs"} ` +
        `(${cluster.inputs.map((input) => input.name).join(", ")}): the lock records each one's server.json by digest, ` +
        `and the backends it declares. ${resolve} it (ADR-0026).`,
    );
  }
  const differences = lockDifferences(cluster, lock);
  if (differences.length === 0) return lock;
  throw new Error(
    `${path} is not the lock of its cluster.toml:\n${differences.map((said) => `  - ${said}`).join("\n")}\n` +
      `${resolve} the lock of cluster.toml as it is now (ADR-0026).`,
  );
}

/**
 * Each way `lock` is not the one the resolver writes for `cluster`, a
 * sentence each, in the order cluster.toml declares its inputs: none for a
 * cluster.toml's own lock.
 *
 * @param {object} cluster the parsed cluster.toml (`parseTomlToCluster`)
 * @param {object} lock as `readLock` reads one
 * @returns {string[]}
 */
export function lockDifferences(cluster, lock) {
  const rows = new Map(Object.entries(lock.inputs ?? {}));
  const backends = Map.groupBy(lock.generatedBackends ?? [], (backend) => backend.input ?? "");
  const declared = new Map(cluster.inputs.map((input) => [input.name, input]));
  const said = [];
  for (const [name, input] of declared) {
    const row = rows.get(name);
    const differs = row === undefined ? ["the lock has no row for it"] : inputDifferences(input, row, backends.get(name) ?? []);
    said.push(...differs.map((what) => `input ${JSON.stringify(name)}: ${what}`));
  }
  for (const name of new Set([...rows.keys(), ...backends.keys()])) {
    if (declared.has(name)) continue;
    said.push(
      name === ""
        ? `backend ${backends.get(name).map((backend) => JSON.stringify(backend.name)).join(", ")}: the lock names no input for it`
        : `input ${JSON.stringify(name)}: the lock has it, and cluster.toml does not declare it`,
    );
  }
  return said;
}

/**
 * Each way an input's row, and its backends, are not what the resolver writes
 * for `input`, as cluster.toml declares it.
 *
 * @returns {string[]}
 */
function inputDifferences(input, row, backends) {
  let now;
  let source;
  try {
    now = declaredRow(input);
    source = inputSource(input);
  } catch (error) {
    // readRef's words repeat a ref only where it holds no credential.
    return [`its ref is refused: ${error.message}`];
  }
  const { ref = "", resolved = "", fetchedFrom = "", sha256 = "" } = row;
  const said = [];
  if (ref !== now.ref) {
    said.push(`its ref is ${shown(now.ref)}, and the lock's is ${shown(ref)}`);
  } else if (fetchedFrom !== now.fetchedFrom) {
    said.push(`its server.json is read from ${shown(now.fetchedFrom)}, and the lock's was read from ${shown(fetchedFrom)}`);
  }
  const version = declaredVersion(input);
  if (version !== "" && version !== resolved) {
    said.push(`its version is ${JSON.stringify(version)}, and the lock's is ${JSON.stringify(resolved)}`);
  }
  const digest = declaredDigest(input);
  if (digest !== "" && digest !== sha256) {
    said.push(`its digest is ${JSON.stringify(digest)}, and the lock's is ${JSON.stringify(sha256)}`);
  }
  // A file that is not on this machine is not compared: the digest in the lock
  // is what is known of it, as it is of a document read over a network.
  if (source.scheme === "file" && fetchedFrom === now.fetchedFrom && existsSync(source.path)) {
    const read = serverJsonDigest(readFileSync(source.path));
    if (read !== sha256) said.push(`${source.path} is ${read}, and the lock's server.json is ${JSON.stringify(sha256)}`);
  }
  // The resolver pins an image by its tag only where the input says why
  // (`pinArtifact`, ADR-0041).
  const byTag = [row.oci, ...(row.ociBundles ?? [])].filter((pin) => pin !== undefined && pin.digest === undefined);
  if (byTag.length > 0 && (input.mutableTagReason ?? "") === "") {
    said.push(`the lock pins ${[...new Set(byTag.map(ociImageRef))].join(", ")} by no digest, and it states no mutableTagReason`);
  }
  // A row names no kind when it is an mcpProxy's, and no vault service when a
  // binding or a socket reaches its upstream. It holds no field of another way
  // to reach one (`heldLock`), so the fields compared are all there are.
  for (const [field, value] of Object.entries({ kind: "mcpProxy", vaultService: "", ...declaredTransport(input) })) {
    const locked = new Set(backends.map((backend) => backend[field] ?? (field === "kind" ? "mcpProxy" : "")));
    locked.delete(value);
    if (locked.size > 0) {
      said.push(`its backends' ${field} is ${JSON.stringify(value)}, and the lock's is ${[...locked].map((other) => JSON.stringify(other)).join(", ")}`);
    }
  }
  return said;
}

/** A ref as a message shows it: one `readRef` refuses may hold a credential, so it is not repeated. */
function shown(ref) {
  if (ref === "") return "none";
  try {
    readRef(ref);
  } catch {
    return "one that is refused";
  }
  return JSON.stringify(ref);
}
