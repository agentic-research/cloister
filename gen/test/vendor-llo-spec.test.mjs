// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for gen/vendor-llo-spec.mjs: the files this checkout keeps of
// ley-line-open's, and the script, run in a checkout of its own over a
// ley-line-open of its own. The comparison with LLO itself runs in CI's
// llo-checked job, against a clone of LLO at the pinned tag.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { assetTarget, LOCK_FILE, readLock, sha256 } from "../../cli/lib/runtime/llo-release.mjs";
import { trackedFiles } from "../../lint/lib/tracked-files.mjs";
import { gitEnv, gitIn, repository } from "../../lint/test/fixtures/repository.mjs";
import { COPIED, LLO_LIST, parseVectors, vendoredFrom } from "../vendor-llo-spec.mjs";
import { leyLineOpen, listOf, releaseFiles, TAG } from "./fixtures/ley-line-open.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPT = "gen/vendor-llo-spec.mjs";
const OPERATIONS = "src/generated/llo-execution-tools.json";
const KEPT = [OPERATIONS, ...COPIED.flatMap(({ into, files }) => files.map((file) => `${into}/${file}`))].sort();

// ── What this checkout keeps ──────────────────────────────────────────────

test("the list names every file the script writes, of the pinned release, and each is at its digest", () => {
  const list = readFileSync(join(ROOT, LLO_LIST), "utf8");
  assert.equal(vendoredFrom(list)?.tag, readLock(ROOT).version);
  assert.deepEqual(parseVectors(list), KEPT.map((path) => ({ sha256: sha256(readFileSync(join(ROOT, path))), path })));
});

test("nothing else is kept beside them", () => {
  assert.deepEqual(trackedFiles(ROOT, "test/fixtures/llo-*", "src/generated/mcp").filter((path) => !KEPT.includes(path)), []);
});

test("a malformed line of a list is refused, not skipped", () => {
  const digest = "a".repeat(64);
  assert.deepEqual(parseVectors(`# a comment\n\n${digest}  a file\n`), [{ sha256: digest, path: "a file" }]);
  for (const line of [`${digest.slice(1)}  a`, digest, "a"]) {
    assert.throws(() => parseVectors(`${digest}  one\n${line}\n`), new Error(`unparseable line in a list of digests: ${line}`));
  }
});

// ── The script ────────────────────────────────────────────────────────────

/** A checkout holding the script and what it imports, whose lock pins a stand-in for LLO's generator. */
function checkout(t) {
  const root = mkdtempSync(join(tmpdir(), "llo-files-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of [SCRIPT, "gen/schema-bridge.mjs"]) cpSync(join(ROOT, file), join(root, file));
  symlinkSync(join(ROOT, "cli"), join(root, "cli"));
  const name = "capnpc-schema-bridge-tooldefs";
  const cache = join(root, "rs/target/schema-bridge", TAG);
  for (const dir of [cache, join(root, "tmp")]) mkdirSync(dir, { recursive: true });
  const generating = (script) => {
    writeFileSync(join(cache, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const binaries = { [name]: { [assetTarget()]: sha256(readFileSync(join(cache, name))) } };
    writeFileSync(join(root, LOCK_FILE), JSON.stringify({ repo: "example/never-asked", version: TAG, binaries }));
  };
  // Its one file is the checksum and size of what capnp gives it.
  generating(`printf '["%s"]\\n' "$(cksum)" > written`);
  /** The script's run, which leaves nothing in its temp directory. */
  const run = (...args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: root, env: { ...gitEnv(), TMPDIR: join(root, "tmp") }, encoding: "utf8", timeout: 60_000,
    });
    assert.deepEqual(readdirSync(join(root, "tmp")), []);
    return { status, stdout, stderr };
  };
  return { root, generating, run };
}

test("each file is written and listed as the release has it, and refused by name once it is not", { timeout: 120_000 }, (t) => {
  const files = releaseFiles();
  const llo = leyLineOpen(t, files);
  const { root, run } = checkout(t);
  const kept = (path) => readFileSync(join(root, path));
  const commit = gitIn(llo, "rev-parse", `${TAG}^{commit}`).trim();
  const release = `ley-line-open ${TAG}'s (${commit.slice(0, 12)})`;
  const OK = `vendor-llo-spec: OK — every file kept of it is ${release}\n`;

  const wrote = run(llo);
  assert.deepEqual({ status: wrote.status, stderr: wrote.stderr }, { status: 0, stderr: "" });
  assert.deepEqual(wrote.stdout.split("\n").sort(), [...[...KEPT, LLO_LIST].map((path) => `vendor-llo-spec: wrote ${path}`), ...OK.split("\n")].sort());
  for (const { from, into, files: copied } of COPIED) {
    for (const file of copied) assert.deepEqual(kept(`${into}/${file}`), Buffer.from(files[`${from}/${file}`]), file);
  }
  const [generatedOf] = JSON.parse(kept(OPERATIONS));
  assert.match(generatedOf, /^\d+ \d+$/);
  const list = kept(LLO_LIST).toString("utf8");
  assert.deepEqual(vendoredFrom(list), { tag: TAG, commit });
  assert.deepEqual(parseVectors(list), KEPT.map((path) => ({ sha256: sha256(kept(path)), path })));

  // Once they are written, a run writes none, and the check passes.
  for (const args of [[llo], ["--check", llo]]) assert.deepEqual(run(...args), { status: 0, stdout: OK, stderr: "" });

  for (const [path, change] of [
    ["manifest/_traits.capnp", (at) => writeFileSync(at, "edited\n")],
    ["test/fixtures/llo-leyline-net-v1/canonical/tool-call-basic.bin", (at) => rmSync(at)],
    [OPERATIONS, (at) => writeFileSync(at, "[]\n")],
    [LLO_LIST, (at) => writeFileSync(at, `${list}# more\n`)],
  ]) {
    const before = kept(path);
    change(join(root, path));
    assert.deepEqual(run("--check", llo), {
      status: 1,
      stdout: "",
      stderr: `vendor-llo-spec: ${path} is not ${release}\nvendor-llo-spec: run \`task llo:vendor -- <ley-line-open checkout>\`, or \`task llo:bump\`\n`,
    });
    assert.deepEqual(run(llo), { status: 0, stdout: `vendor-llo-spec: wrote ${path}\n${OK}`, stderr: "" });
    assert.deepEqual(kept(path), before);
  }
});

test("a release that lists other vectors than the table names, or another file than it has, is refused, and nothing is written", { timeout: 120_000 }, (t) => {
  const { root, run } = checkout(t);
  const [EXECUTION, NET] = ["rs/ll-core/schema-spec/execution/v1", "rs/ll-core/schema-spec/leyline-net/v1/test-vectors"];
  const digest = "a".repeat(64);
  for (const [change, refusal] of [
    [(files) => { files[listOf(EXECUTION)] += `${digest}  test-vectors/one.json\n${digest}  test-vectors/two.json\n`; },
      `${EXECUTION} at ${TAG} lists test-vectors/one.json, test-vectors/two.json, which COPIED in ${SCRIPT} neither keeps nor leaves out`],
    [(files) => { files[listOf(NET)] = files[listOf(NET)].split("\n").filter((line) => !line.endsWith("digests.json")).join("\n"); },
      `${NET} at ${TAG} no longer lists digests.json, which COPIED in ${SCRIPT} leaves out`],
    [(files) => { files[`${EXECUTION}/test-vectors/canonical-run.json`] = "{}\n"; },
      `${EXECUTION}/test-vectors/canonical-run.json at ${TAG} is not the file LLO's VECTORS.sha256 lists`],
  ]) {
    const files = releaseFiles();
    change(files);
    const llo = leyLineOpen(t, files);
    for (const args of [[llo], ["--check", llo]]) assert.deepEqual(run(...args), { status: 1, stdout: "", stderr: `vendor-llo-spec: ${refusal}\n` });
    assert.equal(existsSync(join(root, LLO_LIST)), false);
  }
});

test("a file or a tag the ley-line-open does not have, and a generator that fails, are refused, and nothing is written", { timeout: 120_000 }, (t) => {
  const files = releaseFiles();
  const { root, run, generating } = checkout(t);
  const refused = (llo, stderr) => {
    const ran = run(llo);
    assert.deepEqual({ status: ran.status, stdout: ran.stdout }, { status: 1, stdout: "" });
    assert.match(ran.stderr, stderr);
    assert.equal(existsSync(join(root, LLO_LIST)), false);
  };
  const whole = leyLineOpen(t, files);
  delete files["rs/ll-core/schema-spec/_traits.capnp"];
  refused(leyLineOpen(t, files), /^vendor-llo-spec: Command failed: git .*\nfatal: path 'rs\/ll-core\/schema-spec\/_traits\.capnp' does not exist in '[0-9a-f]{40}'\n/);
  const untagged = repository(t, { "a.txt": "a\n" });
  gitIn(untagged, "commit", "-q", "-m", "a");
  refused(untagged, /^vendor-llo-spec: Command failed: git .*v9\.9\.9\^\{commit\}\n/);
  // It reads its input before it fails, as LLO's does: capnp, writing to one
  // that has gone, ends on the closed pipe without a word of its own.
  generating('cat > /dev/null\necho "no mapping for that" >&2\nexit 3');
  refused(whole, /^no mapping for that\n[^\n]*plugin failed: exit code 3\nvendor-llo-spec: Command failed: capnp compile /);
});

test("a call that names no checkout is refused, with how to make one", (t) => {
  const { run } = checkout(t);
  for (const args of [[], ["--check"]]) {
    assert.deepEqual(run(...args), { status: 2, stdout: "", stderr: "usage: node gen/vendor-llo-spec.mjs [--check] <ley-line-open checkout>\n" });
  }
});
