// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/lockfile.mjs — the ONE function that reads cluster.lock.toml
// (`readLock`), and the ONE that writes a regenerated one (cloister-991e65).
//
// Every command reads the lock through `readLock`, which parses it, reads it
// in its format (`LOCK_SCHEMA`, or v1's, as v2: `fromV1`), and holds each row
// to the rows the lock's writers write (`heldLock`, ../oci-artifact.mjs): the
// keys `struct ClusterLock` declares (manifest/cluster.capnp), each image as
// written, naming the file and each row it refuses. A command that read the
// lock its own way read a row another refused, or trimmed it first, and a key
// no writer writes was read as nothing (ADR-0083 §2, amended 2026-12-22).
//
// A command that acts on cluster.toml too reads the lock through
// `clusterLock` (./cluster-lock.mjs), which holds what `readLock` returns to
// that file (ADR-0026, amended 2026-12-27).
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
// Each writer writes the lock's text with `lockText`, in this cloister's
// format, whatever format it read.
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
 * The lock's format, which every writer writes as its `schema`: the rows
 * `struct ClusterLock` declares (manifest/cluster.capnp; ADR-0083, amended
 * 2026-12-22).
 */
export const LOCK_SCHEMA = "cloister/lockfile/v2";

/** The format before the lock's rows were declared, which every command reads as v2 (`fromV1`). */
export const V1_SCHEMA = "cloister/lockfile/v1";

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
 * A lock's text, read from `where`, as every command reads it: parsed, read
 * in its format (`inFormat`), and held to the rows the lock's writers write
 * (`heldLock`). Text that is not TOML, a lock in no format this cloister
 * reads, or one holding a row no writer writes, is refused, naming `where`,
 * and each row.
 *
 * @param {string} text
 * @param {string} where the file, or what the text is, for a message
 * @returns {object} the lock as written, in this cloister's format: what a
 *   row leaves out is left out, so a writer that edits it writes no more
 */
export function readLockText(text, where) {
  let parsed;
  try {
    parsed = parseToml(text);
  } catch (error) {
    throw new Error(`${where} is not read: it is not TOML: ${error.message}`, { cause: error });
  }
  const lock = inFormat(parsed, where);
  try {
    return heldLock(lock, where);
  } catch (error) {
    if (parsed.schema !== V1_SCHEMA) throw error;
    throw new Error(
      `${error.message}\nIt is a ${V1_SCHEMA} lock, read as ${LOCK_SCHEMA}: its ${namesRead()}.`,
      { cause: error },
    );
  }
}

/**
 * `lock`, a parsed lock, read in this cloister's format (`LOCK_SCHEMA`): a v2
 * lock as written, and a v1 lock as `fromV1` reads it. A lock that does not
 * say which format it is in, or names one this cloister does not read, is
 * refused, naming `where`: which keys a lock holds, and what each means, is
 * its format's.
 */
function inFormat(lock, where) {
  if (lock.schema === LOCK_SCHEMA) return lock;
  if (lock.schema === V1_SCHEMA) return fromV1(lock, where);
  const said = lock.schema === undefined
    ? "it does not say which format it is in"
    : `its schema, ${JSON.stringify(lock.schema)}, is not a format this cloister reads (${LOCK_SCHEMA}, or ` +
      `${V1_SCHEMA})`;
  throw new Error(
    `${where} is not read: ${said}. A lock names its format first, as schema = ${JSON.stringify(LOCK_SCHEMA)}, ` +
      "whose rows manifest/cluster.capnp declares (struct ClusterLock).",
  );
}

/** v1's names for the keys v2 declares under another, by the table each is in. */
const V1_NAMES = Object.freeze({
  lock: new Map([["generated_backends", "generatedBackends"]]),
  input: new Map([["fetched_from", "fetchedFrom"]]),
});

/** What `fromV1` reads under another name, for a message. */
function namesRead() {
  return [...V1_NAMES.lock, ...V1_NAMES.input].map(([v1, v2]) => `${v1} is read as ${v2}`).join(", and ");
}

/**
 * A v1 lock, read as v2. v1 wrote the rows v2 declares, with two keys named
 * otherwise, `generated_backends` and each input's `fetched_from`, since a
 * capnp field's name has no underscore, and said what wrote it in `_comment`,
 * a key no command read, which v2 writes as a comment (`lockText`). So the two
 * are read by v2's names, in their places, `_comment` is left out, and every
 * other key is read as written and held to v2's rows, as any lock is. A v1
 * lock that writes a key by v2's name is refused: no v1 writer wrote one, and
 * beside v1's own, which of the two it means would be a guess.
 */
function fromV1(lock, where) {
  const inputs = isTable(lock.inputs) ? Object.entries(lock.inputs).filter(([, row]) => isTable(row)) : [];
  const written = [
    ...v2Names(lock, V1_NAMES.lock),
    ...inputs.flatMap(([name, row]) => v2Names(row, V1_NAMES.input).map((key) => `[inputs.${name}] ${key}`)),
  ];
  if (written.length > 0) {
    throw new Error(
      `${where} is not read: it is a ${V1_SCHEMA} lock, and it writes ${written.join(", ")}, a key no ${V1_SCHEMA} ` +
        `writer wrote (${namesRead()}). Write schema = ${JSON.stringify(LOCK_SCHEMA)} if the lock is in that ` +
        "format, or correct the key.",
    );
  }
  const read = renamed(lock, V1_NAMES.lock);
  delete read._comment;
  read.schema = LOCK_SCHEMA;
  if (inputs.length > 0) {
    read.inputs = Object.fromEntries(
      Object.entries(lock.inputs).map(([name, row]) => [name, isTable(row) ? renamed(row, V1_NAMES.input) : row]),
    );
  }
  return read;
}

/** The keys of `table` that are v2's name for a key `names` renames. */
function v2Names(table, names) {
  const v2 = new Set(names.values());
  return Object.keys(table).filter((key) => v2.has(key));
}

/** `table` with each key `names` renames under its new name, in its place. */
function renamed(table, names) {
  return Object.fromEntries(Object.entries(table).map(([key, value]) => [names.get(key) ?? key, value]));
}

/** A TOML table as the parser gives one: an object that is not a list. */
function isTable(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * What every lock says of itself, above its rows. v1 wrote what wrote it as
 * `_comment`, a key; a comment is the file's to hold, and no reader reads it.
 */
const LOCK_HEADER = [
  "# cluster.lock.toml: what cluster.toml resolves to, by digest (ADR-0026,",
  "# ADR-0083). `cloister cluster resolve` writes it, `cloister runtime import`",
  "# records each rootfs it imports, and a [[localBuilds]] row records a local",
  "# build's digest. struct ClusterLock (manifest/cluster.capnp) declares each",
  "# row. Commit it beside cluster.toml.",
].join("\n");

/**
 * The text of the lock `doc`, as every writer writes one: what the file is,
 * as a comment, and its rows. A writer writes this cloister's format
 * (`LOCK_SCHEMA`), whatever format the lock it replaces or edits was in.
 *
 * @param {object} doc
 * @returns {string}
 */
export function lockText(doc) {
  if (doc.schema !== LOCK_SCHEMA) {
    throw new Error(`internal: a lock is written as ${LOCK_SCHEMA}, and this one says ${JSON.stringify(doc.schema)}`);
  }
  return `${LOCK_HEADER}\n\n${stringifyToml(doc)}`;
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

/**
 * Carry the records derived from a pinned image across a lock regeneration
 * (`cluster resolve`, `cloister add`, a demo re-pin), which is its rootfs
 * rows:
 *   - a row that carries its own rootfs rows (a fresh import) keeps them, and
 *     takes nothing from the old row;
 *   - a pin that moved, or that either row lacks, carries nothing, because
 *     each record is a derivation of the pinned image. The driver that made
 *     it then asks for a fresh one by name (`runtime plan` does);
 *   - otherwise the old row's rows are carried.
 * Nothing else is dropped.
 *
 * @param {object} previousPin the old lock's pin row (`[inputs.<n>.oci]`, or the
 *   `[[inputs.<input>.ociBundles]]` entry naming the same bundle), or undefined
 * @param {object} nextPin the freshly built row (mutated and returned)
 */
export function carryDerived(previousPin, nextPin) {
  if (!previousPin || !nextPin) return nextPin;
  if (nextPin[ROOTFS_KEY] !== undefined) return nextPin;
  if (!nextPin.digest || previousPin.digest !== nextPin.digest) return nextPin;
  if (previousPin[ROOTFS_KEY] !== undefined) nextPin[ROOTFS_KEY] = structuredClone(previousPin[ROOTFS_KEY]);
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
 * writing one in its place, or `{}` when there is none. It is parsed and read
 * in its format (`inFormat`), and not held (`readLock` holds a lock): a
 * regeneration is how a row no writer writes is replaced. A lock that is not
 * TOML, or is in no format this cloister reads, is refused, since what it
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
  let lock;
  try {
    lock = parseToml(text);
  } catch (error) {
    throw new Error(
      `${lockfilePath} is not TOML, so nothing it records can be carried into a lock written in its place: ` +
        `correct it, or remove it to write a lock without what it records (${error.message})`,
      { cause: error },
    );
  }
  return inFormat(lock, lockfilePath);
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
 * The text of a regenerated lock document, in this cloister's format, as it
 * would replace the lock at `lockfilePath`: what the previous lock records
 * carried into `doc` (`carryRootfsFromPreviousLock`), and the text read back
 * as every command will read it (`readLockText`). A row the lock would hold
 * that no command reads, which a carried row can be, is refused by name.
 * Nothing is written: a writer with another file to write checks both before
 * it writes either (`cloister add`).
 *
 * @param {object} cluster the cluster.toml the lock is written for, as the
 *   parser reads it (`parseTomlToCluster`)
 * @returns {string}
 */
export function regeneratedLockText(lockfilePath, doc, cluster) {
  carryRootfsFromPreviousLock(lockfilePath, doc, cluster);
  const text = lockText(doc);
  try {
    readLockText(text, `the lock that would replace ${lockfilePath}`);
  } catch (error) {
    throw new Error(`${error.message}\n${lockfilePath} is left as it was.`, { cause: error });
  }
  return text;
}

/**
 * Write a regenerated lock document (`regeneratedLockText`) atomically. A
 * lock that is refused leaves the previous one as it is.
 *
 * @param {object} cluster the cluster.toml the lock is written for, as the
 *   parser reads it (`parseTomlToCluster`)
 */
export function writeLockfile(lockfilePath, doc, cluster) {
  writeGeneratedFile(lockfilePath, regeneratedLockText(lockfilePath, doc, cluster));
}
