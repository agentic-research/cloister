// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An image reference is read as Docker reads it (ADR-0083 §2, amended
// 2026-12-22): by distribution/reference's grammar and `ParseNormalizedNamed`,
// which Docker, containerd and kubelet read a reference by. Each vector here
// is a reference Docker's CLI was asked about. `docker pull` reads the
// reference before it connects to the engine, so with no engine to connect to
// it refuses a reference it does not read, and names the engine's address for
// one it does. Where Docker's CLI is installed, the last test asks it again.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { accessSync, constants, rmSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

import { ImageReferenceError, imageName, imageRefProblem, isLocalBuild, parseImageRef } from "../../lib/oci-artifact.mjs";
import { makeChannelDir } from "../../lib/cluster/up.mjs";

const HEX64 = "0123456789abcdef".repeat(4);
const SHA256 = `sha256:${HEX64}`;
const SHA384 = `sha384:${"0123456789abcdef".repeat(6)}`;
const SHA512 = `sha512:${"0123456789abcdef".repeat(8)}`;

const read = (registry, repository, tag = null, digest = null) => ({ registry, repository, tag, digest });

/**
 * References Docker reads, each with what cloister reads of it: the registry
 * as written (null for none), the rest of the name, the tag and the digest.
 */
const READ = [
  // The first component is a registry when Docker reads it as one: it holds a
  // "." or a ":", is "localhost", or holds an uppercase letter, and the
  // grammar reads it as a host.
  ["ghcr.io/acme/db:1.0", read("ghcr.io", "acme/db", "1.0")],
  ["registry.k8s.io/e2e-test-images/agnhost:2.53", read("registry.k8s.io", "e2e-test-images/agnhost", "2.53")],
  ["ghcr.io:443/acme/db", read("ghcr.io:443", "acme/db")],
  ["ghcr.io:0/db", read("ghcr.io:0", "db")],
  ["ghcr.io:99999/db", read("ghcr.io:99999", "db")],
  ["ghcr.io:08/db", read("ghcr.io:08", "db")],
  ["GHCR.IO/acme/db", read("GHCR.IO", "acme/db")],
  ["GHCR.IO:5000/x", read("GHCR.IO:5000", "x")],
  ["Foo/bar", read("Foo", "bar")],
  ["fOo/bar", read("fOo", "bar")],
  ["FOO/bar:1", read("FOO", "bar", "1")],
  ["Foo:5000/bar", read("Foo:5000", "bar")],
  ["localhost/db", read("localhost", "db")],
  ["localhost:5000/db", read("localhost:5000", "db")],
  ["LOCALHOST/db", read("LOCALHOST", "db")],
  ["Localhost/db", read("Localhost", "db")],
  ["[::1]:5000/acme/db", read("[::1]:5000", "acme/db")],
  ["[::1]/db", read("[::1]", "db")],
  ["[::]/db", read("[::]", "db")],
  ["[2001:db8::1]/db", read("[2001:db8::1]", "db")],
  ["1.2.3.4/db", read("1.2.3.4", "db")],
  ["1.2.3.4:5000/db", read("1.2.3.4:5000", "db")],
  ["xn--bcher-kva.example/db", read("xn--bcher-kva.example", "db")],
  // Docker Hub's names, as written: `registryApi` adds `library/` where
  // Docker asks for it. Docker asks a registry written in another case at
  // that name.
  ["docker.io/redis", read("docker.io", "redis")],
  ["docker.io/library/redis", read("docker.io", "library/redis")],
  ["index.docker.io/redis", read("index.docker.io", "redis")],
  ["registry-1.docker.io/library/redis", read("registry-1.docker.io", "library/redis")],
  ["Docker.io/redis", read("Docker.io", "redis")],
  // No registry: Docker Hub's to Docker, a local build to cloister (ADR-0083 §4).
  ["redis", read(null, "redis")],
  ["redis:7", read(null, "redis", "7")],
  ["library/redis", read(null, "library/redis")],
  ["cloister:0.1.0", read(null, "cloister", "0.1.0")],
  ["dolt-grpc-demo/dolt", read(null, "dolt-grpc-demo/dolt")],
  ["dolt-grpc-demo:dev", read(null, "dolt-grpc-demo", "dev")],
  ["my_host/db", read(null, "my_host/db")],
  ["my-host/db", read(null, "my-host/db")],
  ["1/2", read(null, "1/2")],
  ["a.b", read(null, "a.b")],
  ["localhost", read(null, "localhost")],
  ["localhost:5000", read(null, "localhost", "5000")],
  [`sha256:${HEX64}`, read(null, "sha256", HEX64)],
  // A first component Docker takes for a registry that its grammar reads as
  // no host: Docker reads the whole as the repository's path, under no
  // registry at all, and asks none.
  ["gh_cr.io/db", read(null, "gh_cr.io/db")],
  // Separators inside a component.
  ["ghcr.io/ac__me/db", read("ghcr.io", "ac__me/db")],
  ["ghcr.io/a-----b/c", read("ghcr.io", "a-----b/c")],
  ["ghcr.io/a__b__c/d", read("ghcr.io", "a__b__c/d")],
  ["ghcr.io/a.b/c", read("ghcr.io", "a.b/c")],
  // Tags: up to 128 characters, in either case.
  [`ghcr.io/acme/db:${"v".repeat(128)}`, read("ghcr.io", "acme/db", "v".repeat(128))],
  [`ghcr.io/acme/db:${"V".repeat(128)}`, read("ghcr.io", "acme/db", "V".repeat(128))],
  ["ghcr.io/acme/db:_x", read("ghcr.io", "acme/db", "_x")],
  ["ghcr.io/acme/db:V1", read("ghcr.io", "acme/db", "V1")],
  // Digests.
  [`ghcr.io/acme/db@${SHA256}`, read("ghcr.io", "acme/db", null, SHA256)],
  [`ghcr.io/acme/db:1.0@${SHA256}`, read("ghcr.io", "acme/db", "1.0", SHA256)],
  [`ghcr.io/acme@${SHA256}`, read("ghcr.io", "acme", null, SHA256)],
  [`dolthub/dolt-sql-server:1.86.1@${SHA256}`, read(null, "dolthub/dolt-sql-server", "1.86.1", SHA256)],
  // The longest repository path Docker reads is 255 characters, Docker Hub's
  // `library/` included.
  [`x.io/${"a".repeat(255)}`, read("x.io", "a".repeat(255))],
  [`ghcr.io/${"a".repeat(250)}`, read("ghcr.io", "a".repeat(250))],
  ["a".repeat(247), read(null, "a".repeat(247))],
  [`library/${"a".repeat(247)}`, read(null, `library/${"a".repeat(247)}`)],
];

/** References Docker reads whose digest is not sha256: cloister refuses them by its own rule. */
const READ_BY_DOCKER_ALONE = [
  [`ghcr.io/acme/db@${SHA384}`, "sha384"],
  [`ghcr.io/acme/db:1@${SHA512}`, "sha512"],
];

/** Each reference Docker refuses, with cloister's reason, as it ends. */
const GRAMMAR = "is not written as Docker's grammar writes a reference: [registry[:port]/]name[:tag][@digest], " +
  "the name lowercase letters and digits in components joined by \"/\", each joined within by \".\", \"_\", " +
  "\"__\" or dashes, the tag up to 128 letters, digits, \"_\", \".\" and \"-\", the first neither of the last two, " +
  "and the digest an algorithm, \":\" and at least 32 hexadecimal characters";
const uppercase = (remote) => `names repository ${JSON.stringify(remote)}, and Docker reads a repository name in lowercase alone`;
const tooLong = (length) => `names a repository path of ${length} characters, and Docker reads one of at most 255`;
const notHex = (algorithm, length) => `writes a ${algorithm} digest that is not ${length} lowercase hexadecimal characters`;
const unverified = (algorithm) => `writes its digest by ${JSON.stringify(algorithm)}, an algorithm Docker does not verify`;

const REFUSED = [
  // A path that steps out of its repository, or names none.
  ["ghcr.io/acme/db:1.0/../../other", GRAMMAR],
  ["ghcr.io/acme/../other:1", GRAMMAR],
  ["ghcr.io/acme//db", GRAMMAR],
  // A registry the grammar does not read as a host and port.
  ["ghcr.io:/acme/db", GRAMMAR],
  ["a:b/c", GRAMMAR],
  ["[::1/acme/db", GRAMMAR],
  ["[]/db", GRAMMAR],
  ["[g::1]/db", GRAMMAR],
  ["[::ffff:1.2.3.4]/db", GRAMMAR],
  ["host-.io/db", GRAMMAR],
  ["-host.io/db", GRAMMAR],
  ["_/db", GRAMMAR],
  ["ghcr.io./db", GRAMMAR],
  [".ghcr.io/db", GRAMMAR],
  // Separators the grammar does not join a component by.
  ["a..b/c", GRAMMAR],
  ["ghcr.io/a..b/c", GRAMMAR],
  ["ghcr.io/acme/db_", GRAMMAR],
  ["ac___me", GRAMMAR],
  ["ghcr.io/.a/c", GRAMMAR],
  ["ghcr.io/a./c", GRAMMAR],
  ["ghcr.io/a_.b/c", GRAMMAR],
  ["ghcr.io/a-_b/c", GRAMMAR],
  ["ghcr.io/a.-b/c", GRAMMAR],
  ["ghcr.io/a-.b/c", GRAMMAR],
  // Tags.
  [`ghcr.io/acme/db:${"v".repeat(129)}`, GRAMMAR],
  ["ghcr.io/acme/db:.x", GRAMMAR],
  ["ghcr.io/acme/db:-x", GRAMMAR],
  ["ghcr.io/acme/db:", GRAMMAR],
  ["ghcr.io/acme/db:1.0#x", GRAMMAR],
  ["db?x", GRAMMAR],
  ["db:1:2", GRAMMAR],
  // Space around a reference is part of it.
  [" ghcr.io/acme/db", GRAMMAR],
  ["ghcr.io/acme/db ", GRAMMAR],
  ["ghcr.io/acme/db\t", GRAMMAR],
  // Digests the grammar does not read.
  ["ghcr.io/acme/db@", GRAMMAR],
  ["ghcr.io/acme/db@sha256:abc", GRAMMAR],
  [`ghcr.io/acme/db@${SHA256}:x`, GRAMMAR],
  [`ghcr.io/acme/db@${SHA256}@${SHA256}`, GRAMMAR],
  [`ghcr.io/acme/db:@${SHA256}`, GRAMMAR],
  // A repository name with an uppercase letter, as Docker cuts it: to its first ":".
  ["foo/Bar", uppercase("foo/Bar")],
  ["Foo", uppercase("library/Foo")],
  ["foo/bar/Baz", uppercase("foo/bar/Baz")],
  ["ghcr.io/ACME/db", uppercase("ACME/db")],
  ["ghcr.io/acme/DB:1", uppercase("acme/DB")],
  ["docker.io/Redis", uppercase("library/Redis")],
  ["localhost/Db", uppercase("Db")],
  [`ghcr.io/acme/db@SHA256:${HEX64}`, uppercase("acme/db@SHA256")],
  // An image ID.
  [HEX64, "is 64 hexadecimal characters, which Docker reads as an image ID and refuses as a name"],
  // Too long a path.
  [`x.io/${"a".repeat(256)}`, tooLong(256)],
  ["a".repeat(248), tooLong(256)],
  [`library/${"a".repeat(248)}`, tooLong(256)],
  [`x.io/${"a/".repeat(199)}a`, tooLong(399)],
  // A digest go-digest refuses.
  [`ghcr.io/acme/db@sha256:${"A".repeat(64)}`, notHex("sha256", 64)],
  [`ghcr.io/acme/db@sha256:${"a".repeat(63)}`, notHex("sha256", 64)],
  [`ghcr.io/acme/db@sha256:${"a".repeat(65)}`, notHex("sha256", 64)],
  [`ghcr.io/acme/db@md5:${"a".repeat(32)}`, unverified("md5")],
  [`ghcr.io/acme/db@blake3:${HEX64}`, unverified("blake3")],
  [`ghcr.io/acme/db@sha256+b64:${HEX64}`, unverified("sha256+b64")],
  // What is not a reference at all.
  ["", "is empty"],
];

test("a reference Docker reads is read as Docker reads it", () => {
  for (const [ref, want] of READ) {
    assert.equal(imageRefProblem(ref), null, ref);
    assert.deepEqual(parseImageRef(ref), want, ref);
  }
  // The name is the reference less its tag and its digest, as written.
  assert.equal(imageName(`index.docker.io/redis:7@${SHA256}`), "index.docker.io/redis");
  assert.equal(imageName("GHCR.IO:5000/x:1"), "GHCR.IO:5000/x");
  // A name that names no registry and writes no digest is a local build,
  // which no registry is asked for (ADR-0083 §4): one Docker could not ask a
  // registry for either.
  for (const ref of ["cloister:0.1.0", "dolt-grpc-demo/dolt", "gh_cr.io/db"]) assert.equal(isLocalBuild(ref), true, ref);
  for (const ref of ["ghcr.io/acme/db", "localhost/db", `cloister@${SHA256}`]) assert.equal(isLocalBuild(ref), false, ref);
});

test("a reference Docker refuses is refused, and says why", () => {
  for (const [ref, problem] of REFUSED) {
    assert.equal(imageRefProblem(ref), problem, ref);
    assert.throws(() => parseImageRef(ref), (err) => {
      assert.ok(err instanceof ImageReferenceError, ref);
      assert.equal(err.message, `image reference ${JSON.stringify(ref)} ${problem}`);
      return true;
    }, ref);
  }
  assert.equal(imageRefProblem(undefined), "is not text");
  assert.throws(() => isLocalBuild("ghcr.io/acme/../other:1"), ImageReferenceError);
  assert.throws(() => imageName("ghcr.io/ACME/db"), ImageReferenceError);
});

test("a digest Docker reads by another algorithm is refused: cloister names an image by its sha256 digest", () => {
  for (const [ref, algorithm] of READ_BY_DOCKER_ALONE) {
    assert.equal(imageRefProblem(ref),
      `writes its digest by ${algorithm}: cloister names an image by its sha256 digest, the one its lock records ` +
        "and LLO's importer verifies", ref);
  }
});

test("a reference is read in time that grows with its length alone", { timeout: 60_000 }, () => {
  const n = 1_000_000;
  const shapes = [
    "a".repeat(n), `${"a-".repeat(n / 2)}!`, `${"a.".repeat(n / 2)}!`, `${"a/".repeat(n / 2)}!`,
    `a${"-".repeat(n)}!`, `${"A".repeat(n)}/a!`, `a:${"1".repeat(n)}/`, `a@${"a".repeat(n)}!`,
    `a@sha256:${"a".repeat(n)}!`, `[${":".repeat(n)}!`, `a${"__a".repeat(n / 4)}!`, `${"a-b.".repeat(n / 4)}!`,
    `x.io/${"a-b.c_d__e/".repeat(n / 11)}!`, `a@${"a-".repeat(n / 2)}!`, `a@a${"+a".repeat(n / 2)}:${"0".repeat(31)}!`,
  ];
  const started = performance.now();
  for (const ref of shapes) assert.notEqual(imageRefProblem(ref), null);
  const elapsed = performance.now() - started;
  // Each takes milliseconds; a pattern that backtracked would take hours.
  assert.ok(elapsed < 10_000, `${shapes.length} references of a million characters took ${Math.round(elapsed)} ms`);
});

/** Docker's CLI on PATH, or null. Another CLI that answers to `docker` talks to no engine Docker's address names. */
function dockerCli() {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const file = join(dir, "docker");
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // Not in this directory.
    }
  }
  return null;
}

const DOCKER = dockerCli();

test("Docker reads each reference as the vectors say, where its CLI is installed", {
  skip: DOCKER === null ? "Docker's CLI is not on PATH" : false,
  timeout: 300_000,
}, async () => {
  const run = promisify(execFile);
  // Under /tmp: the engine's address is a unix socket, whose path must fit
  // sun_path. Nothing listens there, and the CLI writes nothing beneath it.
  const dir = makeChannelDir();
  try {
    const socket = join(dir, "engine.sock");
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      DOCKER_CONFIG: join(dir, "config"),
      DOCKER_HOST: `unix://${socket}`,
      DOCKER_CLI_HINTS: "false",
    };
    const ask = async (args) => {
      try {
        const { stdout, stderr } = await run(/** @type {string} */ (DOCKER), args, { env, timeout: 30_000 });
        return { code: 0, output: `${stdout}${stderr}` };
      } catch (error) {
        if (typeof error?.code !== "number") throw error;
        return { code: error.code, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
      }
    };
    // A CLI that answers to `docker` but is another's (podman, nerdctl)
    // reads no DOCKER_HOST, and would ask a registry for each reference.
    const version = await ask(["--version"]);
    if (version.code !== 0 || !version.output.startsWith("Docker version ")) {
      assert.fail(`${DOCKER} is not Docker's CLI: --version said ${JSON.stringify(version.output.slice(0, 80))}`);
    }
    // Docker read a reference when it went on to the engine's address.
    const reads = async (ref) => {
      const { code, output } = await ask(["pull", "--quiet", "--", ref]);
      assert.notEqual(code, 0, `docker pull ${JSON.stringify(ref)} found an engine at ${socket}`);
      return output.includes(socket);
    };
    assert.equal(await reads("ghcr.io/acme/db:1"), true, "Docker went on to the engine for a reference it reads");
    assert.equal(await reads("ghcr.io/acme/DB:1"), false, "Docker refused a reference it does not read");
    const vectors = [
      ...READ.map(([ref]) => [ref, true]),
      ...READ_BY_DOCKER_ALONE.map(([ref]) => [ref, true]),
      ...REFUSED.filter(([ref]) => ref !== "").map(([ref]) => [ref, false]),
    ];
    const verdicts = new Array(vectors.length);
    let next = 0;
    const worker = async () => {
      while (next < vectors.length) {
        const index = next++;
        verdicts[index] = await reads(vectors[index][0]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, availableParallelism()) }, worker));
    const disagree = vectors.filter(([, docker], index) => verdicts[index] !== docker).map(([ref]) => ref);
    assert.deepEqual(disagree, [], "Docker reads these as the vectors do not say");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
