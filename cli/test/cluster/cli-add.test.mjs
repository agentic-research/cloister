// cli/test/cluster/cli-add.test.mjs
//
// Contract tests for cli/commands/add.mjs (cloister-66b6a6 / ADR-0026
// Phase 2 subpiece 2).
//
// Run with:
//   pnpm exec tsx --test cli/test/cluster/cli-add.test.mjs
//
// Tests three surfaces:
//   - parseArgs(): flag handling, name auto-derivation, error shapes
//   - addInputToClusterToml(): mutation of TOML body, duplicate detection
//   - main(): integration through cluster.toml + cluster.lock.toml
//     mutation, using a tmpdir + CLOISTER_CLUSTER_TOML override.
//
// No regex assertions per operator request — substring checks +
// structural deep-equals only.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { parse as parseToml } from "smol-toml";

import { parseArgs, deriveName, addInputToClusterToml, main } from "../../commands/add.mjs";

// ── parseArgs: well-formed ──────────────────────────────────────────────

test("parseArgs: positional ref + auto-name from github://owner/repo@ref", () => {
  const out = parseArgs(["github://anthropic/skills@main"]);
  assert.equal(out.ref, "github://anthropic/skills@main");
  assert.equal(out.name, "skills");
  assert.equal(out.version, "");
  assert.deepEqual(out.provides, []);
  assert.deepEqual(out.requires, []);
});

test("parseArgs: explicit --name overrides derivation", () => {
  const out = parseArgs(["github://anthropic/skills@main", "--name", "my-skills"]);
  assert.equal(out.name, "my-skills");
});

test("parseArgs: --provides and --requires are repeatable", () => {
  const out = parseArgs([
    "github://x/y@main",
    "--provides", "cloister/a/v1",
    "--provides", "cloister/b/v1",
    "--requires", "cloister/c/v1",
  ]);
  assert.deepEqual(out.provides, ["cloister/a/v1", "cloister/b/v1"]);
  assert.deepEqual(out.requires, ["cloister/c/v1"]);
});

test("parseArgs: --version sets version field", () => {
  const out = parseArgs(["github://x/y@main", "--version", "^1.0.0"]);
  assert.equal(out.version, "^1.0.0");
});

// ── parseArgs: errors ───────────────────────────────────────────────────

test("parseArgs: missing ref throws UsageError", () => {
  assert.throws(
    () => parseArgs([]),
    (err) => err.message.includes("<ref> is required"),
  );
});

test("parseArgs: unknown flag throws UsageError", () => {
  assert.throws(
    () => parseArgs(["github://x/y@main", "--bogus", "z"]),
    (err) => err.message.includes('unknown option "--bogus" for `cloister add`'),
  );
});

test("parseArgs: --name without value throws UsageError", () => {
  assert.throws(
    () => parseArgs(["github://x/y@main", "--name"]),
    (err) => err.message.includes("--name requires a value"),
  );
});

test("parseArgs: two positional refs throws UsageError", () => {
  assert.throws(
    () => parseArgs(["github://x/y@main", "github://a/b@main"]),
    (err) => err.message.includes('unexpected argument "github://a/b@main" for `cloister add`'),
  );
});

test("--help is answered from the declaration, before any argument is parsed", async () => {
  const out = [];
  assert.equal(await main(["--help"], { log: (line) => out.push(line), errLog: () => assert.fail("no error") }), 0);
  assert.match(out.join("\n"), /^Usage: cloister add <ref>/);
  assert.match(out.join("\n"), /--provides <cap> +a capability this input provides/);
  // parseArgs is not where help is answered, so to it --help is unknown.
  assert.throws(() => parseArgs(["--help"]), (err) => err.message.includes('unknown option "--help"'));
});

test("a usage error prints the declared help, and exits 2", async () => {
  const errors = [];
  assert.equal(await main(["--bogus"], { log: () => {}, errLog: (line) => errors.push(line) }), 2);
  assert.match(errors.join("\n"), /error: unknown option "--bogus" for `cloister add`[\s\S]*Usage: cloister add <ref>/);
});

// ── deriveName: schemes + edge cases ────────────────────────────────────

test("deriveName: github whole-repo → repo name", () => {
  assert.equal(deriveName("github://anthropic/skills@main"), "skills");
});

test("deriveName: github single-file path → basename without extension", () => {
  assert.equal(deriveName("github://anthropic/skills/python-bridge.md@v1"), "python-bridge");
});

test("deriveName: github multi-segment path → final segment basename", () => {
  assert.equal(deriveName("github://anthropic/skills/dir/sub/file.json@main"), "file");
});

test("deriveName: file:// path → basename without extension", () => {
  assert.equal(deriveName("file:///abs/path/to/skill.md"), "skill");
});

test("deriveName: file:// tar.gz → strips both extensions", () => {
  assert.equal(deriveName("file:///abs/path/release.tar.gz"), "release");
});

test("deriveName: https URL with file extension → basename", () => {
  assert.equal(deriveName("https://example.com/foo/bar.tar.gz"), "bar");
});

test("deriveName: hidden-file basename keeps the dot", () => {
  assert.equal(deriveName("file:///abs/.gitignore"), ".gitignore");
});

test("deriveName: unknown scheme → empty (forces explicit --name)", () => {
  assert.equal(deriveName("unknown://foo/bar"), "");
});

test("deriveName: empty string → empty", () => {
  assert.equal(deriveName(""), "");
});

test("deriveName: non-string → empty", () => {
  assert.equal(deriveName(null), "");
});

// ── addInputToClusterToml: mutation ─────────────────────────────────────

const MINIMAL_CLUSTER_TOML = `[metadata]
name = "test"
version = "0.0.1"

`;

test("addInputToClusterToml: adds [inputs.<name>] block to empty cluster", () => {
  const out = addInputToClusterToml(MINIMAL_CLUSTER_TOML, "foo", {
    ref: "github://x/y@main",
    version: "0.1.0",
    provides: ["cloister/a/v1"],
    requires: [],
  });
  const parsed = parseToml(out);
  assert.ok(parsed.inputs, "inputs table must exist");
  assert.ok(parsed.inputs.foo, "named input must exist");
  assert.equal(parsed.inputs.foo.ref, "github://x/y@main");
  assert.equal(parsed.inputs.foo.version, "0.1.0");
  assert.deepEqual(parsed.inputs.foo.provides, ["cloister/a/v1"]);
  assert.deepEqual(parsed.inputs.foo.requires, []);
  assert.equal(parsed.inputs.foo.digest, "");
  assert.equal(parsed.inputs.foo.from, "");
});

test("addInputToClusterToml: preserves existing [inputs.*] entries", () => {
  const existing = MINIMAL_CLUSTER_TOML + `
[inputs.alpha]
ref = "file:///a"
version = ""
digest = ""
from = ""
provides = [ ]
requires = [ ]
`;
  const out = addInputToClusterToml(existing, "beta", {
    ref: "file:///b", version: "", provides: [], requires: [],
  });
  const parsed = parseToml(out);
  assert.ok(parsed.inputs.alpha, "alpha must survive");
  assert.ok(parsed.inputs.beta, "beta must be added");
  assert.equal(parsed.inputs.alpha.ref, "file:///a");
  assert.equal(parsed.inputs.beta.ref, "file:///b");
});

test("addInputToClusterToml: duplicate name → AddError with helpful message", () => {
  const existing = MINIMAL_CLUSTER_TOML + `
[inputs.dup]
ref = "file:///a"
version = ""
digest = ""
from = ""
provides = [ ]
requires = [ ]
`;
  assert.throws(
    () => addInputToClusterToml(existing, "dup", { ref: "file:///b", version: "", provides: [], requires: [] }),
    (err) => err.message.includes("dup")
      && err.message.includes("already exists")
      && err.message.includes("--name"),
  );
});

test("addInputToClusterToml: malformed cluster.toml → AddError with parse failure", () => {
  assert.throws(
    () => addInputToClusterToml("not [ valid toml [", "x", { ref: "file:///a", version: "", provides: [], requires: [] }),
    (err) => err.message.includes("failed to parse"),
  );
});

// ── main: integration via CLOISTER_CLUSTER_TOML override ────────────────

async function withClusterTomlFixture(initialBody, fn) {
  const dir = mkdtempSync(resolve(tmpdir(), "cli-add-"));
  const clusterPath = resolve(dir, "cluster.toml");
  const lockPath = resolve(dir, "cluster.lock.toml");
  writeFileSync(clusterPath, initialBody);
  const savedCluster = process.env.CLOISTER_CLUSTER_TOML;
  const savedLock = process.env.CLOISTER_LOCKFILE;
  process.env.CLOISTER_CLUSTER_TOML = clusterPath;
  process.env.CLOISTER_LOCKFILE = lockPath;
  try {
    return await fn({ dir, clusterPath, lockPath });
  } finally {
    if (savedCluster !== undefined) process.env.CLOISTER_CLUSTER_TOML = savedCluster;
    else delete process.env.CLOISTER_CLUSTER_TOML;
    if (savedLock !== undefined) process.env.CLOISTER_LOCKFILE = savedLock;
    else delete process.env.CLOISTER_LOCKFILE;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("main: happy path with file:// — mutates cluster.toml + writes lockfile", async () => {
  // Use a real file:// resolve so we don't need to mock fetch.
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async ({ dir, clusterPath, lockPath }) => {
    const payloadPath = resolve(dir, "skill.md");
    writeFileSync(payloadPath, "skill content");

    const code = await main([`file://${payloadPath}`, "--name", "test-skill"]);
    assert.equal(code, 0);

    const mutated = parseToml(readFileSync(clusterPath, "utf8"));
    assert.ok(mutated.inputs["test-skill"], "input was added");
    assert.equal(mutated.inputs["test-skill"].ref, `file://${payloadPath}`);

    const lockfile = parseToml(readFileSync(lockPath, "utf8"));
    assert.ok(lockfile.inputs["test-skill"], "lockfile row added");
    assert.ok(lockfile.inputs["test-skill"].sha256.startsWith("sha256:"));
    assert.equal(lockfile.inputs["test-skill"].bytes, Buffer.from("skill content").length);
  });
});

test("main: duplicate input name → exit 1, cluster.toml unchanged", async () => {
  const initial = MINIMAL_CLUSTER_TOML + `
[inputs.exists]
ref = "file:///a"
version = ""
digest = ""
from = ""
provides = [ ]
requires = [ ]
`;
  await withClusterTomlFixture(initial, async ({ clusterPath }) => {
    const before = readFileSync(clusterPath, "utf8");
    const code = await main(["file:///b", "--name", "exists"]);
    assert.equal(code, 1, "duplicate must exit 1");
    const after = readFileSync(clusterPath, "utf8");
    assert.equal(before, after, "cluster.toml must NOT be mutated on failure");
  });
});

test("main: missing ref → exit 2 with usage error", async () => {
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async () => {
    const code = await main([]);
    assert.equal(code, 2);
  });
});

test("main: missing cluster.toml → exit 2", async () => {
  const savedCluster = process.env.CLOISTER_CLUSTER_TOML;
  process.env.CLOISTER_CLUSTER_TOML = "/does/not/exist/cluster.toml";
  try {
    const code = await main(["file:///a"]);
    assert.equal(code, 2);
  } finally {
    if (savedCluster !== undefined) process.env.CLOISTER_CLUSTER_TOML = savedCluster;
    else delete process.env.CLOISTER_CLUSTER_TOML;
  }
});

test("main: --help → exit 0", async () => {
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async () => {
    const code = await main(["--help"]);
    assert.equal(code, 0);
  });
});

test("main: resolve failure leaves cluster.toml mutated + exits 1", async () => {
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async ({ clusterPath }) => {
    const code = await main(["file:///does/not/exist/skill.md", "--name", "ghost"]);
    assert.equal(code, 1, "resolve failure must exit 1");
    // Mutation was performed before resolve — operator can git-checkout to roll back.
    const mutated = parseToml(readFileSync(clusterPath, "utf8"));
    assert.ok(mutated.inputs.ghost, "cluster.toml mutation persists per documented behavior");
  });
});

// cloister-991e65 review, fix 6: `add` rebuilds cluster.lock.toml from scratch.
// It used to do so WITHOUT the rootfs carry-forward, erasing a rootfs that
// `runtime import --bundle` had recorded. It now writes through the one lock
// writer (cli/lib/cluster/lockfile.mjs), which carries every platform's row
// while the image pin is unchanged (cloister-1c4ef5).
test("main: adding an input keeps every recorded rootfs row for an unchanged image", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const rootfs = `blake3-256:${"b".repeat(64)}`;
  const amd = `blake3-256:${"c".repeat(64)}`;
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async ({ dir, clusterPath, lockPath }) => {
    const serverJson = resolve(dir, "server.json");
    writeFileSync(serverJson, JSON.stringify({
      name: "io.example/dolt",
      packages: [{ registryType: "oci", identifier: "example/dolt", version: "1.86.1", digest, transport: { type: "stdio" } }],
    }));
    writeFileSync(clusterPath, readFileSync(clusterPath, "utf8") + `
[inputs.dolt]
ref = "file://${serverJson}"
`);
    writeFileSync(lockPath, `schema = "cloister/lockfile/v1"

[inputs.dolt.oci]
identifier = "example/dolt"
version = "1.86.1"
digest = "${digest}"

[[inputs.dolt.oci.rootfs]]
platform = "linux/amd64"
digest = "${amd}"
image = "${digest}"

[[inputs.dolt.oci.rootfs]]
platform = "linux/arm64"
digest = "${rootfs}"
image = "${digest}"
`);
    const payloadPath = resolve(dir, "skill.md");
    writeFileSync(payloadPath, "skill content");
    const code = await main([`file://${payloadPath}`, "--name", "test-skill"]);
    assert.equal(code, 0);
    const lock = parseToml(readFileSync(lockPath, "utf8"));
    assert.ok(lock.inputs["test-skill"], "the new input is locked");
    assert.equal(lock.inputs.dolt.oci.digest, digest);
    assert.deepEqual(JSON.parse(JSON.stringify(lock.inputs.dolt.oci.rootfs)), [
      { platform: "linux/amd64", digest: amd, image: digest },
      { platform: "linux/arm64", digest: rootfs, image: digest },
    ], "add must not erase any platform's recorded rootfs");
  });
});

test("main: adding an input keeps the row of each image cluster.toml declares, and drops one it does not", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const rootfs = (hex) => ({ platform: "linux/arm64", digest: `blake3-256:${hex.repeat(64)}`, image: digest });
  const bundle = (name, image) => `[[bundles]]\nname = "${name}"\nkind = "external"\n\n[bundles.external]\nimage = "${image}"\n\n`;
  const declared = MINIMAL_CLUSTER_TOML + bundle("api", "ghcr.io/example/api:1") + bundle("app", "example-local/app");
  await withClusterTomlFixture(declared, async ({ dir, lockPath }) => {
    writeFileSync(lockPath, `schema = "cloister/lockfile/v1"

[[images]]
ref = "ghcr.io/example/api:1"
digest = "${digest}"

[[images.rootfs]]
platform = "linux/arm64"
digest = "blake3-256:${"b".repeat(64)}"
image = "${digest}"

[[images]]
ref = "ghcr.io/example/gone:1"
digest = "${digest}"

[[localBuilds]]
ref = "example-local/app"
digest = "${digest}"

[[localBuilds.rootfs]]
platform = "linux/arm64"
digest = "blake3-256:${"c".repeat(64)}"
image = "${digest}"
`);
    const payloadPath = resolve(dir, "skill.md");
    writeFileSync(payloadPath, "skill content");
    assert.equal(await main([`file://${payloadPath}`, "--name", "test-skill"]), 0);
    const lock = JSON.parse(JSON.stringify(parseToml(readFileSync(lockPath, "utf8"))));
    assert.ok(lock.inputs["test-skill"], "the new input is locked");
    // `add` resolves inputs only and re-derives no image, so each declared
    // image keeps its row as it was (ADR-0083, amended 2026-12-09). It used
    // to rewrite the lock without [[images]].
    assert.deepEqual(lock.images, [{ ref: "ghcr.io/example/api:1", digest, rootfs: [rootfs("b")] }],
      "a declared image keeps its pin and rootfs; one no bundle declares is dropped");
    assert.deepEqual(lock.localBuilds, [{ ref: "example-local/app", digest, rootfs: [rootfs("c")] }]);
  });
});
