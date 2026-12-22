#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pin the demo's OCI layouts into its cluster.lock.toml (cloister-991e65,
// cloister-2af014). Usage: node pin-layouts.mjs <bundle>=<layout-dir> ...
//
// The images are built reproducibly (build-images.sh), so the digests are the
// same on every checkout and the lock is committed. Each bundle's image is
// recorded by the reference its `[bundles.external] image` declares, in the
// lock's table for it (ADR-0083, amended 2026-12-09): `[[localBuilds]]` for a
// local build, `[[images]]` for one that names a registry or is written by
// digest. Each digest is read from the layout's own index.json rather than
// from any build log. Every rootfs row already recorded for an unchanged
// digest (one per platform) is kept, so a rebuild that reproduces the pins
// leaves the lock byte-for-byte unchanged.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { imageTable, IMAGE_TABLES, LOCK_SCHEMA, previousLock, writeLockfile } from "../../../cli/lib/cluster/lockfile.mjs";
import { parseTomlToCluster } from "../../../cli/lib/cluster/toml-to-cluster.mjs";

// Usage: node pin-layouts.mjs [--dir <cluster-dir>] <bundle>=<layout-dir | sha256:…> ...
//   <bundle>=<layout-dir>  pin a locally built layout's digest (from its index.json)
//   <bundle>=sha256:<hex>  pin a published image by digest, pulled later from its
//                          registry (`runtime import --bundle` with no --layout)
const argv = process.argv.slice(2);
const dirFlag = argv.indexOf("--dir");
const HERE = dirFlag >= 0
  ? resolve(argv.splice(dirFlag, 2)[1])
  : dirname(fileURLToPath(import.meta.url));
// Read as every command reads it (`parseTomlToCluster`): the lock writer keeps
// the row of each image the cluster declares, and finds them in the parser's
// cluster alone.
const cluster = await parseTomlToCluster(readFileSync(join(HERE, "cluster.toml"), "utf8"));
const lockPath = join(HERE, "cluster.lock.toml");

const rows = [];
for (const arg of argv) {
  // Split at the first "=", as a NAME=value environment string is: the bundle
  // is what comes before it, and the source, whose path may hold one, the rest.
  const at = arg.indexOf("=");
  if (at <= 0) throw new Error(`${JSON.stringify(arg)} is not <bundle>=<layout-dir | sha256:…>`);
  const bundle = arg.slice(0, at);
  const source = arg.slice(at + 1);
  const decl = cluster.bundles.find((b) => b.name === bundle);
  if (!decl) throw new Error(`bundle "${bundle}" is not declared in cluster.toml`);
  const image = decl.kind.external?.image ?? "";
  if (image === "") throw new Error(`bundle "${bundle}" declares no image ([bundles.external] image) to pin`);
  let digest;
  if (source.startsWith("sha256:")) {
    digest = source;
  } else {
    const index = JSON.parse(readFileSync(resolve(source, "index.json"), "utf8"));
    if (!Array.isArray(index.manifests) || index.manifests.length !== 1) {
      throw new Error(`${source}: expected exactly one manifest in index.json (build-images.sh builds one platform)`);
    }
    digest = index.manifests[0].digest;
  }
  rows.push({ bundle, table: imageTable(image), row: { ref: image, digest } });
}

const doc = {
  schema: LOCK_SCHEMA,
  cluster: cluster.metadata.name,
  version: cluster.metadata.version,
};
for (const table of IMAGE_TABLES) {
  const written = rows.filter((r) => r.table === table).map((r) => r.row);
  if (written.length > 0) doc[table] = written;
}
// A pin that moves is the demo no longer reproducing its committed lock (or a
// deliberate rebuild). Say so loudly before writing; git diff then shows it.
// The lock is read as the writer reads the one it replaces (`previousLock`).
const previous = previousLock(lockPath);
for (const { bundle, table, row } of rows) {
  const before = (Array.isArray(previous[table]) ? previous[table] : []).find((r) => r?.ref === row.ref)?.digest;
  if (before && before !== row.digest) {
    console.error(
      `pin-layouts: WARNING: ${bundle}'s pin changed: ${before} → ${row.digest}. If this was not a ` +
        "deliberate change to the image, the build did not reproduce the committed lock " +
        "(tools/dolt-grpc-demo/microvm/README.md, reproducibility limit).",
    );
  }
}

// The one lock writer: carries every rootfs row already recorded for an
// unchanged image, keeps the row of every other image cluster.toml declares,
// and writes atomically.
writeLockfile(lockPath, doc, cluster);
console.log(`pin-layouts: wrote ${lockPath}`);
for (const { bundle, row } of rows) console.log(`  ${bundle}: ${row.ref} ${row.digest}`);
