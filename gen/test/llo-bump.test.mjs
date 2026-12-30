// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Companion test for `task llo:bump` (cloister-464216).
//
// The property that matters is NOT that the script works — it is that its
// channel list and the rail's are the SAME list. A bump script with its own
// copy would be a checker and a writer disagreeing: add a fifth channel, the
// writer skips it silently, the checker correctly fails every bump afterwards,
// and the bug presents as "the rail is broken".

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { collectInputPins } from "../../lint/upstream-pins.mjs";
import { gitEnv, gitIn, repository } from "../../lint/test/fixtures/repository.mjs";
import { writeInputs } from "../llo-bump.mjs";
import { leyLineOpen, listOf, releaseFiles, TAG } from "./fixtures/ley-line-open.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

test("the bump imports the rail's channel list rather than restating it", () => {
  const src = readFileSync(resolve(ROOT, "gen/llo-bump.mjs"), "utf8");
  assert.match(src, /from "\.\.\/lint\/upstream-pins\.mjs"/,
    "llo-bump must import the enumeration from the rail");
  // A second literal list of channel files would defeat the point. The rail's
  // own filenames appearing as string literals here is the tell.
  const restated = ["rs/crates/cas/Cargo.toml", "rs/crates/host-runtime/Cargo.toml"]
    .filter((f) => src.includes(`"${f}"`));
  assert.deepEqual(restated, [],
    `llo-bump hardcodes channel files the rail already enumerates: ${restated.join(", ")}`);
});

test("the bump re-resolves the lockfiles the rail checks, by the rail's list", () => {
  // The 0.32.0 bump moved tools/harness-sandbox/Cargo.toml and left its lock
  // at 0.31.0: the bump wrote manifests only, and cargo re-resolving the stale
  // lock kept every gate green.
  const src = readFileSync(resolve(ROOT, "gen/llo-bump.mjs"), "utf8");
  assert.match(src, /import \{[^}]*\blloWorkspaces\b[^}]*\} from "\.\.\/lint\/upstream-pins\.mjs"/);
  assert.match(src, /writeLocks\(lloWorkspaces\(pins\), dry\)/, "llo-bump must re-resolve each workspace the rail lists");
  assert.ok(!src.includes('"tools/harness-sandbox/Cargo.lock"') && !src.includes('"rs/Cargo.lock"'), "llo-bump must not restate the rail's lockfiles");
});

test("the bump moves the input of each cluster directory the rail lists, and nothing else of its file", (t) => {
  const from = "a".repeat(40);
  const to = "b".repeat(40);
  const declared = (commit, version) => [
    "# Why this cluster reads it: 0.32.0 is the first with its groups.",
    "[metadata]", 'version = "0.32.0"', "",
    "[inputs.mache]", `ref = "github://agentic-research/mache/server.json@${from}"`, 'version = "0.32.0"', "",
    "[inputs.llo]", "# Moved by the bump.", `ref = "github://agentic-research/ley-line-open/server.json@${commit}"`, `version = "${version}"`,
    'serviceBinding = "LSP_MCP"', "",
    "[inputs.rosary]", `ref = "github://agentic-research/rosary/server.json@${from}"`, 'version = "0.32.0"', "",
  ].join("\n");
  const root = repository(t, { "cluster.toml": declared(from, "0.32.0"), "recipes/one/cluster.toml": declared(from, "0.32.0") });
  const pins = collectInputPins(root);

  writeInputs(pins, to, "0.33.0", { dry: true, root });
  assert.equal(readFileSync(join(root, "cluster.toml"), "utf8"), declared(from, "0.32.0"), "a dry run writes nothing");

  writeInputs(pins, to, "0.33.0", { root });
  for (const file of ["cluster.toml", "recipes/one/cluster.toml"]) {
    assert.equal(readFileSync(join(root, file), "utf8"), declared(to, "0.33.0"), file);
  }
  assert.deepEqual(collectInputPins(root).map((pin) => [pin.rev, pin.version]), [[to, "0.33.0"], [to, "0.33.0"]]);
});

/**
 * What a dry bump to a tag no release has is refused with, given `llo` as its
 * ley-line-open checkout. git says first that such a checkout has no origin to
 * fetch the tag from, which is left out.
 */
function refused(llo, tag = "v0.0.0-never") {
  const run = spawnSync(process.execPath, [resolve(ROOT, "gen/llo-bump.mjs"), tag, "--dry-run"],
    { cwd: ROOT, env: { ...gitEnv(), LLO_ROOT: llo }, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 1, run.stderr);
  return run.stderr.slice(run.stderr.indexOf("llo-bump: "));
}

test("a tag its ley-line-open checkout does not have is refused, and nothing is bumped", (t) => {
  const llo = repository(t, { "a.txt": "a\n" });
  gitIn(llo, "commit", "-q", "-m", "a");
  assert.match(refused(llo), /tag v0\.0\.0-never not found in /);
});

test("with no ley-line-open checkout to read, the bump is refused, and says where it looked", (t) => {
  const nowhere = join(repository(t, {}), "ley-line-open");
  assert.match(refused(nowhere), /LLO_ROOT=\S+\/ley-line-open names nothing/);
});

test("a release that lists a vector nobody has decided on is refused, before GitHub is asked for it", (t) => {
  const execution = "rs/ll-core/schema-spec/execution/v1";
  const files = releaseFiles();
  files[listOf(execution)] += `${"a".repeat(64)}  test-vectors/new.json\n`;
  assert.equal(
    refused(leyLineOpen(t, files), TAG),
    `llo-bump: ${execution} at ${TAG} lists test-vectors/new.json, which COPIED in gen/vendor-llo-spec.mjs neither keeps nor leaves out\n`,
  );
});

// NO END-TO-END DRY RUN IN THE GATE, deliberately.
//
// The obvious test — run `llo-bump v0.16.0 --dry-run` and assert nothing moved
// — downloads twelve release binaries and shells `capnp`. It passed in
// isolation and broke an UNRELATED test in the full suite (`runtime storage
// init`, exit 2), because `task lint` runs these in parallel and this one hit
// the network, wrote the shared rs/target/schema-bridge cache, and spawned
// temp dirs throughout.
//
// A gate test that needs GitHub reachable is also vacuous exactly where it
// would matter: CI without network, or an offline tree.
//
// So the gate keeps what is PURE (the enumeration is imported, not restated —
// the property this tool exists to preserve) and what fails FAST (a refusal
// path that exits before any download). The full round trip is exercised by
// running the real bump, which is the only time it is worth paying for.
