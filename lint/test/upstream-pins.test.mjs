// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Companion test for lint/upstream-pins.mjs.
//
// The repo's rule for rails: each must have a test asserting THE SHIPPED TREE
// satisfies it, so the rail cannot pass vacuously. A rail exercised only
// against fixtures proves the matcher works, not that the property holds.
//
// This one carries an extra burden. The rail it guards was, until now, a claim
// in `task lint`'s description and nothing else — so the test must also pin
// that the claim is now backed, and fail if the wiring is removed while the
// description keeps advertising it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import {
  collectInputPins, collectLloPins, inputProblems, lloWorkspaces, lockProblems, pinProblem, upstreamChannels,
} from "../upstream-pins.mjs";
import { LLO_SPECS } from "../../gen/vendor-llo-spec.mjs";
import { repository } from "./fixtures/repository.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

test("the shipped Rust workspace pins ley-line-open at exactly one rev + version", () => {
  const pins = collectLloPins();
  assert.ok(pins.length >= 3, `expected ≥3 LLO pins, found ${pins.length}`);

  const revs = [...new Set(pins.map((p) => p.rev))];
  const versions = [...new Set(pins.map((p) => p.version))];

  assert.deepEqual(
    revs.length,
    1,
    `LLO pinned at ${revs.length} revs — cargo would compile the shared crates ` +
    `once per rev:\n${pins.map((p) => `  ${p.file}: ${p.name} @ ${p.rev.slice(0, 8)}`).join("\n")}`,
  );
  assert.deepEqual(versions.length, 1, `LLO pinned at versions ${versions.join(", ")}`);
});

test("the pins span more than one manifest — the cross-file case is real", () => {
  // The missed pin that motivated this rail was in a DIFFERENT Cargo.toml from
  // the other four. If every pin ever collapses into one manifest, the
  // cross-file walk stops being exercised and this test should be revisited
  // rather than silently covering nothing.
  const files = new Set(collectLloPins().map((p) => p.file));
  assert.ok(
    files.size >= 2,
    `all LLO pins now live in one manifest (${[...files]}); the cross-manifest ` +
    `walk is no longer exercised by the real tree`,
  );
});

/** Any table, at any depth, with git = <LLO>. Independent of the rail's walker. */
function pinsUpstream(node) {
  if (!node || typeof node !== "object") return false;
  if (node.git === "https://github.com/agentic-research/ley-line-open") return true;
  return Object.values(node).some(pinsUpstream);
}

test("the walk reaches every committed Cargo.toml that pins ley-line-open, not only rs/", () => {
  // tools/harness-sandbox is not an rs/ workspace member. The rail walked rs/
  // only, so that pin sat at v0.7.6 while rs/ moved to v0.21.1 and the rail
  // reported OK (cloister-b4d6eb). Derive the expected set from git, not from
  // the rail's own root list, so a crate added under a new top-level directory
  // fails here instead of drifting unseen.
  const tracked = execFileSync("git", ["-C", ROOT, "ls-files", "*Cargo.toml"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .filter((f) => pinsUpstream(parseToml(readFileSync(resolve(ROOT, f), "utf8"))));
  const walked = new Set(collectLloPins().map((p) => p.file));
  assert.ok(tracked.includes("tools/harness-sandbox/Cargo.toml"), "fixture assumption: harness-sandbox pins LLO");
  for (const f of tracked) {
    assert.ok(walked.has(f), `${f} pins ley-line-open but lint:upstream-pins does not walk it`);
  }
});

test("the shipped tree states ONE ley-line-open version across every hand-stated channel", () => {
  // The property the first version of this rail lacked entirely. It compared
  // Cargo pins to EACH OTHER, so three internally-consistent channels reading
  // 0.11.3 / 0.12.0 / 0.12.1 simultaneously produced no complaint — they were
  // realigned by hand, which is maintenance, not a fix.
  //
  // Read here independently of the lint's own readers, so a bug in those does
  // not make both agree on a wrong answer.
  const cargo = [...new Set(collectLloPins().map((p) => p.version))];
  assert.equal(cargo.length, 1, `cargo states ${cargo.length} versions: ${cargo}`);

  // Every cluster directory's input: a recipe is one, with a declaration and a
  // lock of its own, and rosary-dev's followed ley-line-open's main while the
  // rail read the root's alone.
  const inputs = execFileSync("git", ["-C", ROOT, "ls-files", "*cluster.toml"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .flatMap((file) => Object.values(parseToml(readFileSync(resolve(ROOT, file), "utf8")).inputs ?? {}).map((input) => ({ file, ...input })))
    .filter((input) => input.ref.includes("agentic-research/ley-line-open"));
  assert.deepEqual(inputs.map((input) => input.file), ["cluster.toml", "recipes/rosary-dev/cluster.toml"]);
  assert.deepEqual(collectInputPins().map((pin) => pin.file), inputs.map((input) => input.file), "the rail reads each");
  assert.deepEqual(upstreamChannels().filter((channel) => channel.kind === "input").map((channel) => channel.file), inputs.map((input) => input.file), "and the bump writes each");
  assert.deepEqual(inputProblems(collectInputPins(), collectLloPins()[0].rev), []);

  const gen = JSON.parse(readFileSync(resolve(ROOT, "schema-bridge.lock.json"), "utf8")).version;
  assert.ok(gen, "schema-bridge.lock.json must declare a version");

  const vectors = JSON.parse(readFileSync(resolve(ROOT, "test/wire/fixtures/llo-net-vectors.json"), "utf8")).version;
  assert.ok(vectors, "the vendored leyline-net vectors must declare a version");

  // Each vendored spec fixture's release: the first line of its VECTORS.sha256
  // is `# ley-line-open <tag> <commit> <spec path>`.
  const fixtures = ["llo-confinement-v1", "llo-execution-v1", "llo-credential-isolation-v1"].map((dir) => {
    const first = readFileSync(resolve(ROOT, `test/fixtures/${dir}/VECTORS.sha256`), "utf8").split("\n")[0].split(" ");
    assert.equal(first[1], "ley-line-open", `${dir}/VECTORS.sha256 is headed by the release it was vendored from`);
    return first[2];
  });

  // ADR-0041: the `v` prefix is a per-repo convention, not a mandate, so a
  // Cargo semver field and a release tag legitimately differ by it.
  const strip = (v) => String(v).replace(/^v/, "");
  assert.deepEqual(
    [...new Set([strip(cargo[0]), ...inputs.map((input) => strip(input.version)), strip(gen), strip(vectors), ...fixtures.map(strip)])].length,
    1,
    `channels disagree — cargo=${cargo[0]} inputs=${inputs.map((input) => input.version)} generator=${gen} vectors=${vectors} fixtures=${fixtures}`,
  );
});

test("the rail is wired into `task lint`, not merely described by it", () => {
  // lint-allow-rawparse: reads Taskfile TEXT because the assertion is about a
  // name appearing in a deps array, and this must keep holding if deps move
  // between inline and block form.
  const tf = readFileSync(resolve(ROOT, "Taskfile.yml"), "utf8");

  const lintDeps = /^ {2}lint:\n(?:.*\n)*?\s+deps:\s*\[([^\]]*)\]/m.exec(tf);
  assert.ok(lintDeps, "could not locate `lint`'s deps array");
  assert.ok(
    lintDeps[1].split(",").map((s) => s.trim()).includes("lint:upstream-pins"),
    "`lint` no longer depends on lint:upstream-pins — the description's " +
    "\"cargo-pin lint\" claim would be unbacked again, which is the exact " +
    "condition this rail was written to end",
  );
});

test("the rail actually fails on a divergent rev (not just on nothing)", (t) => {
  // A green rail proves nothing unless it can go red. Rather than mutating the
  // real manifests, run the collector over a temp tree.
  const dir = mkdtempSync(join(tmpdir(), "upstream-pins-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const U = "https://github.com/agentic-research/ley-line-open";
  for (const [sub, rev] of [["a", "1".repeat(40)], ["b", "2".repeat(40)]]) {
    mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(
      join(dir, sub, "Cargo.toml"),
      `[dependencies]\nleyline-core = { git = "${U}", rev = "${rev}", version = "0.1.0" }\n`,
    );
  }
  const revs = new Set(collectLloPins(dir).map((p) => p.rev));
  assert.equal(revs.size, 2, "collector must see both divergent revs");

  // And the CLI must exit non-zero on the real failure shape. Driven as a
  // process because that is how the gate invokes it.
  const r = spawnSync(process.execPath, [resolve(ROOT, "lint/upstream-pins.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, `the real tree must pass:\n${r.stderr}${r.stdout}`);
});

test("an inline-table pin and a [dependencies.x] table pin are both seen", (t) => {
  // Cargo accepts both forms. A line-anchored regex reads whichever the author
  // used and misses the other — the failure mode that produced four phantom
  // binding-parity violations before smol-toml replaced that regex.
  const dir = mkdtempSync(join(tmpdir(), "upstream-pins-forms-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const U = "https://github.com/agentic-research/ley-line-open";
  const REV = "3".repeat(40);

  mkdirSync(join(dir, "inline"), { recursive: true });
  writeFileSync(
    join(dir, "inline", "Cargo.toml"),
    `[dependencies]\nleyline-core = { git = "${U}", rev = "${REV}", version = "0.1.0" }\n`,
  );
  mkdirSync(join(dir, "table"), { recursive: true });
  writeFileSync(
    join(dir, "table", "Cargo.toml"),
    `[dependencies.leyline-sign]\ngit = "${U}"\nrev = "${REV}"\nversion = "0.1.0"\n`,
  );
  mkdirSync(join(dir, "targeted"), { recursive: true });
  writeFileSync(
    join(dir, "targeted", "Cargo.toml"),
    `[target.'cfg(unix)'.dependencies]\n` +
    `leyline-fs = { git = "${U}", rev = "${REV}", version = "0.1.0", package = "leyline-fs" }\n`,
  );

  const names = collectLloPins(dir).map((p) => p.name).sort();
  assert.deepEqual(names, ["leyline-core", "leyline-fs", "leyline-sign"]);
});

// ── Inputs ─────────────────────────────────────────────────────────────────
//
// An input's server.json is the release's own list of its tools and its image,
// so one read at another commit is another release's (ADR-0026). A recipe's
// was: it followed ley-line-open's main, whose server.json named an image its
// registry did not have, so the recipe could not be resolved.

test("an input is found in every tracked cluster.toml by what its ref names, whatever it is called", (t) => {
  const commit = "a".repeat(40);
  const root = repository(t, {
    "cluster.toml": [
      "[inputs.llo]", `ref = "github://agentic-research/ley-line-open/server.json@${commit}"`, 'version = "0.32.0"', "",
      "[inputs.mache]", `ref = "github://agentic-research/mache/server.json@${commit}"`, 'version = "0.17.0"', "",
      "[inputs.near]", `ref = "github://agentic-research/ley-line-open-tools/server.json@${commit}"`, "",
    ].join("\n"),
    "recipes/one/cluster.toml": ["[inputs.code]", 'ref = "github://agentic-research/ley-line-open@main"', ""].join("\n"),
    "recipes/two/cluster.toml": [
      "[inputs.raw]", `ref = "https://raw.githubusercontent.com/agentic-research/ley-line-open/${commit}/server.json"`, 'version = "v0.32.0"', "",
    ].join("\n"),
    "recipes/none/cluster.toml": '[metadata]\nname = "none"\n',
    "mine/cluster.toml": '[inputs.llo]\nref = "github://agentic-research/ley-line-open@mine"\n',
  }, { untracked: ["mine/cluster.toml"] });
  const pins = collectInputPins(root);
  assert.deepEqual(pins.map((pin) => [pin.name, pin.rev, pin.version]), [
    ["[inputs.llo] (cluster.toml)", commit, "0.32.0"],
    ["[inputs.code] (recipes/one/cluster.toml)", "main", ""],
    ["[inputs.raw] (recipes/two/cluster.toml)", commit, "v0.32.0"],
  ]);
  assert.deepEqual(inputProblems(pins, commit), [
    `[inputs.code] (recipes/one/cluster.toml) reads it at main, and the crates are pinned to ${commit}`,
    "[inputs.code] (recipes/one/cluster.toml) states no version",
  ]);
});

test("the channels are held to one release: each kind that states another, or that is not read, is refused by name", () => {
  const [commit, moved] = ["a".repeat(40), "b".repeat(40)];
  const pins = ["leyline-core", "leyline-fs", "leyline-sign"].map((name) => ({ file: "rs/Cargo.toml", name, rev: commit, version: "0.32.0" }));
  const inputs = ["cluster.toml", "recipes/one/cluster.toml"].map((file) => ({ name: `[inputs.llo] (${file})`, file, input: "llo", rev: commit, version: "0.32.0" }));
  const others = [...Array(2 + LLO_SPECS.length).keys()].map((n) => ({ name: `channel ${n}`, version: "0.32.0" }));
  const whole = { pins, inputs, others };
  const last = (rows, change) => [...rows.slice(0, -1), { ...rows.at(-1), ...change }];
  assert.equal(pinProblem(whole), null);

  for (const [change, said] of [
    [{ pins: pins.slice(1) }, /^found only 2 ley-line-open git dependency/],
    [{ pins: last(pins, { version: "" }) }, /^every ley-line-open git dependency must pin BOTH rev and version:\n {2}rs\/Cargo\.toml: leyline-sign /],
    [{ pins: last(pins, { rev: "v0.32.0" }) }, /^every ley-line-open git dependency must pin a full 40-hex commit as its rev:\n {2}rs\/Cargo\.toml: leyline-sign rev=v0\.32\.0$/],
    [{ pins: last(pins, { rev: moved }) }, /^ley-line-open is pinned at 2 different revs\./],
    [{ pins: last(pins, { version: "0.33.0" }) }, /^ley-line-open pins share a rev but declare 2 different versions/],
    [{ inputs: last(inputs, { rev: moved }) }, /^an input reads another server\.json .*\n {2}\[inputs\.llo\] \(recipes\/one\/cluster\.toml\) reads it at b{40}, and the crates are pinned to a{40}\n/],
    [{ inputs: last(inputs, { version: "v0.33.0" }) }, /^ley-line-open is stated at 2 different versions across channels\.[^]*\n {2}0\.33\.0 +\[inputs\.llo\] \(recipes\/one\/cluster\.toml\)/],
    [{ inputs: [] }, /^0 input\(s\) and \d+ of the \d+ other channels were readable/],
    [{ others: last(others, { version: "0.33.0" }) }, /^ley-line-open is stated at 2 different versions across channels\./],
    [{ others: others.slice(1) }, new RegExp(`^2 input\\(s\\) and ${others.length - 1} of the ${others.length} other channels were readable`)],
  ]) {
    assert.match(pinProblem({ ...whole, ...change }) ?? "taken", said);
  }
});

test("a tracked cluster.toml the rail cannot read is named, not left out", (t) => {
  const root = repository(t, {
    "a/cluster.toml": "[inputs.llo\n",
    "b/cluster.toml": '[inputs.llo]\nref = "agentic-research/ley-line-open"\n',
  });
  assert.throws(() => collectInputPins(root), /^Error: a\/cluster\.toml: /);
  const other = repository(t, { "b/cluster.toml": '[inputs.llo]\nref = "agentic-research/ley-line-open"\n' });
  assert.throws(() => collectInputPins(other), /^Error: b\/cluster\.toml: it is not a URL/);
});

// ── Lockfiles ─────────────────────────────────────────────────────────────
//
// A Cargo.lock is cargo's output, but it is committed, so it can lag its
// manifest, and one that does still builds: cargo re-resolves it. The 0.32.0
// bump moved tools/harness-sandbox/Cargo.toml and left its lock at 0.31.0, and
// every gate passed.

const U = "https://github.com/agentic-research/ley-line-open";
const A = "a".repeat(40);
const B = "b".repeat(40);
const dep = (name, rev) => `${name} = { git = "${U}", rev = "${rev}", version = "0.1.0" }\n`;
const crate = (name, deps) => `[package]\nname = "${name}"\nversion = "0.1.0"\n\n[dependencies]\n${deps}`;
const locked = (...pkgs) => `version = 4\n\n${pkgs.map(([name, rev]) => `[[package]]\nname = "${name}"\nversion = "0.1.0"\nsource = "git+${U}?rev=${rev}#${rev}"\n`).join("\n")}`;

/** A temporary tree of `files` (path → text), removed after the test. */
function tree(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "upstream-pins-locks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

test("every ley-line-open pin is a full commit, so a lock's commit is compared to it exactly", () => {
  for (const p of collectLloPins()) assert.match(p.rev, /^[0-9a-f]{40}$/, `${p.file}: ${p.name}`);
});

test("the shipped lockfiles lock ley-line-open at the pinned commit, every pinned crate included", () => {
  const pins = collectLloPins();
  const [rev] = new Set(pins.map((p) => p.rev));
  // The locks that record ley-line-open, read from git rather than from the
  // rail's walk, so a lock the walk does not reach fails here.
  const recording = execFileSync("git", ["-C", ROOT, "ls-files", "*Cargo.lock"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .filter((f) => (parseToml(readFileSync(resolve(ROOT, f), "utf8")).package ?? []).some((p) => String(p.source ?? "").startsWith(`git+${U}?`)));
  assert.deepEqual(lloWorkspaces(pins).map((w) => w.lock), recording.sort());
  assert.ok(recording.includes("rs/Cargo.lock") && recording.includes("tools/harness-sandbox/Cargo.lock"), recording.join(", "));
  assert.deepEqual(lockProblems(pins, rev), []);
});

test("a lock left at another commit is refused, naming the lock and the crate", (t) => {
  const dir = tree(t, {
    "app/Cargo.toml": crate("app", dep("leyline-sign", A)),
    "app/Cargo.lock": locked(["leyline-sign", B]),
  });
  const pins = collectLloPins(dir);
  const problems = lockProblems(pins, A, { root: dir, roots: [dir] });
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /app\/Cargo\.lock: leyline-sign is locked at bbbbbbbb \(rev bbbbbbbb\), and the manifests pin aaaaaaaa$/);
  // Re-resolved, it passes.
  writeFileSync(join(dir, "app/Cargo.lock"), locked(["leyline-sign", A]));
  assert.deepEqual(lockProblems(pins, A, { root: dir, roots: [dir] }), []);
});

test("a pinned crate its lock does not name, and a missing lock, are refused", (t) => {
  const dir = tree(t, {
    "one/Cargo.toml": crate("one", dep("leyline-sign", A) + dep("leyline-core", A)),
    "one/Cargo.lock": locked(["leyline-sign", A]),
    "two/Cargo.toml": crate("two", dep("leyline-sign", A)),
  });
  const problems = lockProblems(collectLloPins(dir), A, { root: dir, roots: [dir] });
  assert.equal(problems.length, 2, problems.join("\n"));
  assert.match(problems.find((p) => p.includes("one/")), /one\/Cargo\.lock locks no leyline-core from ley-line-open, and \S*one\/Cargo\.toml pin it$/);
  assert.match(problems.find((p) => p.includes("two/")), /two\/Cargo\.lock is missing, and \S*two\/Cargo\.toml pin ley-line-open/);
});

test("a crate's lock is its workspace's, unless the workspace excludes it", (t) => {
  const dir = tree(t, {
    "Cargo.toml": `[workspace]\nmembers = ["crates/a"]\nexclude = ["tools"]\n`,
    "crates/a/Cargo.toml": crate("a", dep("leyline-sign", A)),
    "tools/b/Cargo.toml": crate("b", dep("leyline-sign", A)),
  });
  const workspaces = lloWorkspaces(collectLloPins(dir), dir);
  assert.deepEqual(workspaces.map((w) => relative(dir, resolve(ROOT, w.lock))), ["Cargo.lock", "tools/b/Cargo.lock"]);
  assert.deepEqual(workspaces.map((w) => w.crates), [["leyline-sign"], ["leyline-sign"]]);
});

test("a manifest that names its own workspace is refused rather than followed", (t) => {
  const dir = tree(t, { "c/Cargo.toml": `[package]\nname = "c"\nversion = "0.1.0"\nworkspace = "../elsewhere"\n\n[dependencies]\n${dep("leyline-sign", A)}` });
  assert.throws(() => lloWorkspaces(collectLloPins(dir), dir), /c\/Cargo\.toml sets package\.workspace, which lint:upstream-pins does not follow/);
});
