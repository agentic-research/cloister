// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";

import {
  isSha256Digest,
  ociBundleClaims,
  ociImageRef,
  linkedImages,
  ociPins,
  resolveBundleImage,
} from "../../lib/oci-artifact.mjs";

test("ociImageRef applies the one digest-version-bare precedence", () => {
  // A row as the lock's readers hold it (heldLock): its identifier is the
  // image's name, written as Docker reads it, never trimmed.
  assert.equal(
    ociImageRef({
      identifier: "ghcr.io/art/mache",
      version: "0.17.0",
      digest: `sha256:${"a".repeat(64)}`,
    }),
    `ghcr.io/art/mache@sha256:${"a".repeat(64)}`,
  );
  assert.equal(
    ociImageRef({ identifier: "ghcr.io/art/mache", version: "0.17.0" }),
    "ghcr.io/art/mache:0.17.0",
  );
  assert.equal(ociImageRef({ identifier: "ghcr.io/art/mache" }), "ghcr.io/art/mache");
  assert.equal(ociImageRef(undefined), null, "no row names no image");
});

test("isSha256Digest accepts only a complete sha256 content address", () => {
  assert.equal(isSha256Digest(`sha256:${"0".repeat(64)}`), true);
  assert.equal(isSha256Digest("sha256:abc"), false);
  assert.equal(isSha256Digest(`sha512:${"0".repeat(64)}`), false);
});

test("resolveBundleImage: the operator's image, else the one image the inputs that run in the bundle name", () => {
  const images = new Map([
    ["mache", {
      identifier: "ghcr.io/art/mache",
      digest: `sha256:${"b".repeat(64)}`,
    }],
  ]);

  assert.equal(
    resolveBundleImage("registry.example/mache:operator", ["mache"], images),
    "registry.example/mache:operator",
  );
  assert.equal(
    resolveBundleImage("", ["missing", "mache"], images),
    `ghcr.io/art/mache@sha256:${"b".repeat(64)}`,
  );
  assert.equal(resolveBundleImage("", ["missing"], images), null);
});

test("resolveBundleImage: inputs that name two images derive neither, in either order (ADR-0089 §5)", () => {
  // A bundle runs one image. The first input declared used to win, so
  // reordering [inputs.*] changed what ran.
  const images = new Map([
    ["mache", { identifier: "ghcr.io/art/mache", version: "0.17.0" }],
    ["rosary", { identifier: "ghcr.io/art/rosary", version: "0.8.1" }],
    ["mache-twin", { identifier: "ghcr.io/art/mache", version: "0.17.0" }],
  ]);
  assert.equal(resolveBundleImage("", ["mache", "rosary"], images), null);
  assert.equal(resolveBundleImage("", ["rosary", "mache"], images), null);
  // Two inputs that name one image derive it.
  assert.equal(resolveBundleImage("", ["mache", "mache-twin"], images), "ghcr.io/art/mache:0.17.0");
  // What the warning names: each image, with the inputs that name it.
  assert.deepEqual(
    [...linkedImages(["mache", "rosary", "mache-twin", "missing"], images)],
    [["ghcr.io/art/mache:0.17.0", ["mache", "mache-twin"]], ["ghcr.io/art/rosary:0.8.1", ["rosary"]]],
  );
});

test("resolveBundleImage: a per-bundle declaration outranks the input-level pin", () => {
  // The case the input-level map cannot express. notme publishes two images and
  // states which bundle runs which; the input-level `oci` is merely the FIRST
  // artifact, so both bundles would otherwise resolve to `.../notme` — one of
  // them silently WRONG rather than merely missing (cloister-370eac).
  const byInput = new Map([["notme", {
    identifier: "ghcr.io/agentic-research/notme", digest: `sha256:${"a".repeat(64)}`,
  }]]);
  const byBundle = new Map([["notme-proxy", {
    identifier: "ghcr.io/agentic-research/notme-proxy", digest: `sha256:${"c".repeat(64)}`,
  }]]);

  assert.equal(
    resolveBundleImage("", ["notme"], byInput, "notme-proxy", byBundle),
    `ghcr.io/agentic-research/notme-proxy@sha256:${"c".repeat(64)}`,
  );
  // A bundle with no declaration of its own still falls back to the input pin,
  // so the four single-image inputs are unaffected.
  assert.equal(
    resolveBundleImage("", ["notme"], byInput, "notme-identity", byBundle),
    `ghcr.io/agentic-research/notme@sha256:${"a".repeat(64)}`,
  );
  // An operator override still wins over both — it is the only rung above them.
  assert.equal(
    resolveBundleImage("pinned:1.0", ["notme"], byInput, "notme-proxy", byBundle),
    "pinned:1.0",
  );
  // And the pre-existing two-argument callers keep their exact behaviour.
  assert.equal(
    resolveBundleImage("", ["notme"], byInput),
    `ghcr.io/agentic-research/notme@sha256:${"a".repeat(64)}`,
  );
});

// ── the one reading of a lock's image pins ───────────────────────────────

const DIGEST = (c) => `sha256:${c.repeat(64)}`;

test("ociBundleClaims maps each bundle a multi-image producer names to its row", () => {
  const dolt = { bundle: "dolt", identifier: "x/dolt", digest: DIGEST("a") };
  const orders = { bundle: "orders", identifier: "x/orders", digest: DIGEST("b") };
  const claims = ociBundleClaims({ inputs: {
    producer: { oci: { identifier: "x/producer", digest: DIGEST("9") }, ociBundles: [dolt, orders] },
    single: { oci: { identifier: "x/single", digest: DIGEST("c") } },
  } });
  assert.deepEqual([...claims.keys()], ["dolt", "orders"]);
  // The row itself, not a copy: runtime import records rootfs rows onto it.
  assert.equal(claims.get("dolt").row, dolt);
  assert.equal(claims.get("dolt").input, "producer");
});

test("ociBundleClaims reads a lock with no producer as none, and refuses a row it cannot read, by name", () => {
  for (const lock of [{}, { inputs: {} }]) assert.equal(ociBundleClaims(lock).size, 0);
  // A row naming no bundle was skipped, so the image it pins ran nowhere and
  // nothing said so. Each is now refused where every command reads the lock.
  const rows = [null, { identifier: "ghcr.io/o/x", digest: DIGEST("a") }, { bundle: "", identifier: "ghcr.io/o/x", digest: DIGEST("a") }];
  assert.throws(() => ociBundleClaims({ inputs: { p: { ociBundles: rows } } }), {
    message: /\n {2}- \[inputs\.p\] ociBundles is not a list of \[\[inputs\.p\.ociBundles\]\] tables\n/,
  });
  assert.throws(() => ociBundleClaims({ inputs: { p: { ociBundles: rows.slice(1) } } }), {
    message: new RegExp(
      "\\n {2}- \\[\\[inputs\\.p\\.ociBundles\\]\\] row 1: it names no bundle, the one that runs its image\\n" +
        " {2}- \\[\\[inputs\\.p\\.ociBundles\\]\\] row 2: it names no bundle, the one that runs its image\\n",
    ),
  });
  for (const lock of [undefined, null, []]) {
    assert.throws(() => ociBundleClaims(lock), { message: /^cluster\.lock\.toml is not read: .*\n {2}- the lock is not a table\n/ });
  }
});

test("ociBundleClaims refuses two producers naming one bundle, naming both", () => {
  const lock = { inputs: {
    a: { ociBundles: [{ bundle: "dolt", identifier: "ghcr.io/x/dolt", digest: DIGEST("a") }] },
    b: { ociBundles: [{ bundle: "dolt", identifier: "ghcr.io/y/dolt", digest: DIGEST("b") }] },
  } };
  assert.throws(() => ociBundleClaims(lock), {
    message: /\n {2}- \[\[inputs\.b\.ociBundles\]\] row 1 \(bundle "dolt"\): \[\[inputs\.a\.ociBundles\]\] row 1 names the same bundle, and which image runs it would be a guess\n/,
  });
});

test("ociPins gives compose and the lint the maps resolveBundleImage reads", () => {
  const lock = { inputs: {
    notme: {
      oci: { identifier: "ghcr.io/o/notme", digest: DIGEST("a") },
      ociBundles: [
        { bundle: "notme-identity", identifier: "ghcr.io/o/notme", digest: DIGEST("a") },
        { bundle: "notme-proxy", identifier: "ghcr.io/o/notme-proxy", digest: DIGEST("b") },
      ],
    },
    mache: { oci: { identifier: "ghcr.io/o/mache", digest: DIGEST("c") } },
    docs: { sha256: "sha256:1" },
  } };
  const { ociByInput, ociByBundle } = ociPins(lock);
  assert.deepEqual([...ociByInput.keys()], ["notme", "mache"], "an input with no image pins none");
  assert.deepEqual([...ociByBundle.keys()], ["notme-identity", "notme-proxy"]);
  // A row naming no image was read as pinning nothing; it is refused, by name.
  lock.inputs.notme.ociBundles.push({ bundle: "unnamed-image" });
  assert.throws(() => ociPins(lock), {
    message: /\n {2}- \[\[inputs\.notme\.ociBundles\]\] row 3 \(bundle "unnamed-image"\): it names no identifier, the image's name\n/,
  });
  assert.equal(
    resolveBundleImage("", ["notme"], ociByInput, "notme-proxy", ociByBundle),
    `ghcr.io/o/notme-proxy@${DIGEST("b")}`,
  );
});
