// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cluster.lock.toml is read one way (ADR-0083 §2, amended 2026-12-22). Every
// command reads it through `readLock` (cli/lib/cluster/lockfile.mjs), which
// parses it and holds each image row to the rows the lock's writers write
// (`lockImageProblems` and `heldLock`, cli/lib/oci-artifact.mjs). So every
// command refuses a row no writer writes alike, naming the file and the row.
// A writer that regenerates the lock reads the one it replaces as written
// (`previousLock`), and reads what it would write back before it writes it.
//
// Run with: node --test cli/test/cluster/lock-reading.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { heldLock, imageRefProblem, lockImageProblems } from "../../lib/oci-artifact.mjs";
import { previousLock, readLock, readLockText, writeLockfile } from "../../lib/cluster/lockfile.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { main as clusterMain } from "../../commands/cluster.mjs";
import { main as inspectMain } from "../../commands/inspect.mjs";
import { main as runtimeMain } from "../../commands/runtime.mjs";
import { main as pullMain } from "../../commands/artifacts-pull.mjs";
import { trackedFiles } from "../../../lint/lib/tracked-files.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const D = (c) => `sha256:${c.repeat(64)}`;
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

// Each rule a row breaks, and what the reader says of the row.
const REFUSED = [
  ["the lock is a table", [], "the lock is not a table"],
  ["[[images]] is a list of tables", { images: "ghcr.io/o/app:1" }, "images is not a list of [[images]] tables"],
  ["[[localBuilds]] is a list of tables", { localBuilds: [{ ref: "app", digest: D("a") }, 1] }, "localBuilds is not a list of [[localBuilds]] tables"],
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
  ...["sha256:aa", `sha256:${"A".repeat(64)}`, `sha512:${"a".repeat(128)}`, D("a").slice(7), "", 1].map((digest) => [
    `a sha256 digest: ${JSON.stringify(digest)}`, { images: [{ ref: "ghcr.io/o/app:1", digest }] },
    `[[images]] row 1 (ref "ghcr.io/o/app:1"): its digest ${JSON.stringify(digest)} is not a sha256 digest, ${SHA256}`,
  ]),
  ["the digest the reference writes", { images: [{ ref: `ghcr.io/o/app@${D("a")}`, digest: D("b") }] },
    `[[images]] row 1 (ref "ghcr.io/o/app@${D("a")}"): its digest is not ${D("a")}, the one the reference writes`],
  ["[inputs.<name>] is a table of tables", { inputs: [] }, "inputs is not a table of [inputs.<name>] tables"],
  ["an input's row is a table", { inputs: { x: "ghcr.io/o/x" } }, "[inputs.x] is not a table"],
  ["its oci row is a table", { inputs: { x: { oci: "ghcr.io/o/x" } } }, "[inputs.x.oci]: it is not a table"],
  ["an input's row names its image", { inputs: { x: { oci: { digest: D("a") } } } }, "[inputs.x.oci]: it names no identifier, the image's name"],
  ...["ghcr.io/O/x", " ghcr.io/o/x", ""].map((identifier) => [
    `an identifier Docker reads: ${JSON.stringify(identifier)}`, { inputs: { x: { oci: { identifier, digest: D("a") } } } },
    `[inputs.x.oci]: its identifier ${JSON.stringify(identifier)} ${imageRefProblem(identifier)}`,
  ]),
  ["an identifier writes no tag", { inputs: { x: { oci: { identifier: "ghcr.io/o/x:1", digest: D("a") } } } },
    `[inputs.x.oci]: its identifier "ghcr.io/o/x:1" writes a tag: ${NAME}`],
  ["an identifier writes no digest", { inputs: { x: { oci: { identifier: `ghcr.io/o/x@${D("a")}`, digest: D("a") } } } },
    `[inputs.x.oci]: its identifier "ghcr.io/o/x@${D("a")}" writes a digest: ${NAME}`],
  ...["", "-1", ".1", "a".repeat(129), "1 2", 1].map((version) => [
    `a version Docker reads as a tag: ${JSON.stringify(version)}`, { inputs: { x: { oci: { identifier: "ghcr.io/o/x", version, digest: D("a") } } } },
    `[inputs.x.oci]: its version ${JSON.stringify(version)} ${TAG}`,
  ]),
  ["an input's digest is sha256", { inputs: { x: { oci: { identifier: "ghcr.io/o/x", digest: "sha256:aa" } } } },
    `[inputs.x.oci]: its digest "sha256:aa" is not a sha256 digest, ${SHA256}`],
  ["a row records a digest or why it has none, not both", { inputs: { x: { oci: { identifier: "ghcr.io/o/x", digest: D("a"), unresolved: "unauthorized" } } } },
    "[inputs.x.oci]: it records both a digest and why it has none (unresolved)"],
  ["a row with no digest says why", { inputs: { x: { oci: { identifier: "ghcr.io/o/x", version: "1" } } } }, `[inputs.x.oci]: ${WHY}`],
  ["and says it in words", { inputs: { x: { oci: { identifier: "ghcr.io/o/x", version: "1", unresolved: "" } } } }, `[inputs.x.oci]: ${WHY}`],
  ["a bare name is a local build, which no input's row records", { inputs: { x: { oci: { identifier: "x", version: "1", unresolved: "unauthorized" } } } },
    '[inputs.x.oci]: its identifier "x" names no registry, and it records no digest: a bare name is a local build (ADR-0083 §4), ' +
      "which no input's row records"],
  ["a producer's rows are a list of tables", { inputs: { x: { ociBundles: { bundle: "web" } } } },
    "[inputs.x] ociBundles is not a list of [[inputs.x.ociBundles]] tables"],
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
];

test("a row no writer of the lock writes is refused by its table and row, saying why", () => {
  for (const [rule, lock, problem] of REFUSED) assert.deepEqual(lockImageProblems(lock), [problem], rule);
});

// What resolve, an operator and the microVM driver write, as they write it.
const WRITTEN = {
  _comment: "GENERATED",
  schema: "cloister/lockfile/v1",
  cluster: "shop",
  version: "0.1.0",
  inputs: {
    pinned: { ref: "github://o/pinned@v1", resolved: "1.0.0", oci: { identifier: "ghcr.io/o/pinned", version: "1.0.0", digest: D("a") } },
    untagged: { oci: { identifier: "ghcr.io/o/untagged", digest: D("b") } },
    unresolved: { oci: { identifier: "registry.example.com:5000/o/unresolved", version: "2", unresolved: "unauthorized" } },
    producer: {
      ociBundles: [
        { bundle: "web", identifier: "ghcr.io/o/web", version: "3", digest: D("c"), declaredTier: "cluster" },
        { bundle: "db", identifier: "ghcr.io/o/db", version: "3", unresolved: "unreachable" },
      ],
    },
    unpublished: { ref: "file:///server.json" },
    imported: {
      oci: {
        identifier: "ghcr.io/o/imported", digest: D("d"),
        rootfs: [{ platform: "linux/arm64", digest: `blake3-256:${"e".repeat(64)}`, image: D("d") }],
      },
    },
  },
  images: [
    { ref: "ghcr.io/o/app:1", digest: D("1") },
    { ref: `ghcr.io/o/written@${D("2")}`, digest: D("2") },
    { ref: "localhost:5000/app", digest: D("3") },
    { ref: "Registry/app", digest: D("4") },
  ],
  localBuilds: [
    { ref: "dolt-grpc-demo/dolt", digest: D("5"), rootfs: [{ platform: "linux/amd64", digest: `blake3-256:${"f".repeat(64)}`, image: D("5") }] },
    // What a driver derives and records is the driver's to read (`rootfsRows`
    // refuses this flat record by name), not the image rows'.
    { ref: "app:2", digest: D("6"), rootfs: `blake3-256:${"0".repeat(64)}` },
  ],
  generated_backends: [{ name: "lsp" }],
};

test("the rows each writer writes are read: an input's as resolve pins it, an operator's image, a local build, and what a driver records", () => {
  assert.deepEqual(lockImageProblems(WRITTEN), []);
  assert.deepEqual(lockImageProblems({}), []);
  assert.equal(heldLock(WRITTEN), WRITTEN);
});

/** What every reader says of a lock read from `where`, holding the rows `problems` names. */
const refusal = (where, problems) =>
  `${where} is not read: no writer of the lock writes ${problems.length === 1 ? "this row" : "these rows"}, and every command ` +
  `reads the lock alike (ADR-0083 §2):\n${problems.map((problem) => `  - ${problem}\n`).join("")}` +
  "Correct each, or remove it: `cloister cluster resolve` writes an input's rows and an [[images]] row again, and a " +
  "[[localBuilds]] row records the digest of the build to run.";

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
  assert.deepEqual(lockImageProblems(lock), problems);
  assert.equal(refusalOf(() => heldLock(lock, "/c/cluster.lock.toml")), refusal("/c/cluster.lock.toml", problems));
  assert.equal(refusalOf(() => heldLock({ localBuilds: [{ ref: "app" }] })), refusal("cluster.lock.toml", [problems[1]]));
  // A derivation given no lock is given none to read.
  for (const lock of [undefined, null, "", []]) assert.equal(refusalOf(() => heldLock(lock)), refusal("cluster.lock.toml", ["the lock is not a table"]));
});

const BAD_ROW = `schema = "cloister/lockfile/v1"\n\n[[images]]\nref = "ghcr.io/o/app:1"\ndigest = "sha256:aa"\n`;
const BAD_PROBLEM = `[[images]] row 1 (ref "ghcr.io/o/app:1"): its digest "sha256:aa" is not a sha256 digest, ${SHA256}`;

test("readLock: no file is no lock; one that is not TOML, or holds a row no writer writes, is refused by its path", async () => {
  await inDir((dir) => {
    const path = join(dir, "cluster.lock.toml");
    assert.equal(readLock(path), null);
    writeFileSync(path, `schema = "cloister/lockfile/v1"\n\n[[images]]\nref = "ghcr.io/o/app:1"\ndigest = "${D("a")}"\n`);
    assert.deepEqual(plain(readLock(path)), { schema: "cloister/lockfile/v1", images: [{ ref: "ghcr.io/o/app:1", digest: D("a") }] });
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
  assert.deepEqual(plain(readLockText("", "HEAD:cluster.lock.toml")), {});
});

test("every cluster.lock.toml this repository tracks is read", () => {
  const locks = trackedFiles(ROOT).filter((file) => basename(file) === "cluster.lock.toml");
  assert.ok(locks.includes("cluster.lock.toml"), locks.join("\n"));
  for (const lock of locks) assert.notEqual(readLock(join(ROOT, lock)), null, lock);
});

// ── A regeneration ───────────────────────────────────────────────────────

const SHOP = `[metadata]\nname = "shop"\nversion = "0.1.0"\n\n` +
  `[[bundles]]\nname = "app"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "ghcr.io/o/app:1"\n\n` +
  `[[bundles]]\nname = "orders"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "orders:1"\n`;

test("previousLock reads the lock a regeneration replaces as written, and refuses one that is not TOML", async () => {
  await inDir((dir) => {
    const path = join(dir, "cluster.lock.toml");
    assert.deepEqual(plain(previousLock(path)), {});
    // A row no command reads is what a regeneration writes again.
    writeFileSync(path, BAD_ROW);
    assert.deepEqual(plain(previousLock(path)), { schema: "cloister/lockfile/v1", images: [{ ref: "ghcr.io/o/app:1", digest: "sha256:aa" }] });
    writeFileSync(path, "[[images]\n");
    const message = refusalOf(() => previousLock(path));
    assert.ok(message.startsWith(`${path} is not TOML, so nothing it records can be carried into a lock written in its place: ` +
      "correct it, or remove it to write a lock without what it records ("), message);
    assert.ok(message.endsWith(")"), message);
  });
});

test("a regeneration writes an input's rows and an [[images]] row again in place of ones no command reads", async () => {
  const cluster = await parseTomlToCluster(SHOP);
  await inDir((dir) => {
    const path = join(dir, "cluster.lock.toml");
    writeFileSync(path, [
      'schema = "cloister/lockfile/v1"',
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
    assert.equal(lockImageProblems(previousLock(path)).length, 3);
    writeLockfile(path, {
      schema: "cloister/lockfile/v1",
      inputs: {
        x: { oci: { identifier: "ghcr.io/o/x", version: "1", digest: D("a") } },
        y: { ociBundles: [{ bundle: "web", identifier: "ghcr.io/o/web", digest: D("a") }] },
      },
      images: [{ ref: "ghcr.io/o/app:1", digest: D("b") }],
    }, cluster);
    assert.deepEqual(plain(readLock(path)), {
      schema: "cloister/lockfile/v1",
      inputs: {
        x: { oci: { identifier: "ghcr.io/o/x", version: "1", digest: D("a") } },
        y: { ociBundles: [{ bundle: "web", identifier: "ghcr.io/o/web", digest: D("a") }] },
      },
      images: [{ ref: "ghcr.io/o/app:1", digest: D("b") }],
      // No writer derives a local build again: its row is carried.
      localBuilds: [{ ref: "orders:1", digest: D("c") }],
    });
  });
});

test("a regeneration that would carry a row no command reads refuses it by name, and leaves the lock as it was", async () => {
  const cluster = await parseTomlToCluster(SHOP);
  await inDir((dir) => {
    const path = join(dir, "cluster.lock.toml");
    // `cloister add` resolves inputs alone, so the local build's row is carried.
    const before = `schema = "cloister/lockfile/v1"\n\n[[localBuilds]]\nref = "orders:1"\ndigest = "sha256:aa"\n`;
    writeFileSync(path, before);
    assert.equal(
      refusalOf(() => writeLockfile(path, { schema: "cloister/lockfile/v1", inputs: {} }, cluster)),
      `${refusal(`the lock that would replace ${path}`, [`[[localBuilds]] row 1 (ref "orders:1"): its digest "sha256:aa" is not a sha256 digest, ${SHA256}`])}\n` +
        `${path} is left as it was.`,
    );
    assert.equal(readFileSync(path, "utf8"), before);
    // So is one that is not TOML: what it records would be lost.
    writeFileSync(path, "[[localBuilds]\n");
    assert.match(refusalOf(() => writeLockfile(path, { schema: "cloister/lockfile/v1" }, cluster)), / is not TOML, so nothing it records can be carried /);
    assert.equal(readFileSync(path, "utf8"), "[[localBuilds]\n");
  });
});

// ── Every command ────────────────────────────────────────────────────────

const ORDERS = "example.com/orders:1";
const DECLARATION = `[metadata]\nname = "lock-reading"\nversion = "0.1.0"\n\n` +
  `[[bundles]]\nname = "orders"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "${ORDERS}"\n\n` +
  `[[bundles.placements]]\nenv = "local"\nkind = "kubernetes"\nmanifest = "orders.yaml"\n`;
const pinning = (digest) => `schema = "cloister/lockfile/v1"\n\n[[images]]\nref = "${ORDERS}"\ndigest = "${digest}"\n`;

/** A command's output, and whether it asked anything of an engine, an importer or a process. */
function capture() {
  const out = { log: [], err: [], asked: [] };
  const ask = (what) => (...args) => {
    out.asked.push(what);
    throw new Error(`${what} was asked: ${JSON.stringify(args).slice(0, 200)}`);
  };
  return { out, io: { log: (line) => out.log.push(line), errLog: (line) => out.err.push(line), env: {}, ask } };
}

test("every command refuses a lock no writer writes, naming the file and the row, before it does anything", async () => {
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

    writeFileSync(lockPath, pinning("sha256:aa"));
    const expected = refusalOf(() => readLock(lockPath));
    assert.equal(expected, refusal(lockPath, [`[[images]] row 1 (ref "${ORDERS}"): its digest "sha256:aa" is not a sha256 digest, ${SHA256}`]));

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
      ["pull-inputs", 2, (io) => pullMain([], { log: io.log, warn: io.errLog, error: io.errLog, env: { CLOISTER_LOCKFILE: lockPath } })],
    ];
    for (const [command, status, run] of commands) {
      const { out: seen, io } = capture();
      assert.equal(await run(io), status, `${command}: ${seen.err.join("\n")}`);
      assert.equal(seen.err[0], `${command}: ${expected}`, command);
      assert.deepEqual(seen.asked, [], command);
      assert.deepEqual(files(), made, command);
      assert.equal(existsSync(out), false, command);
    }

    // The rail that holds the lock to cluster.toml's inputs reads it the same way.
    const drift = spawnSync(process.execPath, [join(ROOT, "lint/lockfile-drift.mjs")], {
      encoding: "utf8",
      timeout: 60_000,
      env: { PATH: process.env.PATH, LINT_LOCKFILE_CLUSTER_TOML: join(dir, "cluster.toml"), LINT_LOCKFILE_LOCKFILE_TOML: lockPath },
    });
    assert.equal(drift.status, 2, drift.stderr);
    assert.equal(drift.stderr, `lint-lockfile-drift: ${expected}\n`);
  });
});
