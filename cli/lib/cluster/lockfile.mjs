// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/lockfile.mjs — the ONE function that reads cluster.lock.toml
// (`readLock`), and the ONE that writes a regenerated one (cloister-991e65).
//
// Every command reads the lock through `readLock`, which parses it and holds
// its image rows to the rows the lock's writers write (`heldLock`,
// ../oci-artifact.mjs), naming the file and each row it refuses. A command
// that read the lock its own way read a row another refused, or trimmed it
// first (ADR-0083 §2, amended 2026-12-22).
//
// Every writer that rebuilds the lock from scratch (`cluster resolve`,
// `cloister add`, the demo's pin script) goes through `writeLockfile`, so none
// can skip the rootfs carry-forward: a rootfs recorded by `runtime import
// --bundle` is not something a resolver can re-derive, and a writer that
// forgot to carry it silently erased it (`cloister add` did). The write is
// atomic (temp + rename), so a concurrent reader never sees half a lock.
//
// `runtime import --bundle` does not regenerate; it edits one row of the lock
// it re-read after importing, and writes that with the same atomic writer.
//
// The carry rule is core's, not a driver's (ADR-0081): a record a driver
// derives from a pinned image follows that image's digest. A hook the driver
// registered would be skipped by any writer that never loads the driver,
// which is the silent erasure this module exists to prevent.
//
// An operator's image is recorded by its declared reference, in one of two
// tables (ADR-0083, amended 2026-12-09), and a writer that rebuilds the lock
// keeps every row for an image the declaration still names, whether or not
// it wrote that row itself.

import { readFileSync } from "node:fs";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { writeGeneratedFile } from "../atomic-write.mjs";
import { heldLock, isLocalBuild, operatorImages } from "../oci-artifact.mjs";

/**
 * The cluster.lock.toml at `path`, as every command reads it
 * (`readLockText`), or null when there is none. A command that needs a lock
 * says so itself.
 *
 * @param {string} path
 * @returns {object|null}
 */
export function readLock(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  return readLockText(text, path);
}

/**
 * A lock's text, read from `where`, as every command reads it: parsed, and
 * held to the image rows the lock's writers write (`heldLock`). Text that is
 * not TOML, or a lock holding a row no writer writes, is refused, naming
 * `where`, and each row.
 *
 * @param {string} text
 * @param {string} where the file, or what the text is, for a message
 * @returns {object}
 */
export function readLockText(text, where) {
  let lock;
  try {
    lock = parseToml(text);
  } catch (error) {
    throw new Error(`${where} is not read: it is not TOML: ${error.message}`, { cause: error });
  }
  return heldLock(lock, where);
}

/**
 * The lock's tables that record an operator's image, each row keyed by the
 * reference `[bundles.external] image` declares:
 *   - `images`: one that names a registry, pinned by `cluster resolve`
 *     (ADR-0083 §2), or one written by digest, recorded at that digest.
 *     Every placement reads it;
 *   - `localBuilds`: a local build (a bare name: no registry and no digest
 *     written), whose digest is recorded on the machine that built it. Only
 *     the microVM placement reads it, because its rootfs is imported from
 *     that build; compose and Kubernetes take a local build's digest when
 *     they run it (ADR-0083 §4), and no registry is ever asked for one.
 */
export const IMAGE_TABLES = Object.freeze(["images", "localBuilds"]);

/** The table of IMAGE_TABLES that records the operator image `ref`. */
export function imageTable(ref) {
  return isLocalBuild(ref) ? "localBuilds" : "images";
}

/**
 * The operator images a cluster declares (`operatorImages`), by the table
 * that records each: {images: Set<string>, localBuilds: Set<string>}.
 *
 * @param {object} cluster the parsed cluster.toml (`parseTomlToCluster`)
 */
export function declaredImageRefs(cluster) {
  const declared = { images: new Set(), localBuilds: new Set() };
  for (const ref of operatorImages(cluster).keys()) declared[imageTable(ref)].add(ref);
  return declared;
}

/** The microVM driver's rootfs rows, one per guest platform (cli/lib/runtime/rootfs-lock.mjs). */
export const ROOTFS_KEY = "rootfs";
/** That driver's flat, platform-less keys from before cloister-1c4ef5. */
export const LEGACY_ROOTFS_KEYS = Object.freeze(["rootfsImage", "rootfsSymlinks"]);
const DERIVED_KEYS = Object.freeze([ROOTFS_KEY, ...LEGACY_ROOTFS_KEYS]);

/**
 * Carry the records derived from a pinned image across a lock regeneration
 * (`cluster resolve`, `cloister add`, a demo re-pin):
 *   - a row that carries its own rootfs rows (a fresh import) keeps them, and
 *     takes nothing from the old row;
 *   - a pin that moved, or that either row lacks, carries nothing, because
 *     each record is a derivation of the pinned image. The driver that made
 *     it then asks for a fresh one by name (`runtime plan` does);
 *   - otherwise every record the old row holds is carried, and a record the
 *     new row holds wins over the old row's.
 * Nothing else is dropped. A flat pre-cloister-1c4ef5 record is carried as it
 * is, so plan can refuse it by name rather than report it missing.
 *
 * #366 moved this from the microVM driver (`carryRootfs`) and changed its
 * guard to skip the carry when the new row held any derived record, so a row
 * holding only a flat record lost the old row's rootfs rows. The guard is the
 * driver's again. Unlike the driver's version, a record the new row holds is
 * never overwritten; the driver overwrote a flat one.
 *
 * @param {object} previousPin the old lock's pin row (`[inputs.<n>.oci]`, or the
 *   `[[inputs.<input>.ociBundles]]` entry naming the same bundle), or undefined
 * @param {object} nextPin the freshly built row (mutated and returned)
 */
export function carryDerived(previousPin, nextPin) {
  if (!previousPin || !nextPin) return nextPin;
  if (nextPin[ROOTFS_KEY] !== undefined) return nextPin;
  if (!nextPin.digest || previousPin.digest !== nextPin.digest) return nextPin;
  for (const key of DERIVED_KEYS) {
    if (previousPin[key] !== undefined && nextPin[key] === undefined) nextPin[key] = structuredClone(previousPin[key]);
  }
  return nextPin;
}

/**
 * Carry what the lock currently at `lockfilePath` records into `doc`
 * (mutated, returned):
 *   - recorded rootfs rows (one per platform), on the row of the image they
 *     were derived from; see `carryDerived` for when they are kept;
 *   - each operator image's row (`IMAGE_TABLES`) for an image the
 *     declaration names: the row `doc` writes, else the previous one. A
 *     writer need not re-derive an image it does not resolve (`cloister add`
 *     resolves inputs only, and no writer can re-derive a local build), and
 *     an image no bundle declares any more is dropped.
 *
 * @param {object} cluster the cluster.toml the lock is written for, as the
 *   parser reads it (`parseTomlToCluster`)
 */
export function carryRootfsFromPreviousLock(lockfilePath, doc, cluster) {
  if (cluster === undefined) {
    throw new Error("internal: a regenerated lock keeps the images its cluster.toml declares, and none was given");
  }
  const previous = previousLock(lockfilePath);
  keepImageRows(previous, doc, declaredImageRefs(cluster));
  for (const [name, row] of Object.entries(doc.inputs ?? {})) {
    const before = previous?.inputs?.[name];
    if (row?.oci) carryDerived(before?.oci, row.oci);
    // A multi-image producer's per-bundle pins hold their bundle's rows (see
    // lockedPin), and carry the same way. They are matched by the bundle each
    // names, never by position: a producer may list its bundles in any order.
    for (const entry of row?.ociBundles ?? []) {
      const prior = (Array.isArray(before?.ociBundles) ? before.ociBundles : []).find((b) => b?.bundle === entry?.bundle);
      carryDerived(prior, entry);
    }
  }
  return doc;
}

/**
 * The lock at `lockfilePath` as a writer that regenerates it reads it, before
 * writing one in its place, or `{}` when there is none. It is parsed and not
 * held (`readLock` holds a lock): a regeneration is how a row no writer
 * writes is replaced. A lock that is not TOML is refused, since what it
 * records would be lost: rootfs rows no writer can derive again, and every
 * local build's digest.
 *
 * @param {string} lockfilePath
 * @returns {object}
 */
export function previousLock(lockfilePath) {
  let text;
  try {
    text = readFileSync(lockfilePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
  try {
    return parseToml(text);
  } catch (error) {
    throw new Error(
      `${lockfilePath} is not TOML, so nothing it records can be carried into a lock written in its place: ` +
        `correct it, or remove it to write a lock without what it records (${error.message})`,
      { cause: error },
    );
  }
}

/**
 * Each table of IMAGE_TABLES in `doc`, holding one row per declared image:
 * the row `doc` writes, carrying the previous row's records while its digest
 * holds, else the previous row as it was. Rows are in reference order; a
 * table left with none is removed, so a lock without any stays byte-stable.
 */
function keepImageRows(previous, doc, declared) {
  for (const table of IMAGE_TABLES) {
    const byRef = (rows) => new Map((Array.isArray(rows) ? rows : [])
      .filter((row) => typeof row?.ref === "string").map((row) => [row.ref, row]));
    const before = byRef(previous?.[table]);
    const written = byRef(doc[table]);
    const refs = [...new Set([...written.keys(), ...declared[table]])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const rows = refs.flatMap((ref) => {
      if (written.has(ref)) return [carryDerived(before.get(ref), written.get(ref))];
      return before.has(ref) ? [structuredClone(before.get(ref))] : [];
    });
    if (rows.length > 0) doc[table] = rows;
    else delete doc[table];
  }
}

/**
 * Write a regenerated lock document: carry what the previous lock records
 * (`carryRootfsFromPreviousLock`), read the text back as every command will
 * (`readLockText`), then write atomically. A row the lock would hold that no
 * command reads, which a carried row can be, is refused by name, and the
 * previous lock is left as it is.
 *
 * @param {object} cluster the cluster.toml the lock is written for, as the
 *   parser reads it (`parseTomlToCluster`)
 */
export function writeLockfile(lockfilePath, doc, cluster) {
  carryRootfsFromPreviousLock(lockfilePath, doc, cluster);
  const text = stringifyToml(doc);
  try {
    readLockText(text, `the lock that would replace ${lockfilePath}`);
  } catch (error) {
    throw new Error(`${error.message}\n${lockfilePath} is left as it was.`, { cause: error });
  }
  writeGeneratedFile(lockfilePath, text);
}
