// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/lockfile.mjs — the ONE function that writes a regenerated
// cluster.lock.toml (cloister-991e65).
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

import { existsSync, readFileSync } from "node:fs";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { writeGeneratedFile } from "../atomic-write.mjs";
import { isLocalBuild } from "../oci-artifact.mjs";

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
 * The operator images a parsed cluster.toml declares (`[[bundles]]
 * external.image`, as `cluster resolve` reads it), by the table that records
 * each: {images: Set<string>, localBuilds: Set<string>}.
 */
export function declaredImageRefs(parsedToml) {
  const declared = { images: new Set(), localBuilds: new Set() };
  for (const bundle of Array.isArray(parsedToml?.bundles) ? parsedToml.bundles : []) {
    const ref = typeof bundle?.external?.image === "string" ? bundle.external.image.trim() : "";
    if (ref) declared[imageTable(ref)].add(ref);
  }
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
 * @param {object} parsedToml the cluster.toml the lock is written for
 */
export function carryRootfsFromPreviousLock(lockfilePath, doc, parsedToml) {
  if (parsedToml === undefined) {
    throw new Error("internal: a regenerated lock keeps the images its cluster.toml declares, and none was given");
  }
  let previous = {};
  if (existsSync(lockfilePath)) {
    try {
      previous = parseToml(readFileSync(lockfilePath, "utf8"));
    } catch (e) {
      // The old lock is about to be replaced; an unparseable one carries
      // nothing forward, and saying so beats a silent drop.
      console.error(`cluster.lock.toml: previous lock unreadable, no rootfs carried forward: ${e.message}`);
      previous = {};
    }
  }
  keepImageRows(previous, doc, declaredImageRefs(parsedToml));
  for (const [name, row] of Object.entries(doc.inputs ?? {})) {
    const before = previous?.inputs?.[name];
    if (row?.oci) carryDerived(before?.oci, row.oci);
    // A multi-image producer's per-bundle pins hold their bundle's rows (see
    // lockedPin), and carry the same way. They are matched by the bundle each
    // names, never by position: a producer may list its bundles in any order.
    for (const entry of row?.ociBundles ?? []) {
      const prior = (before?.ociBundles ?? []).find((b) => b?.bundle === entry?.bundle);
      carryDerived(prior, entry);
    }
  }
  return doc;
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
 * (`carryRootfsFromPreviousLock`), then write atomically.
 *
 * @param {object} parsedToml the cluster.toml the lock is written for
 */
export function writeLockfile(lockfilePath, doc, parsedToml) {
  carryRootfsFromPreviousLock(lockfilePath, doc, parsedToml);
  writeGeneratedFile(lockfilePath, stringifyToml(doc));
}
