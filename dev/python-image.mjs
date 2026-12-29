// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The image the checks beside this file run Python in: the one the bundles of
// test/e2e/compose-hold/cluster.toml run, as that file pins it, so a new
// digest is written there alone.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readCluster } from "../cli/lib/cluster/cluster-directory.mjs";

const CLUSTER = resolve(dirname(fileURLToPath(import.meta.url)), "../test/e2e/compose-hold");

/** The image, by its digest. */
export async function pythonImage() {
  const images = new Set((await readCluster(CLUSTER)).bundles.map((bundle) => bundle.kind.external.image));
  if (images.size !== 1) throw new Error(`${CLUSTER}/cluster.toml runs ${images.size} images, and the checks run the one it names`);
  return [...images][0];
}
