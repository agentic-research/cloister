// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The dolt-grpc-demo locks are committed (cloister-2af014): the images are
// built reproducibly, so a clean build pins the same digests. These tests hold
// the COMMITTED locks to what the demo declares, through the real lock readers:
//   - every microvm bundle's image is pinned by sha256 on the row of the
//     reference it declares ([[localBuilds]] for an image the demo builds,
//     [[images]] for a published one, ADR-0083), with a linux/arm64 rootfs
//     row imported from that pin, which `runtime plan` selects;
//   - the orders image is the same in both demos (same build, same digest);
//   - the published dolt pin is the digest build.sh pulls, and the one the
//     k8s manifest runs;
//   - each locally built bundle's cluster.toml entryPoint is the command its
//     apko config declares (the image and the plan cannot drift apart).
// Whether a rebuild reproduces the pins needs melange + apko + a container
// runtime, so it is `task demo:images:check`, not part of `task lint`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";

import { readLock } from "../../lib/cluster/lockfile.mjs";
import { parse as parseYaml } from "yaml";

import { planFromToml } from "../../commands/runtime-plan.mjs";
import { lockedPin, rootfsRows } from "../../lib/runtime/rootfs-lock.mjs";
import { isSha256Digest } from "../../lib/oci-artifact.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { objectIn, objectsIn } from "../fixtures/parsed.mjs";
import { tableAdmits } from "../fixtures/platform-admits-table.mjs";

const ADMITS = tableAdmits({
  "linux/arm64": { admitted: ["linux/arm64", "linux/arm64/v8"], overlapping: ["linux/arm64", "linux/arm64/v8"] },
});

const DEMO = join(import.meta.dirname, "../../../tools/dolt-grpc-demo");
const DEMOS = ["microvm", "microvm-published"];
const ARM = "linux/arm64";

/** One demo: its cluster.toml (text, and validated), its lock, and its microvm bundles as written. */
async function demo(name) {
  const dir = join(DEMO, name);
  const toml = readFileSync(join(dir, "cluster.toml"), "utf8");
  const lock = readLock(join(dir, "cluster.lock.toml"));
  const cluster = await parseTomlToCluster(toml);
  const bundles = parseToml(toml).bundles.filter((b) => b.external?.executionMode === "microvm");
  return { dir, toml, lock, cluster, bundles };
}

for (const name of DEMOS) {
  test(`${name}: the committed lock pins every microvm bundle's declared image with a linux/arm64 row that plan selects`, async () => {
    const { toml, lock, cluster, bundles } = await demo(name);
    assert.ok(bundles.length > 0);
    for (const bundle of bundles) {
      const pin = lockedPin(lock, bundle.name, cluster);
      assert.ok(pin.oci, pin.why);
      assert.equal(pin.oci.ref, bundle.external.image, `${bundle.name}'s row is keyed by its declared image`);
      assert.ok(isSha256Digest(pin.oci.digest), `${bundle.name} is pinned by sha256`);
      const arm = rootfsRows(pin, bundle.name).find((r) => r.platform === ARM);
      assert.ok(arm, `${bundle.name} has a ${ARM} row`);
      assert.equal(arm.image, pin.oci.digest, `${bundle.name}'s row was imported from the pin`);
      const plan = await planFromToml(toml, lock, {
        bundle: bundle.name,
        workspace: "/w",
        controlSocket: `/tmp/${bundle.name}.sock`,
        env: "local",
        channelDir: "/tmp/ch",
        rootfsInCas: () => ({ present: true, casRoot: "/cas" }),
        guestPlatform: () => ARM, platformAdmits: ADMITS,
      });
      // The plan carries the row's rootfs, not the image digest.
      assert.equal(plan.artifact.digest, arm.digest);
    }
  });
}

test("the orders image is the same build in both demos", async () => {
  const [a, b] = await Promise.all(DEMOS.map(async (n) => {
    const { lock, cluster } = await demo(n);
    return lockedPin(lock, "orders", cluster);
  }));
  assert.equal(a.oci.digest, b.oci.digest);
  assert.deepEqual(rootfsRows(a, "orders"), rootfsRows(b, "orders"));
});

test("the published dolt pin is the digest build.sh pulls and k8s/dolt.yaml runs", async () => {
  const { lock, cluster } = await demo("microvm-published");
  const dolt = lockedPin(lock, "dolt", cluster);
  assert.equal(dolt.kind, "images", "the published image names its registry, so [[images]] pins it");
  const pin = dolt.oci.digest;
  const buildSh = readFileSync(join(DEMO, "microvm-published/build.sh"), "utf8");
  assert.ok(buildSh.includes(`DOLT_DIGEST=${pin}`), "build.sh pulls the pinned digest");
  const deployment = objectIn(objectsIn(readFileSync(join(DEMO, "k8s/dolt.yaml"), "utf8")), "Deployment", "dolt");
  const images = deployment.spec.template.spec.containers.map((container) => container.image);
  assert.ok(images.some((image) => image.endsWith(`@${pin}`)), `k8s/dolt.yaml runs the pinned digest: ${images.join(", ")}`);
});

// ── the image's entrypoint is the plan's ─────────────────────────────────

/**
 * The entrypoint apko-<bundle>.yaml declares. Only a bundle the demo builds
 * itself has one: its image names neither a registry nor a digest, so it is a
 * local build, which the lock pins in [[localBuilds]] (ADR-0083 §2).
 */
function apkoEntrypoint(bundle) {
  const text = readFileSync(join(DEMO, "microvm", `apko-${bundle}.yaml`), "utf8");
  return parseYaml(text)?.entrypoint?.command ?? null;
}
const builtLocally = (lock, cluster, b) => lockedPin(lock, b.name, cluster).kind === "localBuilds";

/** Built bundles whose cluster.toml entryPoint differs from their apko entrypoint. */
function entrypointDrift(lock, cluster, bundles) {
  const drift = [];
  for (const b of bundles.filter((x) => builtLocally(lock, cluster, x))) {
    const command = apkoEntrypoint(b.name);
    if (command !== b.external.entryPoint) {
      drift.push(`${b.name}: cluster.toml entryPoint ${b.external.entryPoint}, apko-${b.name}.yaml entrypoint ${command}`);
    }
  }
  return drift;
}

for (const name of DEMOS) {
  test(`${name}: every locally built bundle's entryPoint is its apko entrypoint`, async () => {
    const { lock, cluster, bundles } = await demo(name);
    assert.ok(bundles.some((b) => builtLocally(lock, cluster, b)), "at least one bundle is built by apko here");
    assert.deepEqual(entrypointDrift(lock, cluster, bundles), []);
  });
}

test("the entrypoint rail catches a drift", async () => {
  const { lock, cluster, bundles } = await demo("microvm");
  const drifted = bundles.map((b) => (b.name === "orders" ? { ...b, external: { ...b.external, entryPoint: "/orders" } } : b));
  assert.deepEqual(entrypointDrift(lock, cluster, drifted), ["orders: cluster.toml entryPoint /orders, apko-orders.yaml entrypoint /usr/bin/orders"]);
});
