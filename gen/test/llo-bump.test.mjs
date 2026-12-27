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
import { readFileSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { collectInputPins } from "../../lint/upstream-pins.mjs";
import { repository } from "../../lint/test/fixtures/repository.mjs";
import { writeInputs } from "../llo-bump.mjs";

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

// The tag check needs a ley-line-open checkout to reach — without one the
// script refuses earlier, for a different and equally correct reason ("no
// ley-line-open checkout … Set LLO_ROOT"), so the property below is not
// observable and the test has nothing to assert.
//
// This was NOT skipped originally, and CI is where that showed: the test passed
// on every developer machine (which has the sibling checkout) and failed on the
// runner (which does not). A local-only test that does not declare itself
// local-only is a test that only ever runs where it cannot fail.
//
// Same portable/local split `lint:spec-citation` already makes, and the same
// reason: a check whose precondition is a sibling repo has to say so.
const lloRoot = process.env.LLO_ROOT ?? resolve(ROOT, "../ley-line-open");
const noLloCheckout = !existsSync(lloRoot);

test("PRECONDITION: an unpublished tag is refused, not bumped", { skip: noLloCheckout }, () => {
  // The v0.16.0 case, where the tag was on the remote and the release did not
  // exist yet. Uses a tag that will never have a release.
  const r = spawnSync("node", [resolve(ROOT, "gen/llo-bump.mjs"), "v0.0.0-never", "--dry-run"],
    { encoding: "utf8", cwd: ROOT });
  assert.notEqual(r.status, 0, "a nonexistent tag must not succeed");
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /not found|no published release/i,
    `expected a refusal naming the cause, got:\n${out}`);
});

test("PRECONDITION: a missing checkout is refused too, and says which", { skip: !noLloCheckout }, () => {
  // The other half, so the runner is not merely skipping. Where the checkout is
  // absent, the refusal must name THAT — a bump that failed silently, or failed
  // blaming the tag, would send someone hunting a release that exists.
  const r = spawnSync("node", [resolve(ROOT, "gen/llo-bump.mjs"), "v0.0.0-never", "--dry-run"],
    { encoding: "utf8", cwd: ROOT, env: { ...process.env, LLO_ROOT: "/nonexistent/llo" } });
  assert.notEqual(r.status, 0);
  assert.match(`${r.stdout}${r.stderr}`, /no ley-line-open checkout/i);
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
// would matter — CI without network, or an offline tree — which is the failure
// this repo already names for tests that need a sibling checkout.
//
// So the gate keeps what is PURE (the enumeration is imported, not restated —
// the property this tool exists to preserve) and what fails FAST (a refusal
// path that exits before any download). The full round trip is exercised by
// running the real bump, which is the only time it is worth paying for.
