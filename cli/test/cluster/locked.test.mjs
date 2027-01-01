// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0083 §5: `--locked` starts or applies only a digest cluster.toml writes
// or cluster.lock.toml pins, and refuses the rest by name before anything
// starts or is written. It asks no registry what a tag names today.
//
// Run with: node --test cli/test/cluster/locked.test.mjs

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { composeServices, composeUp, lockedProblems } from "../../lib/cluster/compose-up.mjs";
import { lockedManifestProblems } from "../../lib/cluster/emit-k8s.mjs";
import { imageRefProblem } from "../../lib/oci-artifact.mjs";
import { podImages } from "../../lib/cluster/manifest-pods.mjs";
import { generateClusterArtifacts } from "../../lib/cluster/generate.mjs";
import { lowerDir, main } from "../../commands/cluster.mjs";
import { editYaml, headerOf, objectIn, objectsIn } from "../fixtures/parsed.mjs";

const hex = (c) => c.repeat(64);
const A = `sha256:${hex("a")}`;
const B = `sha256:${hex("b")}`;
const quiet = { log: () => {}, errLog: () => {} };

async function inDir(files, run) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-locked-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const bundle = (name, image) => `
[[bundles]]
name = "${name}"
kind = "external"
tier = "cluster"

[bundles.external]
image = "${image}"
`;
const toml = (...bundles) => `[metadata]\nname = "locked"\nversion = "0.1.0"\n\n${bundles.join("")}`;
const lock = (rows) => `schema = "cloister/lockfile/v2"\n${rows.map(([ref, digest]) => `\n[[images]]\nref = "${ref}"\ndigest = "${digest}"\n`).join("")}`;

/** Generate the committed compose file as `cluster generate` does, and return its services. */
async function committed(dir) {
  await generateClusterArtifacts({ root: dir, env: {}, warn: () => {} });
  return composeServices(readFileSync(join(dir, "cluster.compose.yaml"), "utf8")).services;
}

test("compose: every image pinned, by the declaration or the lock, and rendered as committed, passes", async () => {
  await inDir({ "cluster.toml": toml(bundle("api", "ghcr.io/acme/api:1.4"), bundle("db", `ghcr.io/acme/db@${B}`)), "cluster.lock.toml": lock([["ghcr.io/acme/api:1.4", A]]) }, async (dir) => {
    assert.deepEqual(lockedProblems(await committed(dir)), []);
  });
});

test("compose: an image with no digest is refused by name, and a local build has no pin to give it", async () => {
  await inDir({ "cluster.toml": toml(bundle("api", "ghcr.io/acme/api:1.4"), bundle("router", "cloister:0.1.0")), "cluster.lock.toml": lock([["ghcr.io/acme/api:1.4", A]]) }, async (dir) => {
    const problems = lockedProblems(await committed(dir));
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0], /^image cloister:0\.1\.0 \(service router\) is not pinned by digest\. --locked starts only a digest cluster\.toml writes or cluster\.lock\.toml pins/);
  });
});

// The lock out of date with the declaration (Cargo's `--locked`, `npm ci`) is
// refused before every run, locked or not: the compose file must be what
// cluster.toml and cluster.lock.toml render now (ADR-0087). Each way a file
// stops being that is in compose-up.test.mjs.
test("compose: a locked run the lock has moved on from is refused before the engine is asked anything", async () => {
  await inDir({ "cluster.toml": toml(bundle("api", "ghcr.io/acme/api:1.4")), "cluster.lock.toml": lock([["ghcr.io/acme/api:1.4", A]]) }, async (dir) => {
    assert.deepEqual(lockedProblems(await committed(dir)), []);
    writeFileSync(join(dir, "cluster.lock.toml"), lock([["ghcr.io/acme/api:1.4", B]]));
    const asked = [];
    let started = false;
    const errors = [];
    const code = await composeUp(
      { root: dir, file: join(dir, "cluster.compose.yaml"), compose: ["docker", "compose"], detach: true, locked: true },
      { exec: (bin, args) => { asked.push([bin, ...args].join(" ")); return { status: 1, stdout: "", stderr: "" }; }, spawn: () => { started = true; }, log: () => {}, errLog: (l) => errors.push(l), env: {} },
    );
    assert.equal(code, 1);
    assert.equal(started, false);
    assert.deepEqual(asked, []);
    assert.deepEqual(errors, [
      `cloister cluster up: cluster.compose.yaml is not what cluster.toml and cluster.lock.toml render now. \`cloister cluster generate --dir ${dir}\` writes it (ADR-0087)`,
      "cloister cluster up: nothing was started",
    ]);
  });
});

test("compose: a refused locked run asks the engine nothing and starts nothing", async () => {
  await inDir({ "cluster.toml": toml(bundle("router", "cloister:0.1.0")) }, async (dir) => {
    await committed(dir);
    const asked = [];
    let started = false;
    const errors = [];
    const code = await composeUp(
      { root: dir, file: join(dir, "cluster.compose.yaml"), compose: ["docker", "compose"], detach: true, locked: true },
      { exec: (bin, args) => { asked.push([bin, ...args].join(" ")); return { status: 1, stdout: "", stderr: "" }; }, spawn: () => { started = true; }, log: () => {}, errLog: (l) => errors.push(l), env: {} },
    );
    assert.equal(code, 1);
    assert.equal(started, false);
    assert.deepEqual(asked, [], "a locked refusal is decided from the files alone");
    assert.match(errors.join("\n"), /image cloister:0\.1\.0 \(service router\) is not pinned by digest/);
    assert.equal(errors.at(-1), "cloister cluster up: nothing was started");
  });
});

test("kubernetes and knative: every init and app container's image is read, and each that is a volume, from every workload kind", () => {
  const objects = [
    { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web" }, spec: { template: { spec: {
      initContainers: [{ name: "migrate", image: "ghcr.io/acme/migrate:1" }],
      containers: [{ name: "web", image: `ghcr.io/acme/web:1@${A}` }],
    } } } },
    { apiVersion: "batch/v1", kind: "CronJob", metadata: { name: "nightly" }, spec: { jobTemplate: { spec: { template: { spec: { containers: [{ name: "job", image: "busybox" }] } } } } } },
    { apiVersion: "v1", kind: "ReplicationController", metadata: { name: "old" }, spec: { template: { spec: {
      containers: [{ name: "app", image: "ghcr.io/acme/old:1" }],
      volumes: [{ name: "own", emptyDir: {}, image: null }, { name: "tools", image: { reference: "ghcr.io/acme/tools:1" } }, { name: "unsaid", image: {} }],
    } } } },
    // A core Service runs nothing; a Knative Service of the same kind name does.
    { apiVersion: "v1", kind: "Service", metadata: { name: "web" }, spec: {} },
    { apiVersion: "serving.knative.dev/v1", kind: "Service", metadata: { name: "fn" }, spec: { template: { spec: { containers: [{ name: "fn", image: "ghcr.io/acme/fn:1" }] } } } },
  ];
  assert.deepEqual(podImages(objects), [
    { where: 'Deployment "web" container "migrate" runs', image: "ghcr.io/acme/migrate:1" },
    { where: 'Deployment "web" container "web" runs', image: `ghcr.io/acme/web:1@${A}` },
    { where: 'CronJob "nightly" container "job" runs', image: "busybox" },
    { where: 'ReplicationController "old" container "app" runs', image: "ghcr.io/acme/old:1" },
    { where: 'ReplicationController "old" volume "tools" holds', image: "ghcr.io/acme/tools:1" },
    { where: 'ReplicationController "old" volume "unsaid" holds', image: "" },
    { where: 'Service "fn" container "fn" runs', image: "ghcr.io/acme/fn:1" },
  ]);
});

test("kubernetes: an image with no digest, or its bundle's image by another digest, is refused", () => {
  const manifests = [{ bundle: "web", path: "web.yaml", images: [
    { where: 'Deployment "web" container "web" runs', image: `ghcr.io/acme/web:1@${A}` },
    { where: 'Deployment "web" container "proxy" runs', image: `ghcr.io/acme/proxy@${B}` },
    { where: 'Deployment "web" container "debug" runs', image: "busybox:1" },
  ] }];
  assert.deepEqual(lockedManifestProblems({ manifests, decided: new Map([["web", `ghcr.io/acme/web:1@${A}`]]) }), [
    'web.yaml: Deployment "web" container "debug" runs busybox:1, which is not pinned by digest. --locked applies only a digest cluster.toml writes or cluster.lock.toml pins (ADR-0083 §5)',
  ]);
  const moved = lockedManifestProblems({ manifests: [{ ...manifests[0], images: manifests[0].images.slice(0, 2) }], decided: new Map([["web", `ghcr.io/acme/web:1@${B}`]]) });
  assert.deepEqual(moved, [
    `web.yaml: Deployment "web" container "web" runs ghcr.io/acme/web:1@${A}, but bundle "web" runs ghcr.io/acme/web:1@${B} (ADR-0083 §1). Update the manifest, or remove it and lower it again (ADR-0083 §5)`,
  ]);
  // An image that a pod has as a volume is held as one that a container runs.
  const volumes = ["ghcr.io/acme/tools:1", `ghcr.io/acme/tools:1@${B}`, `ghcr.io/acme/web@${A}`, ""].map((image, i) => ({ where: `Deployment "web" volume "v${i}" holds`, image }));
  assert.deepEqual(lockedManifestProblems({ manifests: [{ ...manifests[0], images: volumes }], decided: new Map([["web", `ghcr.io/acme/web:1@${B}`]]) }), [
    'web.yaml: Deployment "web" volume "v0" holds ghcr.io/acme/tools:1, which is not pinned by digest. --locked applies only a digest cluster.toml writes or cluster.lock.toml pins (ADR-0083 §5)',
    `web.yaml: Deployment "web" volume "v2" holds ghcr.io/acme/web@${A}, but bundle "web" runs ghcr.io/acme/web:1@${B} (ADR-0083 §1). Update the manifest, or remove it and lower it again (ADR-0083 §5)`,
    'web.yaml: Deployment "web" volume "v3" holds no image, which is not pinned by digest. --locked applies only a digest cluster.toml writes or cluster.lock.toml pins (ADR-0083 §5)',
  ]);
  // A bundle whose image nothing pins holds a container to no digest.
  assert.deepEqual(lockedManifestProblems({ manifests: [{ ...manifests[0], images: manifests[0].images.slice(0, 1) }], decided: new Map([["web", "ghcr.io/acme/web:1"]]) }), []);
});

// A manifest is a file a person may edit. Its image was split at its last ":"
// and "@" whatever it held, so a digest Docker refuses passed as a pin.
test("kubernetes: an image Docker refuses, or whose digest is not sha256, is refused, and says why", () => {
  const unread = [
    `ghcr.io/acme/web:1@sha256:${"A".repeat(64)}`,
    "ghcr.io/acme/Web:1",
    `ghcr.io/acme/web@sha512:${"a".repeat(128)}`,
    ` ghcr.io/acme/web:1@${A}`,
  ];
  const manifests = [{ bundle: "web", path: "web.yaml", images: unread.map((image, i) => ({ where: `Deployment "web" container "c${i}" runs`, image })) }];
  assert.deepEqual(lockedManifestProblems({ manifests, decided: new Map([["web", `ghcr.io/acme/web:1@${A}`]]) }), unread.map((image, i) =>
    `web.yaml: Deployment "web" container "c${i}" runs ${JSON.stringify(image)}, which ${imageRefProblem(image)}. --locked applies only a digest cluster.toml writes or cluster.lock.toml pins (ADR-0083 §5)`));
});

const LOWER = `[metadata]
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

test("`cluster k8s --locked` refuses a manifest lowered before its image was pinned, and writes nothing", async () => {
  await inDir({ "cluster.toml": LOWER }, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const out = join(dir, "out");
    const errors = [];
    assert.equal(await main(["k8s", "--out", out, "--dir", dir, "--locked"], { log: () => {}, errLog: (l) => errors.push(l) }), 1);
    assert.match(errors[0], /^cloister cluster k8s: orders\.yaml: Deployment "orders" container "orders" runs example\.com\/orders:1, which is not pinned by digest/);
    assert.equal(errors.at(-1), "cloister cluster k8s: nothing was written");
    assert.equal(existsSync(out) && readdirSync(out).length > 0, false);

    // Pinned and lowered again, it applies.
    writeFileSync(join(dir, "cluster.lock.toml"), lock([["example.com/orders:1", A]]));
    rmSync(join(dir, "orders.yaml"));
    await lowerDir({ root: dir, env: "local" });
    mkdirSync(out, { recursive: true });
    assert.equal(await main(["k8s", "--out", out, "--dir", dir, "--locked"], quiet), 0);
    assert.ok(readdirSync(out).length > 0);
  });
});

test("`cluster k8s --locked` refuses an image that a pod has as a volume by a tag, and takes it by its digest", async () => {
  await inDir({ "cluster.toml": LOWER, "cluster.lock.toml": lock([["example.com/orders:1", A]]) }, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const lowered = readFileSync(join(dir, "orders.yaml"), "utf8");
    const applied = async (reference, ...more) => {
      const errors = [];
      writeFileSync(join(dir, "orders.yaml"), editYaml(lowered, (docs) => { objectIn(docs, "Deployment", "orders").spec.template.spec.volumes = [{ name: "tools", image: { reference } }]; }));
      return { status: await main(["k8s", "--out", join(dir, "out"), "--dir", dir, ...more], { log: () => {}, errLog: (l) => errors.push(l) }), errors };
    };
    assert.deepEqual(await applied("example.com/tools:1", "--locked"), { status: 1, errors: [
      'cloister cluster k8s: orders.yaml: Deployment "orders" volume "tools" holds example.com/tools:1, which is not pinned by digest. --locked applies only a digest cluster.toml writes or cluster.lock.toml pins (ADR-0083 §5)',
      "cloister cluster k8s: nothing was written",
    ] });
    assert.equal((await applied("example.com/tools:1")).status, 0);
    assert.equal((await applied(`example.com/tools:1@${B}`, "--locked")).status, 0);
  });
});

// A bundle that declares no image runs the one its input names (ADR-0038):
// lowering writes it, by the digest the lock pins, and --locked holds the
// manifest to it as every placement decides it (ADR-0083 §1).
const NAMED_BY_INPUT = LOWER.replace('image = "example.com/orders:1"\n', "").replace("[[bundles]]", '[inputs.orders]\nref = "file:///orders/server.json"\n\n[[bundles]]');
// The row of an input whose server.json names no image, and with the one it names.
const INPUT_ROW = 'schema = "cloister/lockfile/v2"\n\n[inputs.orders]\nref = "file:///orders/server.json"\nfetchedFrom = "file:///orders/server.json"\n';
const INPUT_LOCK = `${INPUT_ROW}\n[inputs.orders.oci]\nidentifier = "example.com/orders"\ndigest = "${A}"\n`;

test("a bundle whose image its input names is lowered by the lock's digest, and `cluster k8s` holds its manifest to it", async () => {
  await inDir({ "cluster.toml": NAMED_BY_INPUT, "cluster.lock.toml": INPUT_LOCK }, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const manifest = readFileSync(join(dir, "orders.yaml"), "utf8");
    assert.equal(objectsIn(manifest).find((o) => o.spec?.template).spec.template.spec.containers[0].image, `example.com/orders@${A}`);
    // cluster.toml does not declare it, so the header does not say it does.
    assert.ok(headerOf(manifest).join("\n").includes([
      "",
      "Its image is the one the inputs that run in it name: cluster.lock.toml records it",
      "at [inputs.orders.oci] (ADR-0038, ADR-0089 §5).",
      "Its image runs by the digest cluster.lock.toml pins (ADR-0083).",
      "",
      "Its program has none of root's rights that cluster.toml does not ask for (ADR-0078 §11). One",
      "that changes a file's owner, or goes on as another user, needs needsRoot = true there.",
      "",
      "Its pod holds no token for the cluster's API server, since cluster.toml does not declare that",
      "this bundle calls it (ADR-0078 §14).",
      "",
      "`cloister cluster k8s` admits only its declared callers: none.",
    ].join("\n")), manifest);
    const out = join(dir, "out");
    assert.equal(await main(["k8s", "--out", out, "--dir", dir, "--locked"], quiet), 0);

    // The lock moves on: the manifest lowered before it runs another digest.
    writeFileSync(join(dir, "cluster.lock.toml"), INPUT_LOCK.replace(A, () => B));
    rmSync(out, { recursive: true, force: true });
    for (const flags of [[], ["--locked"]]) {
      const errors = [];
      assert.equal(await main(["k8s", "--out", out, "--dir", dir, ...flags], { log: () => {}, errLog: (l) => errors.push(l) }), 1);
      const [rule, found, ...rest] = errors.join("\n").split("\n");
      assert.match(rule, /^cloister cluster k8s: a workload is started with what its bundle declares, in every environment/);
      assert.equal(found, `  bundle "orders" manifest orders.yaml: Deployment "orders" container "orders" image: it runs example.com/orders@${A}, ` +
        `and the bundle example.com/orders@${B} (ADR-0083 §1)`);
      assert.equal(rest.length, 1);
      assert.equal(existsSync(out), false);
    }
  });
});

test("lowering refuses a bundle nothing gives an image, and says what would", async () => {
  await inDir({ "cluster.toml": NAMED_BY_INPUT, "cluster.lock.toml": INPUT_ROW }, async (dir) => {
    await assert.rejects(lowerDir({ root: dir, env: "local" }), {
      message: 'bundle "orders" has no image to run: it declares no [bundles.external] image, and cluster.lock.toml records no image of ' +
        "an input that runs in it. Declare its image, or run in it an input whose server.json names one (ADR-0083 §1)",
    });
    assert.equal(existsSync(join(dir, "orders.yaml")), false);
  });
});
