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
// The flat shape before cloister-1c4ef5 (`rootfs = "blake3-256:…"`,
// `rootfsImage`, `rootfsSymlinks`) is refused by name and never migrated: it
// does not say which platform its rootfs is for. A re-import replaces it.
//
// The source of the import is an on-disk OCI layout or the pinned image pulled
// from its registry (cloister-727354). The source changes where the blobs come
// from, not this record: both give the same rootfs.

import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { isPlatform } from "./platform.mjs";
import { bundleImageSource, imageName, linkedImages, ociBundleClaims, ociPins, parseImageRef } from "../oci-artifact.mjs";
import { inputHosts } from "../cluster/hosts.mjs";
// The lock's keys for these rows are core's, with the rule that carries them
// across a regeneration (ADR-0081).
import { imageTable, LEGACY_ROOTFS_KEYS as LEGACY_KEYS, ROOTFS_KEY } from "../cluster/lockfile.mjs";

export const DEFAULT_SYMLINKS = "preserve";
export const SYMLINK_MODES = Object.freeze(["preserve", "refuse", "resolve"]);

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
 * one every placement runs (`bundleImageSource`, ADR-0083 §1), and its pin
 * is the row that decided it (`kind`):
 *
 *   - `images` / `localBuilds`: the operator's image, by the reference
 *     declared, in `[[images]]`, or in `[[localBuilds]]` for a local build
 *     (`imageTable`);
 *   - `ociBundles`: a multi-image producer's `[[inputs.<input>.ociBundles]]`
 *     row naming the bundle;
 *   - `oci`: `[inputs.<input>.oci]`, of the first input by name of those
 *     that run in the bundle and name its image.
 *
 * Every pin row has a digest and the bundle's imported rootfs rows, so
 * everything that reads or records a pin treats them alike, and an import
 * records its rows on whichever row this returns. `table` and `rows` name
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
  if (!Array.isArray(cluster?.bundles)) {
    throw new Error("internal: lockedPin reads the image a bundle runs from its cluster, and none was given");
  }
  const declared = cluster.bundles.find((candidate) => candidate.name === bundle);
  const { ociByInput, ociByBundle, images } = ociPins(lock);
  const hosted = inputHosts(cluster.inputs ?? [], cluster.bundles).byHost.get(bundle) ?? [];
  const source = bundleImageSource(declared?.kind?.external?.image ?? "", hosted, ociByInput, bundle, ociByBundle, images);
  if (source === null) {
    const linked = linkedImages(hosted, ociByInput);
    const why = linked.size > 1
      ? `the inputs that run in it name ${linked.size} images (` +
        `${[...linked].map(([ref, names]) => `${names.join(", ")}: ${ref}`).join("; ")}), and a bundle runs one: ` +
        `declare its image (ADR-0038, ADR-0089 §5)`
      : `no input that runs in it has an image pinned in cluster.lock.toml. Declare its image, or run ` +
        `\`cloister cluster resolve\` (ADR-0083 §1)`;
    return absent(`bundle "${bundle}" has no image to run: it declares no [bundles.external] image, and ${why}`);
  }
  if (source.by === "producer") {
    const claim = ociBundleClaims(lock).get(bundle);
    const of = `(bundle "${bundle}")`;
    return {
      oci: claim.row,
      kind: "ociBundles",
      image: String(claim.row.identifier ?? ""),
      table: `[[inputs.${claim.input}.ociBundles]] ${of}`,
      rows: `[[inputs.${claim.input}.ociBundles.${ROOTFS_KEY}]] ${of}`,
      why: null,
    };
  }
  if (source.by === "input") {
    return {
      oci: lock.inputs[source.input].oci,
      kind: "oci",
      image: String(lock.inputs[source.input].oci.identifier ?? ""),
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
 * A row whose digest is not the one the reference writes is refused: the
 * declaration's digest is what runs.
 */
function operatorPin(lock, bundle, ref) {
  const table = imageTable(ref);
  const of = `(ref ${JSON.stringify(ref)})`;
  const rows = Array.isArray(lock?.[table]) ? lock[table] : [];
  const row = rows.find((candidate) => candidate?.ref === ref) ?? null;
  const written = parseImageRef(ref).digest;
  const runs = `bundle "${bundle}" runs image ${ref}`;
  if (row === null) {
    // Where the microVM placement read a bundle's image before ADR-0083's
    // 2026-12-09 amendment: an input named after the bundle, which a lock
    // could hold with no such input declared. Matched by the image's name.
    const old = lock?.inputs?.[bundle]?.oci;
    const held = old && old.identifier === imageName(ref)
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
        `row with ref = ${JSON.stringify(ref)} and digest = its OCI layout's manifest digest` +
        (held ? `. ${held}; move that row's digest and rootfs rows to the [[localBuilds]] row` : ""),
    );
  }
  // Only an [[images]] row can disagree with a written digest: a reference
  // written by digest is not a local build.
  if (written && row.digest !== written) {
    return absent(
      `${runs}, which writes digest ${written}, but cluster.lock.toml records ${JSON.stringify(row.digest)} for it ` +
        `([[images]] ${of}). The digest the declaration writes is what runs: run \`cloister cluster resolve\``,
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
 * How to record the digest a pin row lacks: a local build's is recorded from
 * the build (no registry is asked for it), every other image's by resolve.
 */
export function pinDigestRemedy(pin) {
  return pin?.kind === "localBuilds" ? "record the digest of the build to run" : "run `cloister cluster resolve`";
}

/** The row `bundle`'s image is pinned by (see `lockedPin`), or null when the lock has none. */
export function lockedOci(lock, bundle, cluster) {
  return lockedPin(lock, bundle, cluster).oci;
}

/** The flat, platform-less keys `oci` carries (`rootfsImage`, `rootfsSymlinks`). */
function legacyKeysIn(oci) {
  return LEGACY_KEYS.filter((k) => oci?.[k] !== undefined);
}

/** True when `oci` carries the flat, platform-less rootfs shape and no rows. */
function isLegacyShape(oci) {
  return !Array.isArray(oci?.[ROOTFS_KEY]) &&
    (typeof oci?.[ROOTFS_KEY] === "string" || legacyKeysIn(oci).length > 0);
}

/**
 * Refuse rows AND flat keys in one pin. Neither shape can be trusted over the
 * other (a hand merge, or an old writer touching a new lock), and an import
 * must not collapse them: that would drop other platforms' rows.
 */
function assertNotMixed(pin, bundle) {
  const stray = legacyKeysIn(pin?.oci);
  if (Array.isArray(pin?.oci?.[ROOTFS_KEY]) && stray.length > 0) {
    throw new Error(
      `bundle "${bundle}" records BOTH ${pin.rows} rows and the old flat ` +
        `key(s) ${stray.join(", ")} in ${pin.table}. A lock holds one shape; the rows are ` +
        `the current one. Remove ${stray.join(" and ")} from ${pin.table} by hand, after ` +
        `checking the rows are what you expect.`,
    );
  }
}

/**
 * The recorded rootfs rows on `pin` (a `lockedPin` result) for `bundle`:
 * `[{platform, digest, image, symlinks}]`, empty when none is recorded.
 *
 * Checked here, for every row: that `rootfs` is a list; that `platform` is
 * `os/architecture[/variant]` and appears once; and that `symlinks` is a
 * known mode — so a hand-edited value is refused before it is echoed into a
 * command line. NOT checked here: `digest` (blake3-256) and `image` (equal to
 * the pin), which `runtime plan` checks on the row it selects.
 *
 * Refuses by name the flat pre-cloister-1c4ef5 shape (with the command that
 * replaces it) and a mix of rows and flat keys.
 */
export function rootfsRows(pin, bundle, { dir } = {}) {
  const oci = pin?.oci;
  assertNotMixed(pin, bundle);
  if (!oci || oci[ROOTFS_KEY] === undefined && !isLegacyShape(oci)) return [];
  if (isLegacyShape(oci)) {
    const symlinks = SYMLINK_MODES.includes(oci.rootfsSymlinks) ? oci.rootfsSymlinks : DEFAULT_SYMLINKS;
    throw new Error(
      `bundle "${bundle}" records its rootfs in the old flat shape (${pin.table} ` +
        `${ROOTFS_KEY} = "…" / rootfsImage), which does not say which platform it is for, so it ` +
        `is not migrated. Re-import on each platform you run it on; that replaces it with ` +
        `${pin.rows}:\n  ${importCommand(bundle, dir, symlinks, pullable(pin))}`,
    );
  }
  const rows = oci[ROOTFS_KEY];
  if (!Array.isArray(rows)) {
    throw new Error(`bundle "${bundle}"'s ${pin.table} ${ROOTFS_KEY} must be a list of rows`);
  }
  const seen = new Set();
  return rows.map((row, i) => {
    const where = `${pin.rows} row ${i + 1}`;
    if (!isPlatform(row?.platform)) {
      throw new Error(`${where} has platform ${JSON.stringify(row?.platform)}, not os/architecture[/variant]`);
    }
    if (seen.has(row.platform)) {
      throw new Error(`${where} repeats platform ${row.platform}; each platform has one row`);
    }
    seen.add(row.platform);
    const symlinks = row.symlinks ?? DEFAULT_SYMLINKS;
    if (!SYMLINK_MODES.includes(symlinks)) {
      throw new Error(
        `${where} records symlinks = ${JSON.stringify(symlinks)}; it must be one of ${SYMLINK_MODES.join(", ")}`,
      );
    }
    return { platform: row.platform, digest: row.digest, image: row.image ?? null, symlinks };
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
 * same policy yields the same rootfs and an unchanged lock).
 *
 * Adds or replaces ONLY the row(s) for `platform`: every row whose platform
 * overlaps it (`linux/arm64` and `linux/arm64/v8`, which one host would both
 * select) is replaced, so a re-import repairs what plan would refuse as
 * ambiguous. Every other platform's row is kept. A flat pre-cloister-1c4ef5
 * record is replaced (the fresh import says which platform it is for; the old
 * one did not). Rows mixed with flat keys are refused, never collapsed.
 *
 * Refuses when the lock does not pin `bundle`'s image, the import was of a
 * different image than the one pinned in THIS text (callers pass the lock as
 * re-read after the import, so a pin that moved meanwhile is caught), or the
 * importer reported no platform.
 *
 * @param {string} lockText
 * @param {{cluster: object, bundle: string, image: string, rootfs: string, symlinks: string, platform: string}} rec
 *   `cluster` is the validated cluster, which says which image the bundle runs
 * @param {(platform: string, candidates: string[]) => {admitted: string[], overlapping: string[]}} admits
 *   answers platform overlap (the host runtime's `platform-admits`); needed only to replace rows
 * @returns {{text: string, changed: boolean, previous: string|null}}
 */
export function recordRootfs(lockText, { cluster, bundle, image, rootfs, symlinks, platform }, admits) {
  const lock = parseToml(lockText);
  const pin = lockedPin(lock, bundle, cluster);
  const oci = pin.oci;
  if (oci === null) throw new Error(pin.why);
  if (typeof oci.digest !== "string" || oci.digest === "") {
    throw new Error(
      `cluster.lock.toml pins no digest for bundle "${bundle}"'s image (${pin.table} digest); ` +
        `${pinDigestRemedy(pin)} before importing`,
    );
  }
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

  assertNotMixed(pin, bundle);
  if (isLegacyShape(oci)) {
    const previous = typeof oci[ROOTFS_KEY] === "string" ? oci[ROOTFS_KEY] : null;
    for (const key of LEGACY_KEYS) delete oci[key];
    oci[ROOTFS_KEY] = [row];
    return { text: stringifyToml(lock), changed: true, previous };
  }
  const rows = Array.isArray(oci[ROOTFS_KEY]) ? oci[ROOTFS_KEY] : [];
  if (typeof admits !== "function") throw new Error("internal: recordRootfs needs admits");
  const { overlapping } = admits(
    platform,
    rows.map((r) => r?.platform).filter((p) => typeof p === "string"),
  );
  const replaced = rows.filter((r) => overlapping.includes(r?.platform));
  const [only] = replaced;
  if (
    replaced.length === 1 &&
    only.platform === platform &&
    only.digest === rootfs &&
    only.image === image &&
    (only.symlinks ?? DEFAULT_SYMLINKS) === symlinks
  ) {
    return { text: lockText, changed: false, previous: only.digest };
  }
  const next = rows.filter((r) => !replaced.includes(r));
  next.push(row);
  next.sort((x, y) => (x.platform < y.platform ? -1 : x.platform > y.platform ? 1 : 0));
  oci[ROOTFS_KEY] = next;
  return {
    text: stringifyToml(lock),
    changed: true,
    previous: replaced.length ? replaced.map((r) => r.digest).join(", ") : null,
  };
}
