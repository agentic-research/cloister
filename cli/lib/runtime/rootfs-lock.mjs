// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/runtime/rootfs-lock.mjs — the imported microVM rootfs, recorded in
// cluster.lock.toml next to the image it was imported from, one row per guest
// platform (cloister-991e65, cloister-1c4ef5).
//
// The image is the one every placement runs for the bundle, decided once
// (`bundleImageSource`, ADR-0083 §1, amended 2026-12-09), and its pin is the
// lock row that decided it (`lockedPin`): an operator's image in `[[images]]`
// or, for a local build, `[[localBuilds]]`, each keyed by the reference
// declared; a multi-image producer's `[[inputs.<input>.ociBundles]]` row; or
// an input's `[inputs.<input>.oci]`. The pin's digest is sha256, an OCI fact,
// often a multi-platform index. The microVM tier runs a CAS rootfs named by
// `blake3-256:` over its manifest — a different identity, derived from the
// image by LLO's importer FOR ONE PLATFORM: the importer selects the host's
// platform from the index. So the lock records one row per platform, on the
// pin:
//
//   [[images]]
//   ref = "ghcr.io/…:1.2"            # the image as declared
//   digest = "sha256:…"              # the image (resolver / pin)
//
//   [[images.rootfs]]
//   platform = "linux/arm64"         # as LLO reported it from the image config
//   digest = "blake3-256:…"          # what `runtime import --bundle` produced …
//   image = "sha256:…"               # … from THIS image
//   symlinks = "resolve"             # only when not the default "preserve"
//
// `platform` is never typed: `runtime import` records what LLO reports for the
// image it imported (`image.platform`, from the digest-verified config), and
// `runtime plan` / `cluster up` select the row this host's guest platform
// admits (the host runtime's `platform-admits`, guest-platform.mjs). Importing on one platform adds or replaces only
// that platform's row. The rows belong to the image, not to a bundle: two
// bundles that run one image run one rootfs.
//
// `image` binds a row to the image it came from by VALUE, not by position: a
// hand-edited `digest` can never run an old rootfs under a new image name,
// because plan / up compare the two and refuse when they differ. `symlinks` is
// recorded because the symlink policy changes the tree, hence the rootfs
// digest; "preserve" (links kept as links, rootfs manifest v2) is the
// importer's default since LLO v0.30.0 and is omitted.
//
// The lock declares these rows (`struct RootfsRow`, manifest/cluster.capnp),
// and every command holds a lock to its declaration as it reads it
// (`heldLock`), so a row here holds those keys alone, each of its type. A
// rootfs recorded before cloister-1c4ef5 as keys of the pin (`rootfs =
// "blake3-256:…"`, `rootfsImage`, `rootfsSymlinks`) said no platform, and is
// refused as any key the lock does not declare is: remove the keys and import
// again, on each platform the bundle runs on.
//
// The source of the import is an on-disk OCI layout or the pinned image pulled
// from its registry (cloister-727354). The source changes where the blobs come
// from, not this record: both give the same rootfs.

import { isPlatform } from "./platform.mjs";
import { RootfsRowSchema, SymlinkModeSchema } from "../../../src/generated/cluster.zod.ts";
import { decidedImage, imageName, ociBundleClaims } from "../oci-artifact.mjs";
// The lock's keys for these rows are core's, with the rule that carries them
// across a regeneration, and so are its one reading and its one writing
// (ADR-0081).
import { imageTable, LOCK_SCHEMA, lockText, readLockText, ROOTFS_KEY } from "../cluster/lockfile.mjs";

/** How LLO's importer may treat an image's symbolic links, as the lock declares them (`enum SymlinkMode`). */
export const SYMLINK_MODES = Object.freeze([...SymlinkModeSchema.options]);
/**
 * The mode a row that records none was imported with: the declaration's
 * default, the importer's own since LLO v0.30.0 (links kept as links). A row
 * imported with it records none.
 */
export const DEFAULT_SYMLINKS = RootfsRowSchema.parse({}).symlinks;

const BLAKE3_PREFIX = "blake3-256:";
const HEX = "0123456789abcdef";

/** True for `blake3-256:` + 64 lowercase hex. Char scan, no regex. */
export function isBlake3Digest(value) {
  if (typeof value !== "string" || !value.startsWith(BLAKE3_PREFIX)) return false;
  const hex = value.slice(BLAKE3_PREFIX.length);
  if (hex.length !== 64) return false;
  for (const ch of hex) if (!HEX.includes(ch)) return false;
  return true;
}

/** The hex part of a `blake3-256:` digest — the CAS directory name. */
export function rootfsHex(digest) {
  return digest.slice(BLAKE3_PREFIX.length);
}

/**
 * Where the image `bundle` runs is pinned in a parsed lock. The image is the
 * one every placement runs (`decidedImage`, ADR-0083 §1), and its pin is the
 * row that decided it (`kind`):
 *
 *   - `images` / `localBuilds`: the operator's image, by the reference
 *     declared, in `[[images]]`, or in `[[localBuilds]]` for a local build
 *     (`imageTable`);
 *   - `ociBundles`: a multi-image producer's `[[inputs.<input>.ociBundles]]`
 *     row naming the bundle;
 *   - `oci`: `[inputs.<input>.oci]`, of the first input by name of those
 *     that run in the bundle and name its image.
 *
 * Every pin row has the bundle's imported rootfs rows, and a digest unless
 * it says why it has none (`digestMissing`), so everything that reads or
 * records a pin treats them alike, and an import records its rows on
 * whichever row this returns. `table` and `rows` name
 * the row and its rootfs rows in a message. `image` is the image's name, the
 * repository it is pulled from or built as, with no tag or digest: an input's
 * or a producer's row records it as `identifier`, and an operator's image is
 * named by the reference declared (`imageName`).
 *
 * When the lock has no row for the image, `oci` is null and `why` says
 * which row is missing and how to record it.
 *
 * @param {object} cluster the validated cluster (`parseTomlToCluster`)
 * @returns {{oci: object|null, kind: string|null, image: string, table: string, rows: string, why: string|null}}
 */
export function lockedPin(lock, bundle, cluster) {
  const { source, why } = decidedImage(lock, bundle, cluster);
  if (source === null) return absent(why);
  if (source.by === "producer") {
    const { row } = ociBundleClaims(lock).get(bundle);
    const of = `(bundle "${bundle}")`;
    return {
      oci: row,
      kind: "ociBundles",
      image: row.identifier,
      table: `[[inputs.${source.input}.ociBundles]] ${of}`,
      rows: `[[inputs.${source.input}.ociBundles.${ROOTFS_KEY}]] ${of}`,
      why: null,
    };
  }
  if (source.by === "input") {
    return {
      oci: lock.inputs[source.input].oci,
      kind: "oci",
      image: lock.inputs[source.input].oci.identifier,
      table: `[inputs.${source.input}.oci]`,
      rows: `[[inputs.${source.input}.oci.${ROOTFS_KEY}]]`,
      why: null,
    };
  }
  return operatorPin(lock, bundle, source.declared);
}

/** A `lockedPin` result for an image the lock has no row for. */
function absent(why) {
  return { oci: null, kind: null, image: "", table: "", rows: "", why };
}

/**
 * The row an operator's image `ref` is pinned by: `[[images]]`, or
 * `[[localBuilds]]` for a local build, matched by the reference as declared.
 * The lock was held as `decidedImage` read it, so the row records the digest
 * the reference writes, when it writes one.
 */
function operatorPin(lock, bundle, ref) {
  const table = imageTable(ref);
  const of = `(ref ${JSON.stringify(ref)})`;
  const row = (lock[table] ?? []).find((candidate) => candidate.ref === ref) ?? null;
  const runs = `bundle "${bundle}" runs image ${ref}`;
  if (row === null) {
    // Where the microVM placement read a bundle's image before ADR-0083's
    // 2026-12-09 amendment: an input named after the bundle, which a lock
    // could hold with no such input declared. Matched by the image's name.
    const old = lock.inputs?.[bundle]?.oci;
    const held = old !== undefined && old.identifier === imageName(ref)
      ? `cluster.lock.toml holds it at [inputs.${bundle}.oci], where the microVM placement read a bundle's image ` +
        `before ADR-0083's 2026-12-09 amendment`
      : null;
    if (table === "images") {
      return absent(
        `${runs}, which cluster.lock.toml does not pin (no [[images]] row for it). ` +
          (held
            ? `${held}: move that row's digest and rootfs rows to an [[images]] row with ref = ${JSON.stringify(ref)}, ` +
              `then run \`cloister cluster resolve\`, which keeps the rootfs rows while the digest holds (ADR-0083 §2)`
            : "Run `cloister cluster resolve` (ADR-0083 §2)"),
      );
    }
    return absent(
      `${runs}, a local build: it names no registry and writes no digest, so no registry is asked for it ` +
        `(ADR-0083 §2), and cluster.lock.toml records no build of it. Record the build to run as a [[localBuilds]] ` +
        `row with ref = ${JSON.stringify(ref)} and digest = its OCI layout's manifest digest (a lock written by ` +
        `hand starts schema = ${JSON.stringify(LOCK_SCHEMA)})` +
        (held ? `. ${held}; move that row's digest and rootfs rows to the [[localBuilds]] row` : ""),
    );
  }
  return {
    oci: row,
    kind: table,
    image: imageName(ref),
    table: `[[${table}]] ${of}`,
    rows: `[[${table}.${ROOTFS_KEY}]] ${of}`,
    why: null,
  };
}

/**
 * True when a pin's image may be pulled from a registry, by its digest: every
 * pin but a local build's, as compose pulls an image written by digest
 * (ADR-0083 §4). A name with no registry is Docker Hub's, as Docker and LLO's
 * importer read it, and the importer verifies every byte it fetches against
 * the digest. A local build is never pulled: it is imported from its OCI
 * layout.
 */
export function pullable(pin) {
  return Boolean(pin?.oci) && pin.kind !== "localBuilds";
}

/**
 * Why the image `pin` (a `lockedPin` result) names has no digest to be run
 * or imported by, or null when its row records one. Only an input's or a
 * producer's row records none (`heldLock`), and it says why: resolve pinned
 * the image by its tag, as the input's `mutableTagReason` accepts (ADR-0041),
 * because its registry gave no digest.
 */
export function digestMissing(pin, bundle) {
  if (pin.oci.digest !== undefined) return null;
  return `bundle "${bundle}"'s image ${pin.image} is pinned by its tag, not by a digest: ${pin.table} records why ` +
    `it has none (unresolved = ${JSON.stringify(pin.oci.unresolved)}), and an image is run and imported by its ` +
    "digest alone. Run `cloister cluster resolve` when its registry gives one (ADR-0041)";
}

/** The row `bundle`'s image is pinned by (see `lockedPin`), or null when the lock has none. */
export function lockedOci(lock, bundle, cluster) {
  return lockedPin(lock, bundle, cluster).oci;
}

/**
 * The recorded rootfs rows on `pin` (a `lockedPin` result) for `bundle`:
 * `[{platform, digest, image, symlinks}]`, empty when none is recorded.
 *
 * The pin is a row of a lock read as every command reads one (`heldLock`), so
 * each row holds the keys `struct RootfsRow` declares, each of its type, and
 * its `symlinks` is a mode the importer takes. Checked here, for every row:
 * that `platform` is `os/architecture[/variant]` and appears once, so a
 * hand-edited value is refused before it is echoed into a command line. NOT
 * checked here: `digest` (blake3-256) and `image` (equal to the pin), which
 * `runtime plan` checks on the row it selects.
 */
export function rootfsRows(pin, bundle) {
  const rows = pin?.oci?.[ROOTFS_KEY];
  if (rows === undefined) return [];
  const seen = new Set();
  return rows.map((row, i) => {
    const where = `${pin.rows} row ${i + 1}`;
    if (!isPlatform(row.platform)) {
      throw new Error(`${where} has platform ${JSON.stringify(row.platform)}, not os/architecture[/variant]`);
    }
    if (seen.has(row.platform)) {
      throw new Error(`${where} repeats platform ${row.platform}; each platform has one row`);
    }
    seen.add(row.platform);
    return { platform: row.platform, digest: row.digest, image: row.image ?? null, symlinks: row.symlinks ?? DEFAULT_SYMLINKS };
  });
}

/**
 * The row this host's guest platform runs, or null when there is none.
 * Refuses when more than one row is admitted (`linux/arm64` and
 * `linux/arm64/v8` both recorded): picking one would be a guess.
 */
export function selectRootfs(rows, guestPlatform, bundle, admits) {
  if (typeof admits !== "function") throw new Error("internal: selectRootfs needs admits");
  const { admitted: names } = admits(guestPlatform, rows.map((r) => r.platform));
  const admitted = rows.filter((r) => names.includes(r.platform));
  if (admitted.length > 1) {
    throw new Error(
      `bundle "${bundle}" records more than one rootfs this host's guest platform ` +
        `${guestPlatform} runs (${admitted.map((r) => r.platform).join(", ")}); keep one`,
    );
  }
  return admitted[0] ?? null;
}

/**
 * The exact command that records `bundle`'s rootfs, for refusal messages.
 * `pulls` is whether its image may be pulled from a registry (`pullable`):
 * when it may not, the command names the layout it is imported from.
 */
export function importCommand(bundle, dir, symlinks = DEFAULT_SYMLINKS, pulls = true) {
  const parts = ["cloister runtime import", "--bundle", bundle];
  if (dir && dir !== ".") parts.push("--dir", dir);
  // Optional since cloister-727354: without it the pinned image is pulled
  // from its registry. A local build is never pulled (ADR-0083 §4).
  parts.push(pulls ? "[--layout <oci-layout-dir>]" : "--layout <oci-layout-dir>");
  if (symlinks !== DEFAULT_SYMLINKS) parts.push("--symlinks", symlinks);
  return parts.join(" ");
}

/**
 * Record an import result in the lock text. Pure: returns the new text and
 * whether anything changed (idempotent — re-importing the same image with the
 * same policy yields the same rootfs and an unchanged lock). A lock that
 * changes is written in this cloister's format (`lockText`), whatever format
 * it was read in.
 *
 * Adds or replaces ONLY the row(s) for `platform`: every row whose platform
 * overlaps it (`linux/arm64` and `linux/arm64/v8`, which one host would both
 * select) is replaced, so a re-import repairs what plan would refuse as
 * ambiguous. Every other platform's row is kept.
 *
 * Refuses when the lock does not pin `bundle`'s image, the import was of a
 * different image than the one pinned in THIS text (callers pass the lock as
 * re-read after the import, so a pin that moved meanwhile is caught), or the
 * importer reported no platform.
 *
 * @param {string} current the lock's text
 * @param {{cluster: object, bundle: string, image: string, rootfs: string, symlinks: string, platform: string}} rec
 *   `cluster` is the validated cluster, which says which image the bundle runs
 * @param {(platform: string, candidates: string[]) => {admitted: string[], overlapping: string[]}} admits
 *   answers platform overlap (the host runtime's `platform-admits`); needed only to replace rows
 * @returns {{text: string, changed: boolean, previous: string|null}}
 */
export function recordRootfs(current, { cluster, bundle, image, rootfs, symlinks, platform }, admits) {
  const lock = readLockText(current, "cluster.lock.toml");
  const pin = lockedPin(lock, bundle, cluster);
  const oci = pin.oci;
  if (oci === null) throw new Error(pin.why);
  const missing = digestMissing(pin, bundle);
  if (missing !== null) throw new Error(missing);
  if (image !== oci.digest) {
    throw new Error(
      `--image ${image} is not bundle "${bundle}"'s locked image ${oci.digest}; ` +
        `the rootfs recorded in the lock must come from the pinned image`,
    );
  }
  if (!isBlake3Digest(rootfs)) {
    throw new Error(`the importer returned rootfs ${JSON.stringify(rootfs)}, not a blake3-256 digest`);
  }
  if (!isPlatform(platform)) {
    throw new Error(
      `the importer reported no platform for the rootfs it built (${JSON.stringify(platform)}); ` +
        `the rootfs was NOT recorded, because a row must say which platform it is for`,
    );
  }
  if (!SYMLINK_MODES.includes(symlinks)) {
    throw new Error(`--symlinks must be one of ${SYMLINK_MODES.join(", ")}, not ${JSON.stringify(symlinks)}`);
  }
  const row = { platform, digest: rootfs, image };
  if (symlinks !== DEFAULT_SYMLINKS) row.symlinks = symlinks;

  const rows = oci[ROOTFS_KEY] ?? [];
  if (typeof admits !== "function") throw new Error("internal: recordRootfs needs admits");
  const { overlapping } = admits(
    platform,
    rows.map((r) => r.platform),
  );
  const replaced = rows.filter((r) => overlapping.includes(r.platform));
  const [only] = replaced;
  if (
    replaced.length === 1 &&
    only.platform === platform &&
    only.digest === rootfs &&
    only.image === image &&
    (only.symlinks ?? DEFAULT_SYMLINKS) === symlinks
  ) {
    return { text: current, changed: false, previous: only.digest };
  }
  const next = rows.filter((r) => !replaced.includes(r));
  next.push(row);
  next.sort((x, y) => (x.platform < y.platform ? -1 : x.platform > y.platform ? 1 : 0));
  oci[ROOTFS_KEY] = next;
  return {
    text: lockText(lock),
    changed: true,
    previous: replaced.length ? replaced.map((r) => r.digest).join(", ") : null,
  };
}
