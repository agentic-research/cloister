// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cluster.lock.toml is read one way (ADR-0083 §2, amended 2026-12-22). Every
// command reads it through `readLock` (cli/lib/cluster/lockfile.mjs). A lock
// names its format first, and one in the format before this one is read as
// this one. Its rows are the ones `struct ClusterLock` declares
// (manifest/cluster.capnp): the schema generated from it refuses a key the
// struct does not define, or a value of another type, at its path, and rows
// of that shape are held to the rows the lock's writers write (`lockProblems`
// and `heldLock`, cli/lib/oci-artifact.mjs). So every command refuses a row
// no writer writes alike, naming the file and the row. A writer writes the
// lock in this cloister's format (`lockText`), reads the one it replaces as
// written (`previousLock`), and reads what it would write back before it
// writes it.
//
// Run with: node --test cli/test/cluster/lock-reading.test.mjs

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ClusterLockSchema, GeneratedBackendKindSchema, GeneratedBackendSchema } from "../../../src/generated/cluster.zod.ts";
import { CANONICAL_PATH_RULE } from "../../lib/canonical-path.mjs";
import { GENERATED_KINDS, heldLock, imageRefProblem, lockProblems } from "../../lib/oci-artifact.mjs";
import { clusterLock } from "../../lib/cluster/cluster-lock.mjs";
import { LOCK_SCHEMA, lockText, previousLock, readLock, readLockText, V1_SCHEMA, writeLockfile } from "../../lib/cluster/lockfile.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { main as clusterMain } from "../../commands/cluster.mjs";
import { main as inspectMain } from "../../commands/inspect.mjs";
import { main as runtimeMain } from "../../commands/runtime.mjs";
import { main as pullMain } from "../../commands/artifacts-pull.mjs";
import { trackedFiles } from "../../../lint/lib/tracked-files.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const D = (c) => `sha256:${c.repeat(64)}`;
const B3 = (c) => `blake3-256:${c.repeat(64)}`;
const SHA256 = '"sha256:" and 64 lowercase hexadecimal characters';
const TAG = 'is not a tag Docker reads: 1 to 128 letters, digits, "_", "." and "-", starting with neither "." nor "-"';
const WHY = "it records no digest, and not why: a row with no digest says why, as unresolved";
const NAME = "an identifier is the image's name, and the row records its tag as version and its digest as digest";

/** A directory of its own, removed after `run`, by its real path: the path a command names it by. */
async function inDir(run) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cloister-lock-reading-")));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A value as plain objects: the TOML reader makes each table with no prototype. */
const plain = (value) => JSON.parse(JSON.stringify(value));

/** The message `fn` throws. */
function refusalOf(fn) {
  try {
    fn();
  } catch (error) {
    return error.message;
  }
  assert.fail("nothing was refused");
}

// Each rule a row breaks, and what the reader says of the row. A lock not of
// the declared shape is refused for its shape alone, at each path the schema
// names; a lock of that shape is held to the rows the writers write.
const REFUSED = [
  ["the lock is a table", [], "the lock is not a table"],

  // ── The shape `struct ClusterLock` declares ──
  ["[[images]] is a list of tables", { images: "ghcr.io/o/app:1" }, "images: Invalid input: expected array, received string"],
  ["[[localBuilds]] is a list of tables", { localBuilds: [{ ref: "app", digest: D("a") }, 1] }, "localBuilds.1: Invalid input: expected object, received number"],
  ["a digest is text", { images: [{ ref: "ghcr.io/o/app:1", digest: 1 }] }, "images.0.digest: Invalid input: expected string, received number"],
  ["[inputs.<name>] is a table of tables", { inputs: [] }, "inputs: Invalid input: expected record, received array"],
  ["an input's row is a table", { inputs: { x: "ghcr.io/o/x" } }, "inputs.x: Invalid input: expected object, received string"],
  ["its oci row is a table", { inputs: { x: { oci: "ghcr.io/o/x" } } }, "inputs.x.oci: Invalid input: expected object, received string"],
  ["a version is text", { inputs: { x: { oci: { identifier: "ghcr.io/o/x", version: 1, digest: D("a") } } } },
    "inputs.x.oci.version: Invalid input: expected string, received number"],
  ["why a row records no digest is said in a word the lock declares", { inputs: { x: { oci: { identifier: "ghcr.io/o/x", version: "1", unresolved: "" } } } },
    'inputs.x.oci.unresolved: Invalid option: expected one of "absent"|"unauthorized"|"unreachable"'],
  ["one a registry answers", { inputs: { x: { oci: { identifier: "ghcr.io/o/x", version: "1", unresolved: "notApplicable" } } } },
    'inputs.x.oci.unresolved: Invalid option: expected one of "absent"|"unauthorized"|"unreachable"'],
  ["a producer's rows are a list of tables", { inputs: { x: { ociBundles: { bundle: "web" } } } },
    "inputs.x.ociBundles: Invalid input: expected array, received object"],
  ["a rootfs is a list of rows, one per platform", { localBuilds: [{ ref: "app:2", digest: D("6"), rootfs: B3("0") }] },
    "localBuilds.0.rootfs: Invalid input: expected array, received string"],
  ["how an import treated links is a word the lock declares",
    { localBuilds: [{ ref: "app", digest: D("a"), rootfs: [{ platform: "linux/arm64", digest: B3("b"), image: D("a"), symlinks: "follow" }] }] },
    'localBuilds.0.rootfs.0.symlinks: Invalid option: expected one of "preserve"|"refuse"|"resolve"'],
  // The record an import wrote before cloister-1c4ef5 said no platform. No
  // row declares its keys, so it is refused as any other undeclared key is.
  ["the flat rootfs record is keys no row declares",
    { inputs: { x: { oci: { identifier: "ghcr.io/o/x", digest: D("a"), rootfs: B3("b"), rootfsImage: D("a"), rootfsSymlinks: "resolve" } } } },
    ["inputs.x.oci.rootfs: Invalid input: expected array, received string", 'inputs.x.oci: Unrecognized keys: "rootfsImage", "rootfsSymlinks"']],
  ["beside rows too", { inputs: { x: { oci: { identifier: "ghcr.io/o/x", digest: D("a"), rootfsImage: D("a"), rootfs: [] } } } },
    'inputs.x.oci: Unrecognized key: "rootfsImage"'],
  ["a backend's kind is one the row declares", { generatedBackends: [{ name: "lsp", kind: "tcp" }] },
    'generatedBackends.0.kind: Invalid option: expected one of "mcpProxy"|"udsForward"'],

  // ── The rows the writers write ──
  ["an operator's row names its reference", { images: [{ digest: D("a") }] }, "[[images]] row 1: it names no ref, the reference a bundle declares"],
  ...["ghcr.io/O/app:1", " ghcr.io/o/app:1", "ghcr.io/o//app:1", ""].map((ref) => [
    `a reference Docker reads: ${JSON.stringify(ref)}`, { images: [{ ref, digest: D("a") }] },
    `[[images]] row 1 (ref ${JSON.stringify(ref)}): the reference ${imageRefProblem(ref)}`,
  ]),
  ["a local build is a [[localBuilds]] row", { images: [{ ref: "app:1", digest: D("a") }] },
    '[[images]] row 1 (ref "app:1"): the reference is a local build, which [[localBuilds]] records'],
  ["an image a registry serves is an [[images]] row", { localBuilds: [{ ref: "ghcr.io/o/app:1", digest: D("a") }] },
    '[[localBuilds]] row 1 (ref "ghcr.io/o/app:1"): the reference names a registry or writes a digest, so [[images]] records it'],
  ["one written by digest is too", { localBuilds: [{ ref: `app@${D("a")}`, digest: D("a") }] },
    `[[localBuilds]] row 1 (ref "app@${D("a")}"): the reference names a registry or writes a digest, so [[images]] records it`],
  ["one row per reference", { images: [{ ref: "ghcr.io/o/app:1", digest: D("a") }, { ref: "ghcr.io/o/b", digest: D("b") }, { ref: "ghcr.io/o/app:1", digest: D("c") }] },
    '[[images]] row 3 (ref "ghcr.io/o/app:1"): [[images]] row 1 records the same reference'],
  ["an operator's row records a digest", { localBuilds: [{ ref: "app" }] }, '[[localBuilds]] row 1 (ref "app"): it records no digest'],
  ...["sha256:aa", `sha256:${"A".repeat(64)}`, `sha512:${"a".repeat(128)}`, D("a").slice(7), ""].map((digest) => [
    `a sha256 digest: ${JSON.stringify(digest)}`, { images: [{ ref: "ghcr.io/o/app:1", digest }] },
    `[[images]] row 1 (ref "ghcr.io/o/app:1"): its digest ${JSON.stringify(digest)} is not a sha256 digest, ${SHA256}`,
  ]),
  ["the digest the reference writes", { images: [{ ref: `ghcr.io/o/app@${D("a")}`, digest: D("b") }] },
    `[[images]] row 1 (ref "ghcr.io/o/app@${D("a")}"): its digest is not ${D("a")}, the one the reference writes`],
  ["an input's row names its image", { inputs: { x: { oci: { digest: D("a") } } } }, "[inputs.x.oci]: it names no identifier, the image's name"],
  ...["ghcr.io/O/x", " ghcr.io/o/x", ""].map((identifier) => [
    `an identifier Docker reads: ${JSON.stringify(identifier)}`, { inputs: { x: { oci: { identifier, digest: D("a") } } } },
    `[inputs.x.oci]: its identifier ${JSON.stringify(identifier)} ${imageRefProblem(identifier)}`,
  ]),
  ["an identifier writes no tag", { inputs: { x: { oci: { identifier: "ghcr.io/o/x:1", digest: D("a") } } } },
    `[inputs.x.oci]: its identifier "ghcr.io/o/x:1" writes a tag: ${NAME}`],
  ["an identifier writes no digest", { inputs: { x: { oci: { identifier: `ghcr.io/o/x@${D("a")}`, digest: D("a") } } } },
    `[inputs.x.oci]: its identifier "ghcr.io/o/x@${D("a")}" writes a digest: ${NAME}`],
  ...["", "-1", ".1", "a".repeat(129), "1 2"].map((version) => [
    `a version Docker reads as a tag: ${JSON.stringify(version)}`, { inputs: { x: { oci: { identifier: "ghcr.io/o/x", version, digest: D("a") } } } },
    `[inputs.x.oci]: its version ${JSON.stringify(version)} ${TAG}`,
  ]),
  ["an input's digest is sha256", { inputs: { x: { oci: { identifier: "ghcr.io/o/x", digest: "sha256:aa" } } } },
    `[inputs.x.oci]: its digest "sha256:aa" is not a sha256 digest, ${SHA256}`],
  ["a row records a digest or why it has none, not both", { inputs: { x: { oci: { identifier: "ghcr.io/o/x", digest: D("a"), unresolved: "unauthorized" } } } },
    "[inputs.x.oci]: it records both a digest and why it has none (unresolved)"],
  ["a row with no digest says why", { inputs: { x: { oci: { identifier: "ghcr.io/o/x", version: "1" } } } }, `[inputs.x.oci]: ${WHY}`],
  ["a bare name is a local build, which no input's row records", { inputs: { x: { oci: { identifier: "x", version: "1", unresolved: "unauthorized" } } } },
    '[inputs.x.oci]: its identifier "x" names no registry, and it records no digest: a bare name is a local build (ADR-0083 §4), ' +
      "which no input's row records"],
  ["a producer's row names the bundle that runs its image", { inputs: { x: { ociBundles: [{ identifier: "ghcr.io/o/web", digest: D("a") }] } } },
    "[[inputs.x.ociBundles]] row 1: it names no bundle, the one that runs its image"],
  ["by a name", { inputs: { x: { ociBundles: [{ bundle: "", identifier: "ghcr.io/o/web", digest: D("a") }] } } },
    "[[inputs.x.ociBundles]] row 1: it names no bundle, the one that runs its image"],
  ["one row per bundle, across producers", {
    inputs: {
      a: { ociBundles: [{ bundle: "web", identifier: "ghcr.io/a/web", digest: D("a") }] },
      b: { ociBundles: [{ bundle: "db", identifier: "ghcr.io/b/db", digest: D("b") }, { bundle: "web", identifier: "ghcr.io/b/web", digest: D("c") }] },
    },
  }, '[[inputs.b.ociBundles]] row 2 (bundle "web"): [[inputs.a.ociBundles]] row 1 names the same bundle, and which image runs it would be a guess'],
  ["a producer's row names its image as an input's row does", { inputs: { x: { ociBundles: [{ bundle: "web", identifier: "ghcr.io/o/web", version: "1" }] } } },
    `[[inputs.x.ociBundles]] row 1 (bundle "web"): ${WHY}`],
  ["a backend's row names it", { generatedBackends: [{ input: "x" }] }, "[[generatedBackends]] row 1: it names no backend"],
  // ADR-0051 §3: a row reached by a binding is mcpProxy, and one at a socket udsForward.
  ["a row reached by a binding writes no socket", { generatedBackends: [{ name: "lsp", urlBinding: "LLO_MCP_URL", socketPath: "/run/lsp.sock" }] },
    '[[generatedBackends]] row 1 (name "lsp"): it writes socketPath, which only a udsForward row reads, and it is an mcpProxy row (it names no kind)'],
  // ADR-0092 §6: a vault service stands in place of both bindings, on an mcpProxy row.
  ["a row reached through a vault service writes no binding", { generatedBackends: [{ name: "lsp", urlBinding: "", serviceBinding: "LSP_MCP", vaultService: "lsp" }] },
    '[[generatedBackends]] row 1 (name "lsp"): it writes vaultService and serviceBinding, and a backend is reached one way (ADR-0092 §6)'],
  ["neither of them", { generatedBackends: [{ name: "lsp", urlBinding: "LLO_MCP_URL", serviceBinding: "LSP_MCP", vaultService: "lsp" }] },
    '[[generatedBackends]] row 1 (name "lsp"): it writes vaultService and serviceBinding and urlBinding, and a backend is reached one way (ADR-0092 §6)'],
  ["a row at a socket writes no vault service", { generatedBackends: [{ name: "local", kind: "udsForward", socketPath: "/run/local.sock", vaultService: "lsp" }] },
    '[[generatedBackends]] row 1 (name "local"): it writes vaultService, which only an mcpProxy row reads, and it is a udsForward row'],
  ["a row at a socket writes no binding", { generatedBackends: [{ name: "local", kind: "udsForward", socketPath: "/run/local.sock", serviceBinding: "" }] },
    '[[generatedBackends]] row 1 (name "local"): it writes serviceBinding, which only an mcpProxy row reads, and it is a udsForward row'],
  ["a row at a socket names it", { generatedBackends: [{ name: "local", kind: "udsForward" }] },
    '[[generatedBackends]] row 1 (name "local"): it is a udsForward row and names no socket (socketPath)'],
  ...["run/local.sock", "/run//local.sock", "/run/local.sock/", "/run/./local.sock"].map((socketPath) => [
    `as a canonical absolute path (ADR-0051 §6): ${JSON.stringify(socketPath)}`, { generatedBackends: [{ name: "local", kind: "udsForward", socketPath }] },
    `[[generatedBackends]] row 1 (name "local"): its socketPath, ${JSON.stringify(socketPath)}, is not a canonical absolute path: ${CANONICAL_PATH_RULE}`,
  ]),
];

test("a row no writer of the lock writes is refused by its table and row, saying why", () => {
  for (const [rule, lock, problems] of REFUSED) assert.deepEqual(lockProblems(lock), [problems].flat(), rule);
});

/** The schema a value is declared with, under what wraps it: a reference, a default, an optional or a read-only list. */
function declared(schema) {
  let at = schema;
  for (;;) {
    const { def } = at._zod;
    if (def.type === "lazy") at = def.getter();
    else if (def.type === "default" || def.type === "optional" || def.type === "readonly") at = def.innerType;
    else return at;
  }
}

/**
 * Each table the schema declares, by its path, with a function that makes the
 * lock holding one there: one table in each list and map on the way, and
 * `holding` at the end.
 */
function tablesOf(schema, path = [], lockWith = (holding) => holding) {
  const { def } = declared(schema)._zod;
  if (def.type === "object") {
    return [{ path, lockWith }, ...Object.entries(def.shape).flatMap(([key, field]) =>
      tablesOf(field, [...path, key], (holding) => lockWith({ [key]: holding })))];
  }
  if (def.type === "array") return tablesOf(def.element, [...path, 0], (holding) => lockWith([holding]));
  if (def.type === "record") return tablesOf(def.valueType, [...path, "x"], (holding) => lockWith({ x: holding }));
  return [];
}

test("every table the lock declares refuses a key it does not define, at its path, read from a file as from a value", () => {
  const tables = tablesOf(ClusterLockSchema);
  const paths = tables.map(({ path }) => path.join("."));
  // The walk reaches each struct, to the rootfs rows of each image row.
  for (const path of ["", "inputs.x", "inputs.x.oci", "inputs.x.oci.rootfs.0", "inputs.x.ociBundles.0", "inputs.x.ociBundles.0.rootfs.0",
    "generatedBackends.0", "images.0", "images.0.rootfs.0", "localBuilds.0", "localBuilds.0.rootfs.0"]) {
    assert.ok(paths.includes(path), `${JSON.stringify(path)} is not among ${paths.join(", ")}`);
  }
  // A key named for a property every object has is a key like any other.
  for (const { path, lockWith } of tables) {
    for (const key of ["unread", "__proto__", "constructor"]) {
      const problem = `${path.join(".") || "<root>"}: Unrecognized key: ${JSON.stringify(key)}`;
      const lock = lockWith({ [key]: true });
      assert.deepEqual(lockProblems(lock), [problem], problem);
      assert.equal(refusalOf(() => readLockText(lockText({ schema: LOCK_SCHEMA, ...lock }), "c.lock")), refusal("c.lock", [problem]));
    }
  }
});

test("each backend kind reads fields a backend row declares, and is a kind the row may name", () => {
  assert.deepEqual(Object.keys(GENERATED_KINDS).sort(), [...GeneratedBackendKindSchema.options].sort());
  const fields = Object.keys(declared(GeneratedBackendSchema)._zod.def.shape);
  const read = Object.values(GENERATED_KINDS).flatMap((kind) => kind.fields);
  for (const field of read) assert.ok(fields.includes(field) && field !== "kind", field);
  assert.equal(new Set(read).size, read.length, "a field is read by one kind");
});

// What resolve, an operator and the microVM driver write, as they write it.
const WRITTEN = {
  schema: LOCK_SCHEMA,
  cluster: "shop",
  version: "0.1.0",
  inputs: {
    pinned: {
      ref: "github://o/pinned/server.json@v1", resolved: "1.0.0", sha256: D("9"), fetchedFrom: "https://example.com/server.json", signer: "", bytes: 412,
      oci: { identifier: "ghcr.io/o/pinned", version: "1.0.0", digest: D("a") },
    },
    untagged: { oci: { identifier: "ghcr.io/o/untagged", digest: D("b") } },
    unresolved: { oci: { identifier: "registry.example.com:5000/o/unresolved", version: "2", unresolved: "unauthorized", unresolvedDetail: "401 from the registry" } },
    producer: {
      ociBundles: [
        { bundle: "web", identifier: "ghcr.io/o/web", version: "3", digest: D("c"), declaredTier: "cluster", declaredKind: "external", declaredHttpPort: 8080 },
        { bundle: "db", identifier: "ghcr.io/o/db", version: "3", unresolved: "unreachable" },
      ],
    },
    unpublished: { ref: "file:///server.json" },
    imported: {
      oci: {
        identifier: "ghcr.io/o/imported", digest: D("d"),
        rootfs: [{ platform: "linux/arm64", digest: B3("e"), image: D("d"), symlinks: "resolve" }],
      },
    },
  },
  generatedBackends: [
    { input: "pinned", name: "lsp", handlesPrefix: "lsp_", claims: ["hover"], dynamicTools: true, urlBinding: "", serviceBinding: "LSP_MCP", requiresSession: true },
    { input: "local", name: "local", handlesPrefix: "", claims: [], dynamicTools: true, kind: "udsForward", socketPath: "/run/local/mcp.sock" },
  ],
  images: [
    { ref: "ghcr.io/o/app:1", digest: D("1") },
    { ref: `ghcr.io/o/written@${D("2")}`, digest: D("2") },
    { ref: "localhost:5000/app", digest: D("3") },
    { ref: "Registry/app", digest: D("4") },
  ],
  localBuilds: [
    { ref: "dolt-grpc-demo/dolt", digest: D("5"), rootfs: [{ platform: "linux/amd64", digest: B3("f"), image: D("5") }] },
  ],
};

test("the rows each writer writes are read: an input's as resolve pins it, its backends, an operator's image, a local build, and what a driver records", () => {
  assert.deepEqual(lockProblems(WRITTEN), []);
  assert.deepEqual(lockProblems({}), []);
  assert.equal(heldLock(WRITTEN), WRITTEN);
  // Written as a writer writes it, and read back as written.
  assert.deepEqual(plain(readLockText(lockText(WRITTEN), "c.lock")), WRITTEN);
});

/** What every reader says of a lock read from `where`, holding the rows `problems` names. */
const refusal = (where, problems) =>
  `${where} is not read: no writer of the lock writes ${problems.length === 1 ? "this row" : "these rows"}, and every command ` +
  `reads the lock alike (ADR-0083 §2):\n${problems.map((problem) => `  - ${problem}\n`).join("")}` +
  "Correct each, or remove it: `cloister cluster resolve` writes an input's rows, an [[images]] row and the [[generatedBackends]] " +
  "rows again, `cloister runtime import` a rootfs row, and a [[localBuilds]] row records the digest of the build to run.";

test("heldLock names where the lock was read and each row it refuses, in the lock's order", () => {
  const lock = {
    inputs: { x: { oci: { identifier: "ghcr.io/o/x:1", digest: D("a") } } },
    images: [{ ref: "app:1", digest: D("b") }],
    localBuilds: [{ ref: "app" }],
  };
  const problems = [
    '[[images]] row 1 (ref "app:1"): the reference is a local build, which [[localBuilds]] records',
    '[[localBuilds]] row 1 (ref "app"): it records no digest',
    `[inputs.x.oci]: its identifier "ghcr.io/o/x:1" writes a tag: ${NAME}`,
  ];
  assert.deepEqual(lockProblems(lock), problems);
  assert.equal(refusalOf(() => heldLock(lock, "/c/cluster.lock.toml")), refusal("/c/cluster.lock.toml", problems));
  assert.equal(refusalOf(() => heldLock({ localBuilds: [{ ref: "app" }] })), refusal("cluster.lock.toml", [problems[1]]));
  // A refusal of the shape names each issue, and no rule that reads the rows.
  assert.equal(refusalOf(() => heldLock({ images: [{ ref: "app:1", digest: 1, tag: "1" }] })), refusal("cluster.lock.toml", [
    "images.0.digest: Invalid input: expected string, received number",
    'images.0: Unrecognized key: "tag"',
  ]));
  // A derivation given no lock is given none to read.
  for (const lock of [undefined, null, "", []]) assert.equal(refusalOf(() => heldLock(lock)), refusal("cluster.lock.toml", ["the lock is not a table"]));
});

const BAD_ROW = `schema = "${LOCK_SCHEMA}"\n\n[[images]]\nref = "ghcr.io/o/app:1"\ndigest = "sha256:aa"\n`;
const BAD_PROBLEM = `[[images]] row 1 (ref "ghcr.io/o/app:1"): its digest "sha256:aa" is not a sha256 digest, ${SHA256}`;

test("readLock: no file is no lock; one that is not TOML, or holds a row no writer writes, is refused by its path", async () => {
  await inDir((dir) => {
    const path = join(dir, "cluster.lock.toml");
    assert.equal(readLock(path), null);
    writeFileSync(path, `schema = "${LOCK_SCHEMA}"\n\n[[images]]\nref = "ghcr.io/o/app:1"\ndigest = "${D("a")}"\n`);
    assert.deepEqual(plain(readLock(path)), { schema: LOCK_SCHEMA, images: [{ ref: "ghcr.io/o/app:1", digest: D("a") }] });
    writeFileSync(path, BAD_ROW);
    assert.equal(refusalOf(() => readLock(path)), refusal(path, [BAD_PROBLEM]));
    writeFileSync(path, "[[images]\n");
    assert.ok(refusalOf(() => readLock(path)).startsWith(`${path} is not read: it is not TOML: `));
    // A lock that cannot be read is not one that is absent.
    rmSync(path);
    mkdirSync(path);
    assert.throws(() => readLock(path), { code: "EISDIR" });
  });
});

test("readLockText names what the text is, as a tool names a lock it reads from git", () => {
  assert.equal(refusalOf(() => readLockText(BAD_ROW, "HEAD:cluster.lock.toml")), refusal("HEAD:cluster.lock.toml", [BAD_PROBLEM]));
  assert.ok(refusalOf(() => readLockText("[[images]\n", "HEAD:cluster.lock.toml")).startsWith("HEAD:cluster.lock.toml is not read: it is not TOML: "));
});

// ── The format a lock is in ──────────────────────────────────────────────

const FIRST = `A lock names its format first, as schema = "${LOCK_SCHEMA}", whose rows manifest/cluster.capnp declares (struct ClusterLock).`;

test("a lock names its format, as written: one that names none, or one this cloister does not read, is refused", () => {
  const where = "HEAD:cluster.lock.toml";
  // An empty text is a lock that says nothing of its format, not an empty lock.
  for (const text of ["", `[[images]]\nref = "ghcr.io/o/app:1"\ndigest = "${D("a")}"\n`]) {
    assert.equal(refusalOf(() => readLockText(text, where)), `${where} is not read: it does not say which format it is in. ${FIRST}`);
  }
  for (const schema of ['"cloister/lockfile/v3"', `"${LOCK_SCHEMA} "`, `"${LOCK_SCHEMA.toUpperCase()}"`]) {
    assert.equal(refusalOf(() => readLockText(`schema = ${schema}\n`, where)),
      `${where} is not read: its schema, ${schema}, is not a format this cloister reads (${LOCK_SCHEMA}, or ${V1_SCHEMA}). ${FIRST}`);
  }
  assert.deepEqual(plain(readLockText(`schema = "${LOCK_SCHEMA}"\n`, where)), { schema: LOCK_SCHEMA });
  // A note in this format is a TOML comment, which no reader sees.
  assert.equal(refusalOf(() => readLockText(`_comment = "GENERATED"\nschema = "${LOCK_SCHEMA}"\n`, where)), refusal(where, ['<root>: Unrecognized key: "_comment"']));
});

// What a cloister/lockfile/v1 writer wrote: a comment as a key, and two names
// capnp does not write a field by.
const V1_TEXT = [
  '_comment = "GENERATED by cloister cluster resolve"',
  `schema = "${V1_SCHEMA}"`,
  'cluster = "shop"',
  'version = "0.1.0"',
  "",
  "[inputs.x]",
  'ref = "github://o/x/server.json@v1"',
  'fetched_from = "https://example.com/server.json"',
  `sha256 = "${D("9")}"`,
  "",
  "[[generated_backends]]",
  'input = "x"',
  'name = "lsp"',
  "",
].join("\n");
const V1_READ = `It is a ${V1_SCHEMA} lock, read as ${LOCK_SCHEMA}: its generated_backends is read as generatedBackends, and fetched_from is read as fetchedFrom.`;

test("a cloister/lockfile/v1 lock is read as cloister/lockfile/v2: its two names renamed in place, and its comment key dropped", () => {
  const lock = readLockText(V1_TEXT, "c.lock");
  assert.deepEqual(plain(lock), {
    schema: LOCK_SCHEMA,
    cluster: "shop",
    version: "0.1.0",
    inputs: { x: { ref: "github://o/x/server.json@v1", fetchedFrom: "https://example.com/server.json", sha256: D("9") } },
    generatedBackends: [{ input: "x", name: "lsp" }],
  });
  assert.deepEqual(Object.keys(lock), ["schema", "cluster", "version", "inputs", "generatedBackends"]);
  assert.deepEqual(Object.keys(lock.inputs.x), ["ref", "fetchedFrom", "sha256"]);
  // A refusal of one says how it was read, since its rows are named as read.
  const bad = `${V1_TEXT}\n[[images]]\nref = "ghcr.io/o/app:1"\ndigest = "sha256:aa"\n`;
  assert.equal(refusalOf(() => readLockText(bad, "c.lock")), `${refusal("c.lock", [BAD_PROBLEM])}\n${V1_READ}`);
});

test("a cloister/lockfile/v1 lock that writes a name of the format after it is refused, naming the key", () => {
  for (const [from, to, key] of [["[[generated_backends]]", "[[generatedBackends]]", "generatedBackends"], ["fetched_from =", "fetchedFrom =", "[inputs.x] fetchedFrom"]]) {
    const text = V1_TEXT.replace(from, () => to);
    assert.notEqual(text, V1_TEXT, from);
    assert.equal(refusalOf(() => readLockText(text, "c.lock")),
      `c.lock is not read: it is a ${V1_SCHEMA} lock, and it writes ${key}, a key no ${V1_SCHEMA} writer wrote ` +
        `(generated_backends is read as generatedBackends, and fetched_from is read as fetchedFrom). ` +
        `Write schema = "${LOCK_SCHEMA}" if the lock is in that format, or correct the key.`);
  }
});

test("a lock is written in this cloister's format, a header above its rows, and only in it", () => {
  const text = lockText({ schema: LOCK_SCHEMA, cluster: "shop" });
  assert.equal(text, [
    "# cluster.lock.toml: what cluster.toml resolves to, by digest (ADR-0026,",
    "# ADR-0083). `cloister cluster resolve` writes it, `cloister runtime import`",
    "# records each rootfs it imports, and a [[localBuilds]] row records a local",
    "# build's digest. struct ClusterLock (manifest/cluster.capnp) declares each",
    "# row. Commit it beside cluster.toml.",
    "",
    `schema = "${LOCK_SCHEMA}"`,
    'cluster = "shop"',
    "",
  ].join("\n"));
  assert.deepEqual(plain(readLockText(text, "c.lock")), { schema: LOCK_SCHEMA, cluster: "shop" });
  for (const doc of [{}, { schema: V1_SCHEMA }, { schema: "cloister/lockfile/v3" }]) {
    assert.equal(refusalOf(() => lockText(doc)), `internal: a lock is written as ${LOCK_SCHEMA}, and this one says ${JSON.stringify(doc.schema)}`);
  }
});

test("every cluster.lock.toml this repository tracks is read, and is the text this cloister writes of it", () => {
  const locks = trackedFiles(ROOT).filter((file) => basename(file) === "cluster.lock.toml");
  assert.ok(locks.includes("cluster.lock.toml"), locks.join("\n"));
  for (const lock of locks) {
    const path = join(ROOT, lock);
    const read = readLock(path);
    assert.notEqual(read, null, lock);
    assert.equal(readFileSync(path, "utf8"), lockText(read), `${lock} is not written as ${LOCK_SCHEMA} is: write it again`);
  }
});

// ── A regeneration ───────────────────────────────────────────────────────

const SHOP = `[metadata]\nname = "shop"\nversion = "0.1.0"\n\n` +
  `[[bundles]]\nname = "app"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "ghcr.io/o/app:1"\n\n` +
  `[[bundles]]\nname = "orders"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "orders:1"\n`;

test("previousLock reads the lock a regeneration replaces as written, and refuses one that is not TOML or names no format", async () => {
  await inDir((dir) => {
    const path = join(dir, "cluster.lock.toml");
    assert.deepEqual(plain(previousLock(path)), {});
    // A row no command reads is what a regeneration writes again.
    writeFileSync(path, BAD_ROW);
    assert.deepEqual(plain(previousLock(path)), { schema: LOCK_SCHEMA, images: [{ ref: "ghcr.io/o/app:1", digest: "sha256:aa" }] });
    // A v1 lock is carried as a v2 one.
    writeFileSync(path, V1_TEXT);
    assert.deepEqual(plain(previousLock(path)), plain(readLockText(V1_TEXT, "c.lock")));
    // What a lock in no format records is not carried by a guess at it.
    writeFileSync(path, `[[images]]\nref = "ghcr.io/o/app:1"\ndigest = "${D("a")}"\n`);
    assert.equal(refusalOf(() => previousLock(path)), `${path} is not read: it does not say which format it is in. ${FIRST}`);
    writeFileSync(path, "[[images]\n");
    const message = refusalOf(() => previousLock(path));
    assert.ok(message.startsWith(`${path} is not TOML, so nothing it records can be carried into a lock written in its place: ` +
      "correct it, or remove it to write a lock without what it records ("), message);
    assert.ok(message.endsWith(")"), message);
  });
});

test("a regeneration writes an input's rows and an [[images]] row again in place of ones no command reads, in this cloister's format", async () => {
  const cluster = await parseTomlToCluster(SHOP);
  await inDir((dir) => {
    const path = join(dir, "cluster.lock.toml");
    // A cloister/lockfile/v1 lock, as one written before this format was.
    writeFileSync(path, [
      `schema = "${V1_SCHEMA}"`,
      "",
      "[inputs.x.oci]",
      'identifier = "ghcr.io/o/x:1"',
      "",
      "[[inputs.y.ociBundles]]",
      'identifier = "ghcr.io/o/web"',
      `digest = "${D("a")}"`,
      "",
      "[[images]]",
      'ref = "ghcr.io/o/app:1"',
      'digest = "sha256:aa"',
      "",
      "[[localBuilds]]",
      'ref = "orders:1"',
      `digest = "${D("c")}"`,
      "",
    ].join("\n"));
    assert.equal(lockProblems(previousLock(path)).length, 3);
    writeLockfile(path, {
      schema: LOCK_SCHEMA,
      inputs: {
        x: { oci: { identifier: "ghcr.io/o/x", version: "1", digest: D("a") } },
        y: { ociBundles: [{ bundle: "web", identifier: "ghcr.io/o/web", digest: D("a") }] },
      },
      images: [{ ref: "ghcr.io/o/app:1", digest: D("b") }],
    }, cluster);
    const written = readLock(path);
    assert.deepEqual(plain(written), {
      schema: LOCK_SCHEMA,
      inputs: {
        x: { oci: { identifier: "ghcr.io/o/x", version: "1", digest: D("a") } },
        y: { ociBundles: [{ bundle: "web", identifier: "ghcr.io/o/web", digest: D("a") }] },
      },
      images: [{ ref: "ghcr.io/o/app:1", digest: D("b") }],
      // No writer derives a local build again: its row is carried.
      localBuilds: [{ ref: "orders:1", digest: D("c") }],
    });
    assert.equal(readFileSync(path, "utf8"), lockText(written));
  });
});

test("a regeneration that would carry a row no command reads refuses it by name, and leaves the lock as it was", async () => {
  const cluster = await parseTomlToCluster(SHOP);
  await inDir((dir) => {
    const path = join(dir, "cluster.lock.toml");
    // `cloister add` resolves inputs alone, so the local build's row is carried.
    const before = `schema = "${LOCK_SCHEMA}"\n\n[[localBuilds]]\nref = "orders:1"\ndigest = "sha256:aa"\n`;
    writeFileSync(path, before);
    assert.equal(
      refusalOf(() => writeLockfile(path, { schema: LOCK_SCHEMA, inputs: {} }, cluster)),
      `${refusal(`the lock that would replace ${path}`, [`[[localBuilds]] row 1 (ref "orders:1"): its digest "sha256:aa" is not a sha256 digest, ${SHA256}`])}\n` +
        `${path} is left as it was.`,
    );
    assert.equal(readFileSync(path, "utf8"), before);
    // So is one that is not TOML: what it records would be lost.
    writeFileSync(path, "[[localBuilds]\n");
    assert.match(refusalOf(() => writeLockfile(path, { schema: LOCK_SCHEMA }, cluster)), / is not TOML, so nothing it records can be carried /);
    assert.equal(readFileSync(path, "utf8"), "[[localBuilds]\n");
  });
});

// ── Every command ────────────────────────────────────────────────────────

const ORDERS = "example.com/orders:1";
const DECLARATION = `[metadata]\nname = "lock-reading"\nversion = "0.1.0"\n\n` +
  `[[bundles]]\nname = "orders"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "${ORDERS}"\n\n` +
  `[[bundles.placements]]\nenv = "local"\nkind = "kubernetes"\nmanifest = "orders.yaml"\n`;
const pinning = (digest) => `schema = "${LOCK_SCHEMA}"\n\n[[images]]\nref = "${ORDERS}"\ndigest = "${digest}"\n`;

/** A command's output, and whether it asked anything of an engine, an importer or a process. */
function capture() {
  const out = { log: [], err: [], asked: [] };
  const ask = (what) => (...args) => {
    out.asked.push(what);
    throw new Error(`${what} was asked: ${JSON.stringify(args).slice(0, 200)}`);
  };
  return { out, io: { log: (line) => out.log.push(line), errLog: (line) => out.err.push(line), env: {}, ask } };
}

test("every command refuses a lock no writer writes, and one that is another cluster.toml's, naming the file and what is wrong, before it does anything", async () => {
  await inDir(async (dir) => {
    const lockPath = join(dir, "cluster.lock.toml");
    writeFileSync(join(dir, "cluster.toml"), DECLARATION);
    // What `inspect` compares the declaration with: it reads the lock first.
    writeFileSync(join(dir, "wrangler.toml"), 'name = "orders"\n');
    writeFileSync(lockPath, pinning(D("a")));
    // The cluster as `generate` and `lower` leave it, from a lock they read.
    const quiet = capture();
    assert.equal(await clusterMain(["generate", "--dir", dir], quiet.io), 0, quiet.out.err.join("\n"));
    assert.equal(await clusterMain(["lower", "--dir", dir, "--env", "local"], quiet.io), 0, quiet.out.err.join("\n"));
    // Every file in the directory but the lock, by its path in it.
    const files = () => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
      .filter((name) => name !== "cluster.lock.toml")
      .sort()
      .map((name) => [name, readFileSync(join(dir, name), "utf8")]));
    const made = files();
    assert.deepEqual(Object.keys(made), ["cluster.compose.yaml", "cluster.toml", "gateway/gateway.json", "orders.yaml", "wrangler.toml"]);

    const cluster = await parseTomlToCluster(DECLARATION);
    const refusals = [
      [pinning("sha256:aa"), refusal(lockPath, [`[[images]] row 1 (ref "${ORDERS}"): its digest "sha256:aa" is not a sha256 digest, ${SHA256}`])],
      // The lock of a cluster.toml that declared an input (ADR-0026, amended 2026-12-27).
      [
        `${pinning(D("a"))}\n[inputs.gone]\nref = "github://acme/gone/server.json@v1"\n`,
        `${lockPath} is not the lock of its cluster.toml:\n  - input "gone": the lock has it, and cluster.toml does not declare it\n` +
          `\`cloister cluster resolve --dir ${dir}\` writes the lock of cluster.toml as it is now (ADR-0026).`,
      ],
    ];

    const out = join(dir, "out");
    const commands = [
      ["cloister cluster generate", 2, (io) => clusterMain(["generate", "--dir", dir], io)],
      ["cloister cluster lower", 1, (io) => clusterMain(["lower", "--dir", dir, "--env", "local"], io)],
      ["cloister cluster k8s", 1, (io) => clusterMain(["k8s", "--dir", dir, "--env", "local", "--out", out, "--locked"], io)],
      // Compose: the gateway's render, which reads the lock, is checked first.
      ["cloister cluster up", 1, (io) => clusterMain(["up", "--dir", dir], { ...io, composeCmd: ["docker", "compose"], spawn: io.ask("spawn"), exec: io.ask("exec") })],
      // The microVM placement.
      ["cloister cluster up", 1, (io) => clusterMain(["up", "--dir", dir, "--env", "local"], { ...io, spawn: io.ask("spawn") })],
      ["cloister inspect", 1, (io) => inspectMain(["--dir", dir, "--wrangler", join(dir, "wrangler.toml")], io)],
      ["cloister runtime plan", 2, (io) => runtimeMain(["plan", "orders", "--workspace", "/workspace", "--dir", dir], io)],
      ["cloister runtime import", 1, (io) => runtimeMain(["import", "--bundle", "orders", "--dir", dir, "--layout", "/layout"],
        { ...io, prepareCas: () => {}, importOci: io.ask("importOci"), runHostRuntime: io.ask("runHostRuntime") })],
      ["cloister artifacts pull", 2, (io) => pullMain(["--dir", dir], { log: io.log, warn: io.errLog, error: io.errLog, env: {} })],
    ];
    for (const [text, expected] of refusals) {
      writeFileSync(lockPath, text);
      assert.equal(refusalOf(() => clusterLock(cluster, lockPath)), expected);
      for (const [command, status, run] of commands) {
        const { out: seen, io } = capture();
        assert.equal(await run(io), status, `${command}: ${seen.err.join("\n")}`);
        assert.equal(seen.err[0], `${command}: ${expected}`, command);
        assert.deepEqual(seen.asked, [], command);
        assert.deepEqual(files(), made, command);
        assert.equal(existsSync(out), false, command);
      }
    }
  });
});
