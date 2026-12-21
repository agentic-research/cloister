// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Canonical OCI identity helpers shared by acquisition, deployment emitters,
// and host-runtime launch-plan lowering. Keep registry-reference precedence in
// one place; callers own presentation and fail/warn policy.

import { inputHosts } from "./cluster/hosts.mjs";

const SHA256 = /^sha256:[0-9a-fA-F]{64}$/;

export function isSha256Digest(value) {
  return typeof value === "string" && SHA256.test(value);
}

/**
 * Split an image reference the way Docker does (ADR-0083 §2). The first
 * component names a registry only if it contains a "." or a ":", or is
 * "localhost". A bare name such as `cloister:0.1.0` has no registry: Docker
 * would read it as Docker Hub's `library/cloister`, an image anyone could
 * publish, so cloister never looks one up in any registry.
 *
 * @param {string} ref
 * @returns {{ registry: string|null, repository: string, tag: string|null, digest: string|null }}
 */
export function parseImageRef(ref) {
  let rest = typeof ref === "string" ? ref.trim() : "";
  let digest = null;
  const at = rest.indexOf("@");
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
  }
  let tag = null;
  const colon = rest.lastIndexOf(":");
  if (colon > rest.lastIndexOf("/")) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
  }
  const first = rest.split("/")[0];
  const named = rest.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost");
  return {
    registry: named ? first : null,
    repository: named ? rest.slice(first.length + 1) : rest,
    tag,
    digest,
  };
}

/**
 * The repository a reference names, with its registry and without its tag or
 * digest: `ghcr.io/acme/db:1@sha256:…` → `ghcr.io/acme/db`. An input's
 * locked `identifier` is this name too.
 */
export function imageName(ref) {
  const { registry, repository } = parseImageRef(ref);
  return registry === null ? repository : `${registry}/${repository}`;
}

/**
 * True for a local build: a bare name, a reference that names no registry and
 * writes no digest (ADR-0083 §2, §4). No registry is asked for it, so the
 * machine that built it is the only one that can say which bytes it is. A
 * reference written by digest is not one, whatever it names: its digest says
 * which bytes it is, and they are fetched where Docker reads the name.
 */
export function isLocalBuild(ref) {
  if (typeof ref !== "string" || ref.trim() === "") return false;
  const { registry, digest } = parseImageRef(ref);
  return registry === null && digest === null;
}

/**
 * Where a registry's API answers for a repository. Docker Hub's API is at
 * registry-1.docker.io, not docker.io, and its one-component names live under
 * `library/`. Docker applies both rules, so a reference that names docker.io
 * is asked where Docker would ask.
 *
 * @returns {{ host: string, repository: string }}
 */
export function registryApi(registry, repository) {
  if (registry === "docker.io" || registry === "index.docker.io") {
    return { host: "registry-1.docker.io", repository: repository.includes("/") ? repository : `library/${repository}` };
  }
  return { host: registry, repository };
}

/**
 * The lock's pins for operator images (ADR-0083 §2): Map(declared reference →
 * digest), from its `[[images]]` rows. `cluster resolve` writes them.
 */
export function lockedImages(lock) {
  const images = new Map();
  for (const row of Array.isArray(lock?.images) ? lock.images : []) {
    if (typeof row?.ref === "string" && isSha256Digest(row.digest)) images.set(row.ref, row.digest);
  }
  return images;
}

/**
 * The operator images a cluster declares (ADR-0083 §2): Map(reference → the
 * bundles that name it), from each bundle's `[bundles.external] image` as the
 * parser reads it (`parseTomlToCluster`), the reference trimmed as
 * `pinnedImage` reads it. A bundle that names none runs an input's image, and
 * is left out. `cluster resolve` pins these, and every writer of the lock keeps
 * their rows (`declaredImageRefs`, cluster/lockfile.mjs).
 *
 * @param {{bundles?: Array}} cluster the parsed cluster.toml
 * @returns {Map<string, string[]>}
 */
export function operatorImages(cluster) {
  const refs = new Map();
  for (const bundle of cluster?.bundles ?? []) {
    const ref = (bundle.kind?.external?.image ?? "").trim();
    if (ref) refs.set(ref, [...(refs.get(ref) ?? []), bundle.name]);
  }
  return refs;
}

/**
 * An image as a placement runs it (ADR-0083 §1). One the declaration writes
 * with a digest is used as written. One the lock pins is the declared
 * reference with the lock's digest (`name:tag@sha256:…`), so the tag stays
 * readable while the digest is what runs. Otherwise null: nothing pins it.
 *
 * @param {string} ref the declared reference
 * @param {Map<string, string>} images the lock's pins (`lockedImages`)
 */
export function pinnedImage(ref, images = new Map()) {
  const declared = typeof ref === "string" ? ref.trim() : "";
  if (!declared) return null;
  if (parseImageRef(declared).digest) return declared;
  const digest = images.get(declared);
  return digest ? `${declared}@${digest}` : null;
}

export function ociImageRef(oci) {
  if (!oci || typeof oci !== "object") return null;
  const identifier = typeof oci.identifier === "string" ? oci.identifier.trim() : "";
  if (!identifier) return null;
  if (oci.digest) return `${identifier}@${oci.digest}`;
  if (oci.version) return `${identifier}:${oci.version}`;
  return identifier;
}

/**
 * The images the inputs that run in a bundle name (ADR-0038, read through
 * the host ADR-0089 §5 defines): Map(reference → the inputs naming it), in
 * declared order. A bundle runs one image, so its image is derived from them
 * only when this holds exactly one, never from whichever is declared first.
 *
 * @param {string[]} inputNames the inputs whose host is the bundle
 * @param {Map<string, object>} ociByInput each input's locked `oci` row
 */
export function linkedImages(inputNames, ociByInput) {
  const refs = new Map();
  for (const name of inputNames) {
    const ref = ociImageRef(ociByInput.get(name));
    if (ref) refs.set(ref, [...(refs.get(ref) ?? []), name]);
  }
  return refs;
}

export function resolveBundleImage(operatorImage, colocatedInputs, ociByInput, bundleName = "", ociByBundle = new Map(), images = new Map()) {
  return bundleImageSource(operatorImage, colocatedInputs, ociByInput, bundleName, ociByBundle, images)?.ref ?? null;
}

/**
 * The image a bundle runs, and what decides it: one decision for every
 * placement (ADR-0083 §1, amended 2026-12-09). Compose and Kubernetes run
 * `ref`. The microVM placement runs the rootfs recorded on the lock row that
 * `by` names (`lockedPin`, runtime/rootfs-lock.mjs). A reader that has the
 * cluster and its lock takes it through `decidedImage`. In order:
 *
 *   1. `by: "operator"`: the operator's image, `declared` as written, run by
 *      the lock's digest when the lock pins it;
 *   2. `by: "producer"`: else the image a multi-image producer names for
 *      this bundle;
 *   3. `by: "input"`: else the one image the inputs that run in the bundle
 *      name. `input` is the first of them by name: they name one image, so
 *      any of them pins the same bytes, and the rule says whose row records
 *      what a placement derives from it. Two images derive neither.
 *
 * Null when nothing names an image.
 *
 * @param {string} operatorImage the bundle's `[bundles.external] image`, or ""
 * @param {string[]} colocatedInputs the inputs whose host is the bundle
 * @returns {{ref: string, by: "operator", declared: string} |
 *           {ref: string, by: "producer"} |
 *           {ref: string, by: "input", input: string} | null}
 */
export function bundleImageSource(operatorImage, colocatedInputs, ociByInput, bundleName = "", ociByBundle = new Map(), images = new Map()) {
  const override = typeof operatorImage === "string" ? operatorImage.trim() : "";
  if (override) return { ref: pinnedImage(override, images) ?? override, by: "operator", declared: override };
  // A multi-image producer names WHICH bundle runs WHICH image, and that
  // mapping is not derivable from the addresses: notme's `notme-identity`
  // bundle runs image `.../notme`. Basename matching would bind it to nothing
  // — or to the wrong image without saying so. Checked BEFORE the per-input
  // fallback, because for such a producer the input-level `oci` is merely its
  // first artifact (cloister-370eac).
  if (bundleName) {
    const byBundle = ociImageRef(ociByBundle.get(bundleName));
    if (byBundle) return { ref: byBundle, by: "producer" };
  }
  const linked = linkedImages(colocatedInputs, ociByInput);
  if (linked.size !== 1) return null;
  const [[ref, names]] = linked;
  return { ref, by: "input", input: [...names].sort()[0] };
}

/**
 * The image a bundle runs, decided from cluster.toml and its lock
 * (`bundleImageSource`, ADR-0083 §1, amended 2026-12-09), with the inputs
 * that run in it read as the parser reads them (`inputHosts`, ADR-0089 §5).
 * Every reader that has the two takes a bundle's image from here: the
 * Kubernetes lowering writes `source.ref`, `cluster k8s --locked` and
 * `inspect` hold a manifest to it, and the microVM placement runs the rootfs
 * its deciding row records (`lockedPin`). A producer's image names the input
 * that publishes it, as an input's does.
 *
 * Without an image, `why` says what is missing, naming the images when the
 * inputs that run in the bundle name several, and `linked` holds them
 * (`linkedImages`), for a reader that names no value.
 *
 * @param {object} lock the parsed cluster.lock.toml, or {} when there is none
 * @param {string} bundle
 * @param {{bundles: Array, inputs?: Array}} cluster the parsed cluster.toml
 * @returns {{source: {ref: string, by: string, declared?: string, input?: string}, why: null} |
 *           {source: null, why: string, linked: Map<string, string[]>}}
 */
export function decidedImage(lock, bundle, cluster) {
  if (!Array.isArray(cluster?.bundles)) {
    throw new Error("internal: the image a bundle runs is decided from its cluster, and none was given");
  }
  const declared = cluster.bundles.find((candidate) => candidate.name === bundle);
  const { ociByInput, ociByBundle, images } = ociPins(lock);
  const hosted = inputHosts(cluster.inputs ?? [], cluster.bundles).byHost.get(bundle) ?? [];
  const source = bundleImageSource(declared?.kind?.external?.image ?? "", hosted, ociByInput, bundle, ociByBundle, images);
  if (source?.by === "producer") return { source: { ...source, input: ociBundleClaims(lock).get(bundle).input }, why: null };
  if (source !== null) return { source, why: null };
  const linked = linkedImages(hosted, ociByInput);
  const why = linked.size > 1
    ? `the inputs that run in it name ${linked.size} images (` +
      `${[...linked].map(([ref, names]) => `${names.join(", ")}: ${ref}`).join("; ")}), and a bundle runs one: ` +
      `declare its image (ADR-0038, ADR-0089 §5)`
    : `no input that runs in it has an image pinned in cluster.lock.toml. Declare its image, or run ` +
      `\`cloister cluster resolve\` (ADR-0083 §1)`;
  return { source: null, why: `bundle "${bundle}" has no image to run: it declares no [bundles.external] image, and ${why}`, linked };
}

/**
 * Which multi-image producer pins which bundle, from a parsed lock:
 * Map(bundle → {input, row}) over every `[[inputs.<input>.ociBundles]]` row.
 *
 * A producer that publishes several images names which bundle runs which
 * (resolve-inputs records `_meta["art.cloister/v1"].bundles[]` there), and that
 * mapping is not derivable from the image addresses. This is the one reading
 * of it: compose and the isolation lint read it through `ociPins`, and the
 * runtime through `lockedPin` (runtime/rootfs-lock.mjs). Two producers naming
 * one bundle are refused by name, since which one runs it would be a guess.
 */
export function ociBundleClaims(lock) {
  const claims = new Map();
  for (const [input, row] of Object.entries(lock?.inputs ?? {})) {
    for (const entry of row?.ociBundles ?? []) {
      if (!entry || typeof entry !== "object" || typeof entry.bundle !== "string" || entry.bundle === "") continue;
      const prior = claims.get(entry.bundle);
      if (prior) {
        throw new Error(
          `bundle "${entry.bundle}" is pinned by two multi-image producers, ` +
            `[[inputs.${prior.input}.ociBundles]] and [[inputs.${input}.ociBundles]]; ` +
            `which one runs it would be a guess`,
        );
      }
      claims.set(entry.bundle, { input, row: entry });
    }
  }
  return claims;
}

/**
 * Every image pin in a parsed lock, as the two maps `resolveBundleImage`
 * reads: each input's own `oci`, and each bundle a multi-image producer names.
 */
export function ociPins(lock) {
  const ociByInput = new Map();
  for (const [name, row] of Object.entries(lock?.inputs ?? {})) {
    if (row && typeof row === "object" && row.oci && row.oci.identifier) ociByInput.set(name, row.oci);
  }
  const ociByBundle = new Map();
  for (const [bundle, { row }] of ociBundleClaims(lock)) {
    if (row.identifier) ociByBundle.set(bundle, row);
  }
  return { ociByInput, ociByBundle, images: lockedImages(lock) };
}
