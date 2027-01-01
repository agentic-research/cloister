// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0083 §1–§3: every placement runs an image by the digest the lock pins.
//   - `cluster resolve` pins an operator image that names a registry, and
//     never looks up a bare name;
//   - compose and Kubernetes run the lock's digest;
//   - a committed render names each image it cannot pin.
//
// Run with: node --test cli/test/cluster/image-pins.test.mjs

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { lockedImages, parseImageRef, pinnedImage, registryApi } from "../../lib/oci-artifact.mjs";
import { ResolutionFailedError, operatorImagesToPin, resolveClusterInputs } from "../../lib/cluster/resolve-inputs.mjs";
import { emitCompose } from "../../lib/cluster/emit-compose.mjs";
import { lowerDir } from "../../commands/cluster.mjs";
import { generateClusterArtifacts } from "../../lib/cluster/generate.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { readLock } from "../../lib/cluster/lockfile.mjs";
import { bundleIn, editToml, headerOf, objectsIn } from "../fixtures/parsed.mjs";

const DIGEST = `sha256:${"e".repeat(64)}`;
const quiet = { log: () => {}, errLog: () => {} };

function inDir(files, run) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-image-pins-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return Promise.resolve(run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** A registry that answers a manifest HEAD with `digest`, recording each URL it is asked. */
function registry(digest, status = 200) {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(String(url));
    return { status, ok: status >= 200 && status < 300, headers: { get: (k) => (k.toLowerCase() === "docker-content-digest" ? digest : null) } };
  };
  return { asked, fetchImpl };
}

const RESOLVE_TOML = `
[metadata]
name = "pins"
version = "0.1.0"

[[bundles]]
name = "api"
kind = "external"
tier = "cluster"

[bundles.external]
image = "ghcr.io/acme/api:1.4"

[[bundles]]
name = "local"
kind = "external"
tier = "cluster"

[bundles.external]
image = "cloister:0.1.0"

[[bundles]]
name = "implied-hub"
kind = "external"
tier = "cluster"

[bundles.external]
image = "bitnami/redis:7"

[[bundles]]
name = "written"
kind = "external"
tier = "cluster"

[bundles.external]
image = "ghcr.io/acme/db@${DIGEST}"

[[bundles]]
name = "hub-written"
kind = "external"
tier = "cluster"

[bundles.external]
image = "bitnami/redis:7@${DIGEST}"

[[bundles]]
name = "cache"
kind = "external"
tier = "cluster"

[bundles.external]
image = "docker.io/redis:7"

[[bundles]]
name = "edge"
kind = "external"
tier = "cluster"

[bundles.external]
image = "ghcr.io/acme/edge"
`;

test("an image reference is split by Docker's rule", () => {
  const cases = [
    ["cloister:0.1.0", { registry: null, repository: "cloister", tag: "0.1.0", digest: null }],
    ["bitnami/redis:7", { registry: null, repository: "bitnami/redis", tag: "7", digest: null }],
    ["docker.io/redis:7", { registry: "docker.io", repository: "redis", tag: "7", digest: null }],
    ["localhost:5000/x:1", { registry: "localhost:5000", repository: "x", tag: "1", digest: null }],
    ["localhost/x", { registry: "localhost", repository: "x", tag: null, digest: null }],
    ["registry.k8s.io/e2e-test-images/agnhost:2.53", { registry: "registry.k8s.io", repository: "e2e-test-images/agnhost", tag: "2.53", digest: null }],
    [`ghcr.io/acme/db:1@${DIGEST}`, { registry: "ghcr.io", repository: "acme/db", tag: "1", digest: DIGEST }],
  ];
  for (const [ref, want] of cases) assert.deepEqual(parseImageRef(ref), want, ref);
  // Docker Hub's API is not at docker.io, and its one-component names are under library/.
  assert.deepEqual(registryApi("docker.io", "redis"), { host: "registry-1.docker.io", repository: "library/redis" });
  assert.deepEqual(registryApi("index.docker.io", "bitnami/redis"), { host: "registry-1.docker.io", repository: "bitnami/redis" });
  assert.deepEqual(registryApi("ghcr.io", "acme/api"), { host: "ghcr.io", repository: "acme/api" });
});

test("an image that names a registry is pinned; a bare or implied-Docker-Hub name never is", async () => {
  const refs = operatorImagesToPin(await parseTomlToCluster(RESOLVE_TOML));
  assert.deepEqual([...refs], [
    ["ghcr.io/acme/api:1.4", ["api"]],
    ["docker.io/redis:7", ["cache"]],
    ["ghcr.io/acme/edge", ["edge"]],
  ]);
  // A bare name would be read as Docker Hub's library/cloister, which anyone could publish.
  assert.equal(parseImageRef("cloister:0.1.0").registry, null);
  assert.equal(parseImageRef("bitnami/redis:7").registry, null);
});

test("cluster resolve records the registry's digest in [[images]], asking only that registry, and an image written by digest at that digest", async () => {
  await inDir({ "cluster.toml": RESOLVE_TOML }, async (dir) => {
    const { asked, fetchImpl } = registry(DIGEST);
    await resolveClusterInputs({ root: dir, fetchImpl, env: {}, ...quiet });
    const lock = readLock(join(dir, "cluster.lock.toml"));
    // The row of an image written by digest is where the microVM placement
    // records the rootfs it imports from it (ADR-0083, amended 2026-12-09).
    // One that names no registry is recorded too: its digest says which bytes
    // it is, and no registry is asked for it.
    assert.deepEqual(lock.images.map((row) => ({ ...row })), [
      { ref: `bitnami/redis:7@${DIGEST}`, digest: DIGEST },
      { ref: "docker.io/redis:7", digest: DIGEST },
      { ref: "ghcr.io/acme/api:1.4", digest: DIGEST },
      { ref: `ghcr.io/acme/db@${DIGEST}`, digest: DIGEST },
      { ref: "ghcr.io/acme/edge", digest: DIGEST },
    ]);
    // A local build has no row until one is recorded where it is built.
    assert.equal(lock.localBuilds, undefined);
    // Docker Hub is asked where Docker asks, and an image with no tag is `latest`.
    assert.deepEqual(asked, [
      "https://registry-1.docker.io/v2/library/redis/manifests/7",
      "https://ghcr.io/v2/acme/api/manifests/1.4",
      "https://ghcr.io/v2/acme/edge/manifests/latest",
    ]);
  });
});

test("an operator image the registry does not resolve is refused by name, and no lock is written", async () => {
  await inDir({ "cluster.toml": RESOLVE_TOML }, async (dir) => {
    const errors = [];
    await assert.rejects(
      resolveClusterInputs({ root: dir, fetchImpl: registry(null, 404).fetchImpl, env: {}, log: () => {}, errLog: (m) => errors.push(m) }),
      (e) => e instanceof ResolutionFailedError && /3 image\(s\) could not be pinned/.test(e.message),
    );
    assert.ok(errors.some((m) => /image ghcr\.io\/acme\/api:1\.4 \(bundle api\) has no digest: the registry probe returned "absent"/.test(m)), errors.join("\n"));
    assert.throws(() => readFileSync(join(dir, "cluster.lock.toml")), /ENOENT/);
  });
});

// The header a written YAML file starts with, its lines joined (headerOf).
const header = (yaml) => headerOf(yaml).join("\n");
// The image the one workload of a lowered manifest runs.
const workloadImage = (yaml) => objectsIn(yaml).find((o) => o.spec?.template).spec.template.spec.containers[0].image;
// The image a compose file runs for `service`.
const serviceImage = (yaml, service) => objectsIn(yaml)[0].services[service].image;

function composeCluster(image) {
  return {
    metadata: { name: "test", version: "0.0.1" },
    bundles: [{
      name: "cloister-router",
      description: "Test router",
      tier: "hypervisor",
      holdsCredential: [],
      workerdServiceName: "cloister",
      hypervisorRationale: "test",
      kind: { external: { image, args: [], env: [] } },
    }],
    wires: [],
    inputs: [],
    routes: [],
    gateway: {
      metadata: { name: "", version: "" },
      actor: { fingerprint: "", algorithm: "ed25519", pubkeyBinding: "", attestationRepo: "", tunnelEndpoint: "" },
      policy: { maxCertLifetimeSeconds: 0, requireInterlock: false, minAlgorithm: "" },
    },
    edges: [],
  };
}

test("compose runs the lock's digest for an operator image, and its header names an image it cannot pin", () => {
  const images = lockedImages({ images: [{ ref: "ghcr.io/acme/router:1.4", digest: DIGEST }] });
  const pinned = emitCompose(composeCluster("ghcr.io/acme/router:1.4"), new Map(), { images, warn: () => {} });
  assert.equal(serviceImage(pinned, "cloister-router"), `ghcr.io/acme/router:1.4@${DIGEST}`);
  assert.doesNotMatch(header(pinned), /Not pinned by digest/);

  const local = emitCompose(composeCluster("cloister:0.1"), new Map(), { images, warn: () => {} });
  assert.equal(serviceImage(local, "cloister-router"), "cloister:0.1");
  assert.match(header(local), /^Not pinned by digest, so each runs whatever its tag names when compose starts it \(ADR-0083\):\n {2}- cloister:0\.1 \(cloister-router\)$/m);
});

const LOWER_TOML = `
[metadata]
name = "shop"
version = "0.1.0"

[[bundles]]
name = "orders"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/orders:1"

[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "orders.yaml"
`;

test("a lowered Kubernetes workload runs the lock's digest, and says whether its image is pinned", async () => {
  const lock = `schema = "cloister/lockfile/v2"\n\n[[images]]\nref = "example.com/orders:1"\ndigest = "${DIGEST}"\n`;
  await inDir({ "cluster.toml": LOWER_TOML, "cluster.lock.toml": lock }, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const manifest = readFileSync(join(dir, "orders.yaml"), "utf8");
    assert.equal(workloadImage(manifest), `example.com/orders:1@${DIGEST}`);
    assert.match(header(manifest), /^Its image runs by the digest cluster\.lock\.toml pins \(ADR-0083\)\./m);
  });
  await inDir({ "cluster.toml": LOWER_TOML }, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const manifest = readFileSync(join(dir, "orders.yaml"), "utf8");
    assert.equal(workloadImage(manifest), "example.com/orders:1");
    assert.match(header(manifest), /^Its image example\.com\/orders:1 is not pinned by digest: it runs whatever its tag names\nwhen the pod starts\. `cloister cluster resolve` pins one that names a registry \(ADR-0083\)\.$/m);
  });
});

// A producer of several images says which bundle runs which (ADR-0038).
test("a bundle that runs the image a producer publishes for it is lowered by that row's digest, and its header says where it is recorded", async () => {
  const toml = editToml(LOWER_TOML, (doc) => {
    bundleIn(doc, "orders").external = {};
    doc.inputs = { shop: { ref: "file:///shop/server.json" } };
  });
  const lock = `schema = "cloister/lockfile/v2"\n\n[inputs.shop]\nref = "file:///shop/server.json"\nfetchedFrom = "file:///shop/server.json"\n\n` +
    `[[inputs.shop.ociBundles]]\nbundle = "orders"\nidentifier = "example.com/orders"\ndigest = "${DIGEST}"\n`;
  await inDir({ "cluster.toml": toml, "cluster.lock.toml": lock }, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const manifest = readFileSync(join(dir, "orders.yaml"), "utf8");
    assert.equal(workloadImage(manifest), `example.com/orders@${DIGEST}`);
    assert.ok(header(manifest).includes([
      "",
      'Its image is the one input "shop" publishes for it: cluster.lock.toml records',
      "it at [[inputs.shop.ociBundles]] (ADR-0038).",
      "Its image runs by the digest cluster.lock.toml pins (ADR-0083).",
      "",
    ].join("\n")), header(manifest));
  });
});

test("a declaration's own digest is used as written, by every placement", async () => {
  assert.equal(pinnedImage(`ghcr.io/acme/db@${DIGEST}`), `ghcr.io/acme/db@${DIGEST}`);
  const out = emitCompose(composeCluster(`ghcr.io/acme/db@${DIGEST}`), new Map(), { warn: () => {} });
  assert.equal(serviceImage(out, "cloister-router"), `ghcr.io/acme/db@${DIGEST}`);
  assert.doesNotMatch(header(out), /Not pinned by digest/);
  const digestWritten = editToml(LOWER_TOML, (doc) => { bundleIn(doc, "orders").external.image = `example.com/orders@${DIGEST}`; });
  await inDir({ "cluster.toml": digestWritten }, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const manifest = readFileSync(join(dir, "orders.yaml"), "utf8");
    assert.equal(workloadImage(manifest), `example.com/orders@${DIGEST}`);
    assert.match(header(manifest), /^Its image runs by the digest cluster\.toml writes \(ADR-0083\)\./m);
  });
});

test("cluster resolve, then cluster generate: the committed compose file runs the pinned operator image", async () => {
  // The path a user takes. Pins once reached emit-compose's own main and not
  // `cluster generate`, which writes the committed file and runs the drift check.
  const toml = `
[metadata]
name = "pins"
version = "0.1.0"

[[bundles]]
name = "api"
kind = "external"
tier = "cluster"

[bundles.external]
image = "ghcr.io/acme/api:1.4"

[[bundles]]
name = "local"
kind = "external"
tier = "cluster"

[bundles.external]
image = "cloister:0.1.0"
`;
  await inDir({ "cluster.toml": toml }, async (dir) => {
    await resolveClusterInputs({ root: dir, fetchImpl: registry(DIGEST).fetchImpl, env: {}, ...quiet });
    await generateClusterArtifacts({ root: dir, env: {}, warn: () => {} });
    const compose = readFileSync(join(dir, "cluster.compose.yaml"), "utf8");
    assert.equal(serviceImage(compose, "api"), `ghcr.io/acme/api:1.4@${DIGEST}`);
    assert.match(header(compose), /^Not pinned by digest[^\n]*\n {2}- cloister:0\.1\.0 \(local\)\n`cloister cluster resolve`/m);
    // And the drift check agrees with what generate wrote.
    const check = await generateClusterArtifacts({ root: dir, env: {}, check: true, warn: () => {} });
    assert.deepEqual(check.changed, []);
  });
});
