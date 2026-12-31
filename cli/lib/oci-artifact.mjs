// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Canonical OCI identity helpers shared by acquisition, deployment emitters,
// and host-runtime launch-plan lowering. Keep registry-reference precedence in
// one place; callers own presentation and fail/warn policy.

import { ClusterLockSchema } from "../../src/generated/cluster.zod.ts";
import { CANONICAL_PATH_RULE, isCanonicalAbsolutePath } from "./canonical-path.mjs";
import { issueLines } from "./cluster/cluster-schema.mjs";
import { inputHosts } from "./cluster/hosts.mjs";
import { capnpShape, isTable } from "./cluster/toml-shape.mjs";

/** A sha256 digest as go-digest and LLO's importer verify one: 64 lowercase hex characters. */
const SHA256 = /^sha256:[0-9a-f]{64}$/;

export function isSha256Digest(value) {
  return typeof value === "string" && SHA256.test(value);
}

// Docker's grammar for an image reference: the patterns of
// distribution/reference (`regexp.go`, v0.6.0), each under its name there.
// Docker reads a reference by them (`ParseNormalizedNamed`), and so do
// containerd and kubelet. The vectors in
// cli/test/runtime/image-reference.test.mjs are references Docker's CLI was
// asked about, and the test asks it again where it is installed.
const alphanumeric = "[a-z0-9]+";
const separator = "(?:[._]|__|[-]+)";
const pathComponent = `${alphanumeric}(?:${separator}${alphanumeric})*`;
const remoteName = `${pathComponent}(?:/${pathComponent})*`;
const domainNameComponent = "(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])";
const domainName = `${domainNameComponent}(?:\\.${domainNameComponent})*`;
const ipv6address = "\\[(?:[a-fA-F0-9:]+)\\]";
const domainAndPort = `(?:${domainName}|${ipv6address})(?::[0-9]+)?`;
const tagPattern = "[\\w][\\w.-]{0,127}";
const digestPattern = "[A-Za-z][A-Za-z0-9]*(?:[-_+.][A-Za-z][A-Za-z0-9]*)*[:][0-9A-Fa-f]{32,}";
const REFERENCE = new RegExp(`^((?:${domainAndPort}/)?${remoteName})(?::(${tagPattern}))?(?:@(${digestPattern}))?$`);
const ANCHORED_NAME = new RegExp(`^(?:(${domainAndPort})/)?(${remoteName})$`);
/** An image ID's hex, which Docker refuses as a name. */
const IDENTIFIER = /^[a-f0-9]{64}$/;
/** `NameTotalLengthMax`: the longest repository path Docker reads, Docker Hub's `library/` included. */
const NAME_TOTAL_LENGTH_MAX = 255;
/** The algorithms go-digest verifies, each by the length of its hex. */
const DIGEST_HEX = Object.freeze({ sha256: 64, sha384: 96, sha512: 128 });

/** Docker's word for its own registry, and the legacy one it reads as it. */
const DOCKER_HUB = "docker.io";
const LEGACY_DOCKER_HUB = "index.docker.io";

/** A reference that Docker, or cloister's rule for a digest, refuses. */
export class ImageReferenceError extends Error {}

/**
 * Why `ref` is not an image reference cloister reads, or null when it is one.
 * Docker's rules decide (ADR-0083 §2): what it refuses is refused, and what
 * it reads is read as it reads it. One rule is cloister's own: a digest is
 * sha256, the one the lock records and LLO's importer verifies.
 *
 * @param {unknown} ref
 * @returns {string|null}
 */
export function imageRefProblem(ref) {
  return readImageReference(ref).problem;
}

/**
 * Read an image reference as Docker does (ADR-0083 §2): `ParseNormalizedNamed`,
 * which splits off the registry, then holds the whole to the grammar above.
 *
 * Docker reads the first component as a registry when there is a "/" after
 * it and it holds a "." or a ":", is "localhost", or holds an uppercase
 * letter, and its grammar reads that component as a host. A name that
 * writes no registry is Docker Hub's to Docker, but not to cloister: a bare
 * name such as `cloister:0.1.0` would be Docker Hub's `library/cloister`, an
 * image anyone could publish, so cloister never looks one up in any registry,
 * and reads it as a local build (§4). `registry` is null for it.
 *
 * `repository` is the rest of the name as written, without Docker Hub's
 * `library/` (`registryApi` adds it where Docker asks). A reference Docker or
 * cloister refuses throws an `ImageReferenceError`, which names the reason.
 *
 * @param {string} ref
 * @returns {{ registry: string|null, repository: string, tag: string|null, digest: string|null }}
 */
export function parseImageRef(ref) {
  const read = readImageReference(ref);
  if (read.problem !== null) throw new ImageReferenceError(`image reference ${JSON.stringify(ref)} ${read.problem}`);
  return { registry: read.registry, repository: read.repository, tag: read.tag, digest: read.digest };
}

function readImageReference(ref) {
  if (typeof ref !== "string") return { problem: "is not text" };
  if (ref === "") return { problem: "is empty" };
  if (IDENTIFIER.test(ref)) {
    return { problem: "is 64 hexadecimal characters, which Docker reads as an image ID and refuses as a name" };
  }
  // splitDockerDomain: where the registry ends, and Docker Hub's names.
  const slash = ref.indexOf("/");
  const first = slash === -1 ? null : ref.slice(0, slash);
  const writesRegistry = first !== null &&
    (first.includes(".") || first.includes(":") || first === "localhost" || first.toLowerCase() !== first);
  let domain = writesRegistry ? first : DOCKER_HUB;
  let remainder = writesRegistry ? ref.slice(slash + 1) : ref;
  if (domain === LEGACY_DOCKER_HUB) domain = DOCKER_HUB;
  if (domain === DOCKER_HUB && !remainder.includes("/")) remainder = `library/${remainder}`;
  const colon = remainder.indexOf(":");
  const remote = colon === -1 ? remainder : remainder.slice(0, colon);
  if (remote.toLowerCase() !== remote) {
    return { problem: `names repository ${JSON.stringify(remote)}, and Docker reads a repository name in lowercase alone` };
  }
  const matched = REFERENCE.exec(`${domain}/${remainder}`);
  if (matched === null) {
    return {
      problem: "is not written as Docker's grammar writes a reference: [registry[:port]/]name[:tag][@digest], " +
        "the name lowercase letters and digits in components joined by \"/\", each joined within by \".\", \"_\", " +
        "\"__\" or dashes, the tag up to 128 letters, digits, \"_\", \".\" and \"-\", the first neither of the last two, " +
        "and the digest an algorithm, \":\" and at least 32 hexadecimal characters",
    };
  }
  const [, name, tag = null, digest = null] = matched;
  const [, host = "", path] = /** @type {RegExpExecArray} */ (ANCHORED_NAME.exec(name));
  if (path.length > NAME_TOTAL_LENGTH_MAX) {
    return { problem: `names a repository path of ${path.length} characters, and Docker reads one of at most ${NAME_TOTAL_LENGTH_MAX}` };
  }
  const digestProblem = digest === null ? null : imageDigestProblem(digest);
  if (digestProblem !== null) return { problem: digestProblem };
  // What the reference writes, as written: its name is what precedes its tag
  // and its digest, and Docker read its first component as a registry only
  // when the grammar read it as a host.
  const written = ref.slice(0, ref.length - (tag === null ? 0 : tag.length + 1) - (digest === null ? 0 : digest.length + 1));
  const registry = writesRegistry && host !== "" ? first : null;
  return {
    problem: null,
    registry,
    repository: registry === null ? written : written.slice(registry.length + 1),
    tag,
    digest,
  };
}

/** go-digest's checks of a digest Docker's grammar reads, then cloister's: sha256. */
function imageDigestProblem(digest) {
  const colon = digest.indexOf(":");
  const algorithm = digest.slice(0, colon);
  const hex = digest.slice(colon + 1);
  if (!Object.hasOwn(DIGEST_HEX, algorithm)) {
    return `writes its digest by ${JSON.stringify(algorithm)}, an algorithm Docker does not verify`;
  }
  if (hex.length !== DIGEST_HEX[algorithm] || !/^[0-9a-f]+$/.test(hex)) {
    return `writes a ${algorithm} digest that is not ${DIGEST_HEX[algorithm]} lowercase hexadecimal characters`;
  }
  if (algorithm !== "sha256") {
    return `writes its digest by ${algorithm}: cloister names an image by its sha256 digest, the one its lock ` +
      `records and LLO's importer verifies`;
  }
  return null;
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

// ── The lock's rows ───────────────────────────────────────────────────────

/**
 * Why each row of a parsed cluster.lock.toml is not as the lock's writers
 * write one, each naming its row; empty when every row is (ADR-0083 §2,
 * amended 2026-12-22).
 *
 * A row holds the keys its struct declares (`struct ClusterLock`,
 * manifest/cluster.capnp), each of the type declared, read by the schema
 * generated from it: a key the struct does not define, or a value of another
 * type, is refused at its path, as cluster.toml's parser refuses one
 * (`issueLines`). A lock of that shape names each image as written, by the
 * grammar above:
 *
 *   - an `[[images]]` row records an image that names a registry or writes a
 *     digest, and a `[[localBuilds]]` row a local build, each by the
 *     reference a bundle declares (`ref`), in one row of its table, at its
 *     sha256 `digest`: the one the reference writes, when it writes one;
 *   - an input's `oci` row and each of its `ociBundles` rows name the image
 *     by `identifier`, a name with no tag or digest, and record its tag as
 *     `version` and its sha256 digest as `digest`, each when there is one.
 *     A row with no digest says why (`unresolved`), and its identifier names
 *     a registry: a bare name is a local build (§4), which no input's row
 *     records;
 *   - each `ociBundles` row names the bundle that runs its image, and no two
 *     rows name one bundle, since which image runs it would be a guess.
 *
 * And each `[[generatedBackends]]` row names its backend, and writes only the
 * fields every row writes and the ones its kind reads (`GENERATED_KINDS`): a
 * udsForward row names its socket as a canonical absolute path, as the
 * input's connection does (ADR-0051 §3, §5, §6).
 *
 * What a driver derives from an image and records on its row (`rootfs`)
 * holds the keys its struct declares, and what each value means is the
 * driver's to read.
 *
 * @param {unknown} lock
 * @returns {string[]}
 */
export function lockProblems(lock) {
  if (!isTable(lock)) return ["the lock is not a table"];
  // The rules below read a lock of the declared shape, so a lock of another
  // is refused for its shape alone. The schema reads the lock as capnp reads
  // one, where a table the lock leaves out is a struct capnp has not set; the
  // rules read the tables it writes, as every reader does.
  const shape = ClusterLockSchema.safeParse(capnpShape(lock, "ClusterLock"));
  if (!shape.success) return issueLines(shape.error.issues);
  const problems = [];
  for (const table of ["images", "localBuilds"]) {
    const refs = new Map();
    for (const [i, row] of (lock[table] ?? []).entries()) {
      const problem = operatorRowProblem(table, row, refs, i + 1);
      const ref = typeof row.ref === "string" ? ` (ref ${JSON.stringify(row.ref)})` : "";
      if (problem !== null) problems.push(`[[${table}]] row ${i + 1}${ref}: ${problem}`);
    }
  }
  const bundles = new Map();
  for (const [name, row] of Object.entries(lock.inputs ?? {})) {
    if (row.oci !== undefined) {
      const problem = namedImageProblem(row.oci);
      if (problem !== null) problems.push(`[inputs.${name}.oci]: ${problem}`);
    }
    for (const [i, entry] of (row.ociBundles ?? []).entries()) {
      const named = typeof entry.bundle === "string" && entry.bundle !== "";
      const where = `[[inputs.${name}.ociBundles]] row ${i + 1}${named ? ` (bundle ${JSON.stringify(entry.bundle)})` : ""}`;
      let problem;
      if (!named) problem = "it names no bundle, the one that runs its image";
      else if (bundles.has(entry.bundle)) {
        problem = `${bundles.get(entry.bundle)} names the same bundle, and which image runs it would be a guess`;
      } else {
        bundles.set(entry.bundle, `[[inputs.${name}.ociBundles]] row ${i + 1}`);
        problem = namedImageProblem(entry);
      }
      if (problem !== null) problems.push(`${where}: ${problem}`);
    }
  }
  for (const [i, row] of (lock.generatedBackends ?? []).entries()) {
    const named = typeof row.name === "string" && row.name !== "" ? ` (name ${JSON.stringify(row.name)})` : "";
    for (const problem of generatedRowProblems(row)) problems.push(`[[generatedBackends]] row ${i + 1}${named}: ${problem}`);
  }
  return problems;
}

/**
 * The fields of a `[[generatedBackends]]` row that one kind of backend reads,
 * beside those every row writes (ADR-0051 §3). The gateway reaches an
 * mcpProxy upstream by a binding, or through a vault service (ADR-0092 §6),
 * and a udsForward one at its socket, so a row that writes the other kind's
 * field writes one nothing reads. capnp
 * cannot say so of fields a struct already holds, which no union can take
 * in, so it is said here; the test holds the kinds to `GeneratedBackendKind`.
 */
export const GENERATED_KINDS = Object.freeze({
  mcpProxy: Object.freeze({ row: "an mcpProxy row", fields: Object.freeze(["urlBinding", "serviceBinding", "vaultService", "requiresSession"]) }),
  udsForward: Object.freeze({ row: "a udsForward row", fields: Object.freeze(["socketPath"]) }),
});

/**
 * Why a `[[generatedBackends]]` row of the declared shape is not as the
 * resolver writes one.
 *
 * @param {Record<string, unknown>} row
 * @returns {string[]}
 */
function generatedRowProblems(row) {
  const problems = [];
  if (row.name === undefined || row.name === "") problems.push("it names no backend");
  const kind = typeof row.kind === "string" ? row.kind : "mcpProxy";
  const its = `${GENERATED_KINDS[kind].row}${"kind" in row ? "" : " (it names no kind)"}`;
  for (const [other, { row: otherRow, fields }] of Object.entries(GENERATED_KINDS)) {
    if (other === kind) continue;
    for (const field of fields) {
      if (field in row) problems.push(`it writes ${field}, which only ${otherRow} reads, and it is ${its}`);
    }
  }
  // A vault service stands in place of both bindings (ADR-0092 §6).
  if ((row.vaultService ?? "") !== "") {
    const beside = ["serviceBinding", "urlBinding"].filter((field) => (row[field] ?? "") !== "");
    if (beside.length > 0) problems.push(`it writes vaultService and ${beside.join(" and ")}, and a backend is reached one way (ADR-0092 §6)`);
  }
  if (kind === "udsForward") {
    if (row.socketPath === undefined || row.socketPath === "") {
      problems.push("it is a udsForward row and names no socket (socketPath)");
    } else if (!isCanonicalAbsolutePath(row.socketPath)) {
      problems.push(`its socketPath, ${JSON.stringify(row.socketPath)}, is not a canonical absolute path: ${CANONICAL_PATH_RULE}`);
    }
  }
  return problems;
}

/**
 * Why row `number` of `[[images]]` or `[[localBuilds]]` is not one, or null;
 * `refs` holds the reference of each row above, with its number.
 */
function operatorRowProblem(table, row, refs, number) {
  if (typeof row.ref !== "string") return "it names no ref, the reference a bundle declares";
  const problem = imageRefProblem(row.ref);
  if (problem !== null) return `the reference ${problem}`;
  if (isLocalBuild(row.ref) !== (table === "localBuilds")) {
    return table === "images"
      ? "the reference is a local build, which [[localBuilds]] records"
      : "the reference names a registry or writes a digest, so [[images]] records it";
  }
  if (refs.has(row.ref)) return `[[${table}]] row ${refs.get(row.ref)} records the same reference`;
  refs.set(row.ref, number);
  const written = parseImageRef(row.ref).digest;
  return digestProblem(row.digest) ??
    (written !== null && row.digest !== written ? `its digest is not ${written}, the one the reference writes` : null);
}

/** Why an input's `oci` row, or a producer's `ociBundles` row, does not name its image, or null. */
function namedImageProblem(row) {
  if (typeof row.identifier !== "string") return "it names no identifier, the image's name";
  const problem = imageRefProblem(row.identifier);
  if (problem !== null) return `its identifier ${JSON.stringify(row.identifier)} ${problem}`;
  const { registry, tag, digest } = parseImageRef(row.identifier);
  if (tag !== null || digest !== null) {
    return `its identifier ${JSON.stringify(row.identifier)} writes a ${tag !== null ? "tag" : "digest"}: an identifier ` +
      "is the image's name, and the row records its tag as version and its digest as digest";
  }
  if (row.version !== undefined) {
    const tagged = `${row.identifier}:${row.version}`;
    if (typeof row.version !== "string" || imageRefProblem(tagged) !== null || parseImageRef(tagged).tag !== row.version) {
      return `its version ${JSON.stringify(row.version)} is not a tag Docker reads: 1 to 128 letters, digits, "_", "." ` +
        `and "-", starting with neither "." nor "-"`;
    }
  }
  if (row.digest !== undefined) {
    return digestProblem(row.digest) ?? (row.unresolved === undefined ? null : "it records both a digest and why it has none (unresolved)");
  }
  if (typeof row.unresolved !== "string" || row.unresolved === "") {
    return "it records no digest, and not why: a row with no digest says why, as unresolved";
  }
  return registry === null
    ? `its identifier ${JSON.stringify(row.identifier)} names no registry, and it records no digest: a bare name is a ` +
      "local build (ADR-0083 §4), which no input's row records"
    : null;
}

/** Why a row's `digest` is not a sha256 digest, or null. */
function digestProblem(digest) {
  if (digest === undefined) return "it records no digest";
  return isSha256Digest(digest)
    ? null
    : `its digest ${JSON.stringify(digest)} is not a sha256 digest, "sha256:" and 64 lowercase hexadecimal characters`;
}

/**
 * `lock`, a parsed cluster.lock.toml, when every row it holds is as the
 * lock's writers write one (`lockProblems`). Otherwise it throws,
 * naming `where` and each row that is not, so every command refuses the
 * same rows: `readLock` (cluster/lockfile.mjs) holds a lock as it reads the
 * file, and each function here that derives an image from one holds it
 * again, whoever parsed it. A lock is a table; `{}` stands for none.
 *
 * @template T
 * @param {T} lock
 * @returns {T}
 */
export function heldLock(lock, where = "cluster.lock.toml") {
  const problems = lockProblems(lock);
  if (problems.length === 0) return lock;
  throw new Error(
    `${where} is not read: no writer of the lock writes ${problems.length === 1 ? "this row" : "these rows"}, and ` +
      `every command reads the lock alike (ADR-0083 §2):\n${problems.map((problem) => `  - ${problem}`).join("\n")}\n` +
      "Correct each, or remove it: `cloister cluster resolve` writes an input's rows, an [[images]] row and the " +
      "[[generatedBackends]] rows again, `cloister runtime import` a rootfs row, and a [[localBuilds]] row records " +
      "the digest of the build to run.",
  );
}

/**
 * The lock's pins for operator images (ADR-0083 §2): Map(declared reference →
 * digest), from its `[[images]]` rows. `cluster resolve` writes them.
 */
export function lockedImages(lock) {
  return new Map((heldLock(lock).images ?? []).map((row) => [row.ref, row.digest]));
}

/**
 * The operator images a cluster declares (ADR-0083 §2): Map(reference → the
 * bundles that name it), from each bundle's `[bundles.external] image` as the
 * parser reads it (`parseTomlToCluster`), which refuses one that is not a
 * reference cloister reads. A bundle that names none runs an input's image,
 * and is left out. `cluster resolve` pins these, and every writer of the lock
 * keeps their rows (`declaredImageRefs`, cluster/lockfile.mjs).
 *
 * A cluster read as TOML alone is refused: its bundle writes `kind` as the
 * name of its kind, where the parser's gives a table holding that kind's
 * fields, so no bundle would name an image, and a writer of the lock would
 * drop the row of every image it was not given.
 *
 * @param {{bundles?: Array}} cluster the parsed cluster.toml
 * @returns {Map<string, string[]>}
 */
export function operatorImages(cluster) {
  const refs = new Map();
  for (const bundle of cluster?.bundles ?? []) {
    if (!isTable(bundle.kind)) {
      throw new Error(
        `internal: bundle ${JSON.stringify(bundle.name)} has no kind table, so this is not a cluster the parser read: ` +
          "read cluster.toml with parseTomlToCluster (cli/lib/cluster/toml-to-cluster.mjs)",
      );
    }
    const ref = bundle.kind.external?.image ?? "";
    if (ref !== "") refs.set(ref, [...(refs.get(ref) ?? []), bundle.name]);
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
  if (ref === "") return null;
  if (parseImageRef(ref).digest) return ref;
  const digest = images.get(ref);
  return digest ? `${ref}@${digest}` : null;
}

/**
 * The reference an input's `oci` row, or a producer's `ociBundles` row,
 * names, from a lock held as its readers hold it (`heldLock`): its digest
 * when it records one, else its tag. Null for no row.
 */
export function ociImageRef(oci) {
  if (oci === undefined || oci === null) return null;
  if (oci.digest !== undefined) return `${oci.identifier}@${oci.digest}`;
  if (oci.version !== undefined) return `${oci.identifier}:${oci.version}`;
  return oci.identifier;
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
  const override = typeof operatorImage === "string" ? operatorImage : "";
  if (override !== "") return { ref: pinnedImage(override, images) ?? override, by: "operator", declared: override };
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
    : `cluster.lock.toml records no image of an input that runs in it. Declare its image, or run in it an ` +
      `input whose server.json names one (ADR-0083 §1)`;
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
 * runtime through `lockedPin` (runtime/rootfs-lock.mjs). The lock is held
 * first (`heldLock`), which refuses two rows naming one bundle, since which
 * one runs it would be a guess.
 */
export function ociBundleClaims(lock) {
  const claims = new Map();
  for (const [input, row] of Object.entries(heldLock(lock).inputs ?? {})) {
    for (const entry of row.ociBundles ?? []) claims.set(entry.bundle, { input, row: entry });
  }
  return claims;
}

/**
 * Every image pin in a parsed lock, as the two maps `resolveBundleImage`
 * reads: each input's own `oci`, and each bundle a multi-image producer names.
 */
export function ociPins(lock) {
  const ociByInput = new Map();
  for (const [name, row] of Object.entries(heldLock(lock).inputs ?? {})) {
    if (row.oci !== undefined) ociByInput.set(name, row.oci);
  }
  const ociByBundle = new Map([...ociBundleClaims(lock)].map(([bundle, { row }]) => [bundle, row]));
  return { ociByInput, ociByBundle, images: lockedImages(lock) };
}
