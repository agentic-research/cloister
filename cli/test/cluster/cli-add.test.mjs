// cli/test/cluster/cli-add.test.mjs
//
// Contract tests for cli/commands/add.mjs (cloister-66b6a6 / ADR-0026
// Phase 2 subpiece 2).
//
// Run with:
//   node --test cli/test/cluster/cli-add.test.mjs
//
// Tests three surfaces:
//   - parseArgs(): flag handling, name auto-derivation, error shapes
//   - addInputToClusterToml(): mutation of TOML body, duplicate detection
//   - main(): the cluster.toml and cluster.lock.toml of a cluster
//     directory of its own, changed by `cloister add --dir`.
//
// No regex assertions per operator request — substring checks +
// structural deep-equals only.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { parse as parseToml } from "smol-toml";

import { LOCK_SCHEMA, lockText, readLock, readLockText } from "../../lib/cluster/lockfile.mjs";

import { parseArgs, deriveName, addInputToClusterToml, main } from "../../commands/add.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { readRef, resolveClusterInputs } from "../../lib/cluster/resolve-inputs.mjs";

/** The message `fn` throws. */
function messageOf(fn) {
  try {
    fn();
  } catch (error) {
    return error.message;
  }
  return assert.fail("expected a throw");
}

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
  const out = parseArgs(["github://x/y@main", "--version", "1.0.0"]);
  assert.equal(out.version, "1.0.0");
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

test("parseArgs: a ref the resolver's reader refuses is a usage error, in the reader's words", () => {
  for (const ref of ["http://example.com/server.json", "io.github.org/o/r@main", "file:///a/../server.json"]) {
    assert.equal(messageOf(() => parseArgs([ref, "--name", "x"])), `<ref> is refused: ${messageOf(() => readRef(ref))}`, ref);
  }
});

test("parseArgs: a ref that names no input needs --name, and an empty one is refused", () => {
  const required = "--name is required: a ref names an input only when it is a github ref to a repository's root server.json, " +
    "which takes the repository's name";
  assert.equal(messageOf(() => parseArgs(["file:///abs/path/to/server.json"])), required);
  assert.equal(messageOf(() => parseArgs(["github://o/r/tools/server.json@main"])), required);
  assert.equal(messageOf(() => parseArgs(["github://o/r@main", "--name", ""])), "--name is empty");
  assert.equal(parseArgs(["file:///abs/path/to/server.json", "--name", "local"]).name, "local");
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

// ── deriveName: what a ref names ───────────────────────────────────────

// A ref names an input only when it names a repository's root server.json
// (ADR-0026, amended 2026-12-23), and the input takes the repository's name.
// The name used to be guessed from a file's name, cutting off what looked
// like extensions, though every server.json is named server.json.
test("deriveName: a github ref to a repository's root server.json names the repository", () => {
  assert.equal(deriveName(readRef("github://anthropic/skills@main")), "skills");
  assert.equal(deriveName(readRef("github://anthropic/skills/server.json@v1")), "skills");
});

test("deriveName: any other ref names no input", () => {
  for (const ref of [
    "github://anthropic/skills/tools/bridge/server.json@main",
    "github://anthropic/skills/python-bridge.md@v1",
    "file:///abs/path/to/server.json",
    "https://example.com/foo/server.json",
  ]) {
    assert.equal(deriveName(readRef(ref)), "", ref);
  }
});

// ── addInputToClusterToml: mutation ─────────────────────────────────────

const MINIMAL_CLUSTER_TOML = `[metadata]
name = "test"
version = "0.0.1"

`;

/** The bytes of a server.json, which an input's ref names (ADR-0026, amended 2026-12-23). */
const SERVER_JSON = JSON.stringify({ name: "io.example/test-tool", version: "0.1.0", remotes: [{ type: "streamable-http" }] });

/** The input named `name`, as the parser reads the file. */
async function inputIn(toml, name) {
  return (await parseTomlToCluster(toml)).inputs.find((input) => input.name === name);
}

test("addInputToClusterToml: adds [inputs.<name>] block to empty cluster", async () => {
  const out = await addInputToClusterToml(MINIMAL_CLUSTER_TOML, "foo", {
    ref: "github://x/y@main",
    version: "0.1.0",
    provides: ["cloister/a/v1"],
    requires: [],
  });
  const foo = await inputIn(out, "foo");
  assert.ok(foo, "named input must exist");
  assert.equal(foo.ref, "github://x/y@main");
  assert.equal(foo.version, "0.1.0");
  assert.deepEqual(foo.provides, ["cloister/a/v1"]);
  assert.deepEqual(foo.requires, []);
  assert.equal(foo.digest, "");
  assert.equal(foo.from, "");
  // Written as `cloister cluster generate` writes the file.
  assert.equal(out, clusterToToml(await parseTomlToCluster(out)));
});

test("addInputToClusterToml: preserves existing [inputs.*] entries", async () => {
  const existing = MINIMAL_CLUSTER_TOML + `
[inputs.alpha]
ref = "file:///a"
version = ""
digest = ""
from = ""
provides = [ ]
requires = [ ]
`;
  const out = await addInputToClusterToml(existing, "beta", {
    ref: "file:///b", version: "", provides: [], requires: [],
  });
  assert.equal((await inputIn(out, "alpha"))?.ref, "file:///a", "alpha must survive");
  assert.equal((await inputIn(out, "beta"))?.ref, "file:///b", "beta must be added");
});

test("addInputToClusterToml: duplicate name → AddError with helpful message", async () => {
  const existing = MINIMAL_CLUSTER_TOML + `
[inputs.dup]
ref = "file:///a"
version = ""
digest = ""
from = ""
provides = [ ]
requires = [ ]
`;
  await assert.rejects(
    addInputToClusterToml(existing, "dup", { ref: "file:///b", version: "", provides: [], requires: [] }),
    (err) => err.message.includes("dup")
      && err.message.includes("already exists")
      && err.message.includes("--name"),
  );
});

test("addInputToClusterToml: malformed cluster.toml → AddError with parse failure, by the file's path", async () => {
  const spec = { ref: "file:///a", version: "", provides: [], requires: [] };
  await assert.rejects(addInputToClusterToml("not [ valid toml [", "x", spec), (err) => err.message.startsWith("cluster.toml: TOML parse error: "));
  await assert.rejects(addInputToClusterToml("not [ valid toml [", "x", spec, "/shop/cluster.toml"), (err) => err.message.startsWith("/shop/cluster.toml: TOML parse error: "));
});

// add reads cluster.toml as every other command does: through the parser.
test("addInputToClusterToml: a file the parser refuses is refused before an input is added", async () => {
  await assert.rejects(
    addInputToClusterToml(`${MINIMAL_CLUSTER_TOML}[inputs.old]\nref = "file:///a"\ntypo = 1\n`, "x", {
      ref: "file:///b", version: "", provides: [], requires: [],
    }),
    (err) => /^cluster\.toml: cluster\.toml declares "inputs\.old\.typo"/.test(err.message),
  );
});

test("addInputToClusterToml: an input the parser would refuse is not added", async () => {
  // Nothing provides the capability it requires, and the matchmaker refuses
  // an unsatisfied requirement (ADR-0027).
  await assert.rejects(
    addInputToClusterToml(MINIMAL_CLUSTER_TOML, "needy", {
      ref: "file:///b", version: "", provides: [], requires: ["cloister/absent/v1"],
    }),
    (err) => err.message.startsWith('input "needy" cannot be added: ') && err.message.includes("cloister/absent/v1"),
  );
});

// ── main: a cluster directory of its own ────────────────────────────────

/**
 * A cluster directory of its own, whose cluster.toml is `initialBody`, and
 * `add`, which asks `cloister add` of it. Each call names the directory: one
 * that named none would write to the directory the tests run in, the
 * checkout's.
 */
async function withClusterTomlFixture(initialBody, fn) {
  const dir = mkdtempSync(resolve(tmpdir(), "cli-add-"));
  const clusterPath = resolve(dir, "cluster.toml");
  const lockPath = resolve(dir, "cluster.lock.toml");
  writeFileSync(clusterPath, initialBody);
  const add = (args, deps) => main([...args, "--dir", dir], deps);
  try {
    return await fn({ dir, clusterPath, lockPath, add });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("main: happy path with file:// — mutates cluster.toml + writes lockfile", async () => {
  // Use a real file:// resolve so we don't need to mock fetch.
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async ({ dir, clusterPath, lockPath, add }) => {
    const payloadPath = resolve(dir, "test-tool.server.json");
    writeFileSync(payloadPath, SERVER_JSON);

    const code = await add([`file://${payloadPath}`, "--name", "test-tool"]);
    assert.equal(code, 0);

    const mutated = parseToml(readFileSync(clusterPath, "utf8"));
    assert.ok(mutated.inputs["test-tool"], "input was added");
    assert.equal(mutated.inputs["test-tool"].ref, `file://${payloadPath}`);

    const lockfile = readLock(lockPath);
    assert.ok(lockfile.inputs["test-tool"], "lockfile row added");
    assert.ok(lockfile.inputs["test-tool"].sha256.startsWith("sha256:"));
    assert.equal(lockfile.inputs["test-tool"].bytes, Buffer.from(SERVER_JSON).length);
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
  await withClusterTomlFixture(initial, async ({ clusterPath, add }) => {
    const before = readFileSync(clusterPath, "utf8");
    const code = await add(["file:///b", "--name", "exists"]);
    assert.equal(code, 1, "duplicate must exit 1");
    const after = readFileSync(clusterPath, "utf8");
    assert.equal(before, after, "cluster.toml must NOT be mutated on failure");
  });
});

test("main: an input the parser would refuse → exit 1, cluster.toml unchanged", async () => {
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async ({ clusterPath, lockPath, add }) => {
    const errors = [];
    const code = await add(["file:///b", "--name", "needy", "--requires", "cloister/absent/v1"], {
      log: () => {},
      errLog: (line) => errors.push(line),
    });
    assert.equal(code, 1, errors.join("\n"));
    assert.match(errors.join("\n"), /input "needy" cannot be added: /);
    assert.equal(readFileSync(clusterPath, "utf8"), MINIMAL_CLUSTER_TOML, "cluster.toml must NOT be mutated");
    assert.throws(() => readFileSync(lockPath), /ENOENT/, "no lock is written");
  });
});

// add resolved inputs by a list of its own, which left out `connection`: a uds
// input's backend was derived as another transport's.
test("main: add writes each input's rows as cluster resolve does: with no operator image to pin, the same lock", async () => {
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async ({ dir, clusterPath, lockPath, add }) => {
    const serverJson = resolve(dir, "server.json");
    writeFileSync(serverJson, JSON.stringify({ name: "io.example/local", remotes: [{ type: "streamable-http" }] }));
    writeFileSync(clusterPath, `${MINIMAL_CLUSTER_TOML}[inputs.local]
ref = "file://${serverJson}"

[inputs.local.connection]
transport = "uds"
socketPath = "/run/local/mcp.sock"
`);
    const payloadPath = resolve(dir, "test-tool.server.json");
    writeFileSync(payloadPath, SERVER_JSON);
    const quiet = { log: () => {}, errLog: () => {} };
    assert.equal(await add([`file://${payloadPath}`, "--name", "test-tool"], quiet), 0);

    const added = readLock(lockPath);
    assert.deepEqual(
      added.generatedBackends.filter((row) => row.input === "local").map((row) => ({ kind: row.kind, socketPath: row.socketPath })),
      [{ kind: "udsForward", socketPath: "/run/local/mcp.sock" }],
    );
    const byAdd = readFileSync(lockPath, "utf8");
    rmSync(lockPath);
    await resolveClusterInputs({ root: dir, ...quiet });
    assert.equal(byAdd, readFileSync(lockPath, "utf8"));
  });
});

test("main: missing ref → exit 2 with usage error", async () => {
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async ({ add }) => {
    const code = await add([]);
    assert.equal(code, 2);
  });
});

test("main: missing cluster.toml → exit 2, and none is made", async () => {
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async ({ dir, clusterPath, lockPath, add }) => {
    rmSync(clusterPath);
    const errors = [];
    const code = await add(["file:///a", "--name", "a"], { log: () => {}, errLog: (line) => errors.push(line) });
    assert.equal(code, 2);
    assert.deepEqual(errors, [`cloister add: there is no cluster.toml in ${dir}. --dir names the cluster's directory`]);
    assert.deepEqual([existsSync(clusterPath), existsSync(lockPath)], [false, false]);
  });
});

test("main: --help → exit 0", async () => {
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async ({ add }) => {
    const code = await add(["--help"]);
    assert.equal(code, 0);
  });
});

// add wrote cluster.toml before it resolved, so an input that did not resolve
// was left declared, and the lock did not record it.
test("main: an input that does not resolve leaves cluster.toml and the lock as they were, and exits 1", async () => {
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async ({ clusterPath, lockPath, add }) => {
    const lock = `schema = "${LOCK_SCHEMA}"\n`;
    writeFileSync(lockPath, lock);
    const errors = [];
    const code = await add(["file:///does/not/exist/server.json", "--name", "ghost"], { log: () => {}, errLog: (line) => errors.push(line) });
    assert.equal(code, 1, "resolve failure must exit 1");
    assert.deepEqual(errors, [
      "  ✗ ghost: file not found: /does/not/exist/server.json",
      `cloister add: 1 input(s) failed to resolve; ${clusterPath} and ${lockPath} are left as they were`,
    ]);
    assert.equal(readFileSync(clusterPath, "utf8"), MINIMAL_CLUSTER_TOML);
    assert.equal(readFileSync(lockPath, "utf8"), lock);
  });
});

test("main: a version the ref's server.json does not state is refused, and nothing is written (ADR-0026, amended 2026-12-27)", async () => {
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async ({ dir, clusterPath, lockPath, add }) => {
    const payloadPath = resolve(dir, "test-tool.server.json");
    writeFileSync(payloadPath, SERVER_JSON);
    const errors = [];
    const asked = (version) => add([`file://${payloadPath}`, "--name", "test-tool", "--version", version], { log: () => {}, errLog: (line) => errors.push(line) });
    assert.equal(await asked("0.2.0"), 1);
    assert.equal(errors.length, 2);
    assert.match(errors[0], /test-tool: .*declares version "0\.2\.0", and .*test-tool\.server\.json states "0\.1\.0"/);
    assert.equal(readFileSync(clusterPath, "utf8"), MINIMAL_CLUSTER_TOML);
    assert.equal(existsSync(lockPath), false);
    assert.equal(await asked("0.1.0"), 0);
    assert.equal(parseToml(readFileSync(clusterPath, "utf8")).inputs["test-tool"].version, "0.1.0");
    assert.equal(readLock(lockPath).inputs["test-tool"].resolved, "0.1.0");
  });
});

test("main: a ref its grammar refuses is refused before anything is fetched or written", async () => {
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async ({ clusterPath, lockPath, add }) => {
    const ref = "https://example.com/server.json#part";
    let fetched = 0;
    const errors = [];
    const code = await add([ref, "--name", "x"], {
      fetchImpl: () => {
        fetched += 1;
        throw new Error("nothing is fetched");
      },
      log: () => {},
      errLog: (line) => errors.push(line),
    });
    assert.equal(code, 2);
    assert.equal(errors[0], `error: <ref> is refused: ${messageOf(() => readRef(ref))}`);
    assert.equal(fetched, 0);
    assert.equal(readFileSync(clusterPath, "utf8"), MINIMAL_CLUSTER_TOML);
    assert.equal(existsSync(lockPath), false, "no lock is written");
  });
});

test("main: a lock no command could read leaves cluster.toml and the lock as they were, and exits 1", async () => {
  const declared = `${MINIMAL_CLUSTER_TOML}[[bundles]]\nname = "app"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "example-local/app"\n`;
  await withClusterTomlFixture(declared, async ({ dir, clusterPath, lockPath, add }) => {
    // add re-derives no image, so the local build's row is carried as the lock
    // records it, and its digest is no sha256 digest.
    const row = { ref: "example-local/app", digest: "sha256:aa" };
    const before = `schema = "${LOCK_SCHEMA}"\n\n[[localBuilds]]\nref = "${row.ref}"\ndigest = "${row.digest}"\n`;
    writeFileSync(lockPath, before);
    const payloadPath = resolve(dir, "test-tool.server.json");
    writeFileSync(payloadPath, SERVER_JSON);
    const errors = [];
    const code = await add([`file://${payloadPath}`, "--name", "test-tool"], { log: () => {}, errLog: (line) => errors.push(line) });
    assert.equal(code, 1);
    const refused = messageOf(() => readLockText(lockText({ schema: LOCK_SCHEMA, localBuilds: [row] }), `the lock that would replace ${lockPath}`));
    assert.deepEqual(errors, [`cloister add: ${refused}\n${lockPath} is left as it was.`, `${clusterPath} is left as it was.`]);
    assert.equal(readFileSync(clusterPath, "utf8"), declared);
    assert.equal(readFileSync(lockPath, "utf8"), before);
  });
});

test("main: a ref whose bytes are no server.json is refused, naming the input and the file", async () => {
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async ({ dir, clusterPath, lockPath, add }) => {
    const payloadPath = resolve(dir, "skill.md");
    writeFileSync(payloadPath, "# A skill\n\nbody");
    const errors = [];
    const code = await add([`file://${payloadPath}`, "--name", "skill"], { log: () => {}, errLog: (line) => errors.push(line) });
    assert.equal(code, 1);
    assert.deepEqual(errors, [
      `  ✗ skill: file://${payloadPath} is not a server.json: its text is not JSON (RFC 8259)`,
      `cloister add: 1 input(s) failed to resolve; ${clusterPath} and ${lockPath} are left as they were`,
    ]);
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
  await withClusterTomlFixture(MINIMAL_CLUSTER_TOML, async ({ dir, clusterPath, lockPath, add }) => {
    const serverJson = resolve(dir, "server.json");
    writeFileSync(serverJson, JSON.stringify({
      name: "io.example/dolt",
      packages: [{ registryType: "oci", identifier: "example/dolt", version: "1.86.1", digest, transport: { type: "stdio" } }],
    }));
    writeFileSync(clusterPath, readFileSync(clusterPath, "utf8") + `
[inputs.dolt]
ref = "file://${serverJson}"
`);
    writeFileSync(lockPath, `schema = "${LOCK_SCHEMA}"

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
    const payloadPath = resolve(dir, "test-tool.server.json");
    writeFileSync(payloadPath, SERVER_JSON);
    const code = await add([`file://${payloadPath}`, "--name", "test-tool"]);
    assert.equal(code, 0);
    const lock = readLock(lockPath);
    assert.ok(lock.inputs["test-tool"], "the new input is locked");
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
  const bundle = (name, image) => `[[bundles]]\nname = "${name}"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "${image}"\n\n`;
  const declared = MINIMAL_CLUSTER_TOML + bundle("api", "ghcr.io/example/api:1") + bundle("app", "example-local/app");
  await withClusterTomlFixture(declared, async ({ dir, lockPath, add }) => {
    writeFileSync(lockPath, `schema = "${LOCK_SCHEMA}"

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
    const payloadPath = resolve(dir, "test-tool.server.json");
    writeFileSync(payloadPath, SERVER_JSON);
    assert.equal(await add([`file://${payloadPath}`, "--name", "test-tool"]), 0);
    const lock = JSON.parse(JSON.stringify(readLock(lockPath)));
    assert.ok(lock.inputs["test-tool"], "the new input is locked");
    // `add` resolves inputs only and re-derives no image, so each declared
    // image keeps its row as it was (ADR-0083, amended 2026-12-09). It used
    // to rewrite the lock without [[images]].
    assert.deepEqual(lock.images, [{ ref: "ghcr.io/example/api:1", digest, rootfs: [rootfs("b")] }],
      "a declared image keeps its pin and rootfs; one no bundle declares is dropped");
    assert.deepEqual(lock.localBuilds, [{ ref: "example-local/app", digest, rootfs: [rootfs("c")] }]);
  });
});
