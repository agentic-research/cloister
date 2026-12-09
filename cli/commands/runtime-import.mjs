// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister runtime import --bundle <name> [--dir <cluster>] [--layout <dir>]
//  [--image sha256:…] [--symlinks preserve|refuse|resolve]` (cloister-991e65).
//
// With --layout the image comes from an on-disk OCI layout; without it, the
// lock's pinned `[registry/]repository@sha256:…` is pulled through LLO's
// in-process importer (anonymous HTTPS; cloister-727354), which reads a name
// with no registry as Docker Hub's and verifies every byte against the
// digest. A local build is never pulled: it comes from its layout. Either way
// it lands in the CAS the provider record names, re-attached first.
//
// Imports the bundle's PINNED image (from a layout or its registry) into the
// microVM CAS (through the host runtime's `import-oci`, i.e. LLO's importer)
// and records the resulting rootfs in cluster.lock.toml beside the image pin,
// which is what `runtime plan` and `cluster up` run.
//
// The image is the one every placement runs for the bundle, which cluster.toml
// decides (ADR-0083 §1), and its pin is the lock row that decided it
// (lockedPin): `[[images]]` or `[[localBuilds]]` for an operator's image, a
// producer's `[[inputs.<input>.ociBundles]]` row, or an input's
// `[inputs.<input>.oci]`. The rootfs is recorded on that same row. `--image`
// may be omitted (it is derived from the lock); if given it must equal that
// digest, so the recorded rootfs can only ever come from the pinned image.
//
// The row is recorded under the platform LLO reports for the image it
// imported (`image.platform`, from the digest-verified config), never one the
// CLI assumes; importing on one platform adds or replaces only that
// platform's row (cloister-1c4ef5).
//
// Idempotent: the same image and symlink policy give the same rootfs, and an
// unchanged lock is not rewritten.
//
// Without --bundle, `runtime import` is the raw importer (cli/index.mjs) and
// writes nothing.

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseToml } from "smol-toml";

import { runCompatibilityJson } from "../lib/runtime/compatibility-client.mjs";
import { prepareCas } from "../lib/runtime/cas-root.mjs";
import { writeGeneratedFile } from "../lib/atomic-write.mjs";
import { imageName, isSha256Digest } from "../lib/oci-artifact.mjs";
import { parseTomlToCluster } from "../lib/cluster/toml-to-cluster.mjs";
import {
  DEFAULT_SYMLINKS,
  SYMLINK_MODES,
  lockedOci,
  lockedPin,
  pinDigestRemedy,
  recordRootfs,
} from "../lib/runtime/rootfs-lock.mjs";
import { queryPlatformAdmits } from "../lib/runtime/guest-platform.mjs";
import { formatPlatform } from "../lib/runtime/platform.mjs";

export class ImportUsageError extends Error {}

export function parseImportArgs(argv) {
  const out = { bundle: null, dir: ".", layout: null, image: null, symlinks: DEFAULT_SYMLINKS };
  const flags = { "--bundle": "bundle", "--dir": "dir", "--layout": "layout", "--image": "image", "--symlinks": "symlinks" };
  for (let i = 0; i < argv.length; i += 1) {
    const key = flags[argv[i]];
    if (!key) throw new ImportUsageError(`unknown argument ${JSON.stringify(argv[i])}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new ImportUsageError(`${argv[i]} requires a value`);
    out[key] = value;
    i += 1;
  }
  if (!out.bundle) throw new ImportUsageError("--bundle is required");
  // No --layout: pull the pinned image from its registry (cloister-727354).
  if (!SYMLINK_MODES.includes(out.symlinks)) {
    throw new ImportUsageError(`--symlinks must be one of ${SYMLINK_MODES.join(", ")}`);
  }
  return out;
}

/**
 * The registry reference for a lock-pinned image (`pin`, a `lockedPin`
 * result): `[registry/]repository@digest`. Only a digest pin is pulled, so
 * what is fetched is exactly what the lock pins, as compose pulls an image
 * written by digest (ADR-0083 §4):
 *   - an `[[images]]` row is pulled by its declared reference's registry and
 *     repository, without its tag, at the row's digest;
 *   - an input's row is pulled by its identifier, which must be a repository
 *     name with no tag or digest of its own;
 *   - a name with no registry is Docker Hub's, as Docker reads it, and LLO's
 *     importer reads it the same way;
 *   - a local build is never pulled, and is refused here: it is imported
 *     from its layout.
 * LLO pulls anonymously over HTTPS and verifies every byte against the
 * digest; a private image is refused by its registry and reported as such
 * (no credentials in this slice).
 */
export function registryReference(bundle, pin) {
  const { oci, kind, table } = pin;
  if (kind === "localBuilds") {
    throw new Error(
      `bundle "${bundle}" runs ${oci.ref}, a local build: it names no registry and writes no digest, and no ` +
        `registry is asked for one (ADR-0083 §2, §4); import it from its OCI layout with --layout`,
    );
  }
  let name;
  if (kind === "images") {
    name = imageName(oci.ref);
  } else {
    name = typeof oci.identifier === "string" ? oci.identifier.trim() : "";
    if (!name) {
      throw new Error(`bundle "${bundle}" has no ${table} identifier to pull from`);
    }
    const lastSegment = name.slice(name.lastIndexOf("/") + 1);
    if (name.includes("@") || lastSegment.includes(":")) {
      throw new Error(
        `bundle "${bundle}"'s identifier ${JSON.stringify(name)} carries a tag or digest of its own; ` +
          `a registry pull uses only the bare repository name plus the locked digest`,
      );
    }
  }
  if (!isSha256Digest(oci.digest)) {
    throw new Error(
      `bundle "${bundle}" is not pinned by an immutable sha256 digest (${JSON.stringify(oci.digest)}); ` +
        `an unpinned or tag-only image is never pulled`,
    );
  }
  return `${name}@${oci.digest}`;
}

/**
 * @param {string[]} argv
 * @param {{log?, errLog?, env?, importOci?: (args: string[]) => any}} deps
 *   `importOci` runs the host runtime's importer and returns its JSON record
 *   (injected by tests).
 */
export async function main(argv, deps = {}) {
  const log = deps.log ?? console.log;
  const errLog = deps.errLog ?? console.error;
  const env = deps.env ?? process.env;
  let args;
  try {
    args = parseImportArgs(argv);
  } catch (error) {
    errLog(`cloister runtime import: ${error.message}`);
    return 2;
  }
  try {
    // The CAS the import lands in: the recorded one, re-attached if a reboot
    // detached it; a disagreeing CLOISTER_CAS_ROOT is refused here, not after
    // a download (cloister-727354).
    (deps.prepareCas ?? prepareCas)({ env, warn: errLog });
    const lockPath = resolve(args.dir, "cluster.lock.toml");
    if (!existsSync(lockPath)) {
      throw new Error(`no cluster.lock.toml in ${resolve(args.dir)}; --bundle records into the cluster's lock`);
    }
    // Which image the bundle runs is cluster.toml's to say (ADR-0083 §1), so
    // the import reads it as `runtime plan` does.
    const clusterPath = resolve(args.dir, "cluster.toml");
    if (!existsSync(clusterPath)) {
      throw new Error(`no cluster.toml in ${resolve(args.dir)}; it says which image bundle "${args.bundle}" runs`);
    }
    const cluster = await parseTomlToCluster(readFileSync(clusterPath, "utf8"));
    if (!cluster.bundles.some((b) => b.name === args.bundle)) {
      throw new Error(`bundle ${JSON.stringify(args.bundle)} is not declared in ${clusterPath}`);
    }
    const lockText = readFileSync(lockPath, "utf8");
    const pin = lockedPin(parseToml(lockText), args.bundle, cluster);
    const oci = pin.oci;
    if (oci === null) throw new Error(pin.why);
    if (!oci.digest) {
      throw new Error(
        `cluster.lock.toml pins no digest for bundle "${args.bundle}"'s image (${pin.table} digest); ` +
          `${pinDigestRemedy(pin)} before importing`,
      );
    }
    const image = args.image ?? oci.digest;
    if (image !== oci.digest) {
      throw new Error(
        `--image ${image} is not bundle "${args.bundle}"'s locked image ${oci.digest}; ` +
          `the rootfs recorded in the lock must come from the pinned image`,
      );
    }
    const importOci = deps.importOci ?? ((a) => runCompatibilityJson(a, { env }).data);
    const source = args.layout
      ? ["--layout", args.layout, "--image", image]
      : ["--from-registry", registryReference(args.bundle, pin)];
    const record = importOci(["import-oci", ...source, "--symlinks", args.symlinks]);
    const algorithm = record?.rootfs?.algorithm;
    const value = record?.rootfs?.value;
    const rootfs = `${algorithm}:${value}`;
    // What LLO selected and built, from the image's own config. Absent or
    // malformed: recordRootfs refuses, and nothing is recorded.
    const platform = formatPlatform(record?.image?.platform);
    // The import can take a while. Record into the lock as it is NOW, not the
    // text read before it: if the pin moved meanwhile (a resolve, an edit),
    // recordRootfs refuses — this rootfs is not from the image now pinned.
    const current = readFileSync(lockPath, "utf8");
    if (lockedOci(parseToml(current), args.bundle, cluster)?.digest !== image) {
      throw new Error(
        `bundle "${args.bundle}"'s pin changed in cluster.lock.toml while importing ` +
          `(was ${image}); the rootfs was NOT recorded. Re-run the import against the new pin.`,
      );
    }
    const result = recordRootfs(current, {
      cluster,
      bundle: args.bundle,
      image,
      rootfs,
      symlinks: args.symlinks,
      platform,
    }, deps.platformAdmits ?? ((p, c) => queryPlatformAdmits(p, c, { env })));
    if (result.changed) {
      writeGeneratedFile(lockPath, result.text);
      log(
        `cloister runtime import: ${args.bundle} (${platform}): ${image} → ${rootfs}` +
          (result.previous ? ` (replaces ${result.previous})` : "") +
          `; recorded in ${lockPath}`,
      );
    } else {
      log(`cloister runtime import: ${args.bundle} (${platform}): ${image} → ${rootfs}; already recorded`);
    }
    return 0;
  } catch (error) {
    errLog(`cloister runtime import: ${error.message}`);
    return 1;
  }
}
