#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// llo-bump — move every ley-line-open channel from ONE input: a release tag.
// Per cloister-464216.
//
// ── Why this exists ──────────────────────────────────────────────────────────
//
// `lint:upstream-pins` already enumerates every channel that states an LLO
// version, and fails the build when they disagree. Nothing wrote them. So the
// invariant was railed and the operation satisfying it was eleven manual steps
// — which made the rail's whole function "notice that a human did eleven steps
// wrong".
//
// That is this repo's own doctrine inverted. "An invariant with no rail is a
// comment" is recorded in CLAUDE.md; this was the mirror case, a rail with no
// operation. It looks safe and silently taxes every bump. And it is not
// hypothetical: the one-rev rule exists BECAUSE the pins once drifted to five
// revs with leyline-core resolving three times in one lockfile. The rail was
// added after that; the manual process that caused it never changed.
//
// ── The channel list is imported, never restated ─────────────────────────────
//
// `upstreamChannels()` comes from the rail. A bump script with its own copy
// would be a CHECKER and a WRITER disagreeing: add a fifth channel, the writer
// silently skips it, the checker correctly fails every bump afterwards, and the
// bug presents as "the rail is broken".
//
// ── Two preconditions that were lore, not code ───────────────────────────────
//
// Both fired for real this session and were caught only by checking:
//
//   1. THE TAG OBJECT IS NOT THE COMMIT. `git rev-parse v0.16.0` yields the tag
//      object; cargo `rev =` needs `v0.16.0^{}`. A tag sha fails with cargo's
//      bare "location searched" error that never mentions the version. LLO
//      quoted the tag sha twice, for v0.15.1 and v0.16.0.
//
//   2. A TAG IS NOT A RELEASE. On v0.16.0 the tag was on the remote while
//      `gh release view` answered "release not found" — the publish workflow was
//      still running. Bumping there leaves schema-bridge.lock.json pointing at
//      404s while the cargo and input channels resolve fine from git: the tree
//      is half-bumped AND green until someone regenerates.
//
// Both are refusals here rather than notes, because a precondition that lives in
// a commit message protects exactly one person once.
//
// Usage: node gen/llo-bump.mjs <tag> [--dry-run]

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { locateCheckout } from "../lint/lib/recorded-checkout.mjs";
import { collectInputPins, collectLloPins, lloWorkspaces, upstreamChannels } from "../lint/upstream-pins.mjs";
import { LLO_SPECS, vendorLloSpecs } from "./vendor-llo-spec.mjs";
import { sha256 } from "../cli/lib/runtime/llo-release.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "agentic-research/ley-line-open";
const UPSTREAM = `https://github.com/${REPO}`;

/**
 * Pinned binary families and, per family, the platforms the lock pins. Both are
 * read from the lock, not restated: the generators publish four platforms, but
 * `leyline-krun-worker` publishes darwin-arm64 only (cloister-991e65), and a
 * fixed platform list would make every bump demand assets LLO never ships.
 * @returns {Array<[string, string[]]>}
 */
export function lockedFamilies(lock) {
  return Object.entries(lock.binaries ?? {}).map(([fam, plats]) => [fam, Object.keys(plats)]);
}

/** wasm32 modules cloister pins (cloister-dbe9c3). Platform-independent. */
function lockedWasm(lock) {
  return Object.keys(lock.wasm ?? {});
}

function die(msg) {
  process.stderr.write(`llo-bump: ${msg}\n`);
  process.exit(1);
}

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", ...opts }).trim();
}

/**
 * Precondition 1 — resolve a tag to the COMMIT it points at.
 *
 * `^{}` peels an annotated tag. Without it you get the tag object's sha, which
 * is a valid git object and an invalid cargo rev.
 */
function resolveCommit(tag, lloRoot) {
  try {
    sh("git", ["-C", lloRoot, "fetch", "--tags", "--quiet", "origin"]);
  } catch {
    // lint-allow-silent: offline is fine if the tag is already local; the
    // rev-parse below is the real check and fails loudly.
  }
  let commit;
  try {
    commit = sh("git", ["-C", lloRoot, "rev-parse", `${tag}^{}`]);
  } catch {
    die(`tag ${tag} not found in ${lloRoot}. Fetch it, or check the name.`);
  }
  const tagObject = sh("git", ["-C", lloRoot, "rev-parse", tag]);
  if (tagObject !== commit) {
    process.stdout.write(
      `  note: ${tag} is an annotated tag — object ${tagObject.slice(0, 8)}, ` +
      `commit ${commit.slice(0, 8)}. Pinning the COMMIT.\n`,
    );
  }
  return commit;
}

/**
 * Precondition 2 — the RELEASE exists and carries every asset we will fetch.
 *
 * Checked before a single file is written. A half-bump is worse than no bump:
 * the git-resolved channels succeed, the release-resolved one 404s, and the
 * tree is inconsistent in a way `task lint` will not notice until a regen.
 */
function requireRelease(tag, families, wasm = []) {
  // REST, not `gh release view`: the porcelain goes through GraphQL, which not
  // every environment that can reach the REST API allows.
  let raw;
  try {
    raw = sh("gh", ["api", `repos/${REPO}/releases/tags/${tag}`]);
  } catch {
    die(
      `no published release for ${tag}.\n` +
      `  The TAG can exist while the release does not — the publish workflow may still\n` +
      `  be running. Bumping now would point schema-bridge.lock.json at 404s while the\n` +
      `  cargo and input channels resolve fine from git: half-bumped and green.\n` +
      `  Watch it: gh run watch --repo ${REPO} <run-id>`,
    );
  }
  const rel = JSON.parse(raw);
  if (rel.draft) die(`release ${tag} is still a DRAFT — its assets are not downloadable.`);
  const assets = new Map((rel.assets ?? []).map((a) => [a.name, { id: a.id, digest: a.digest ?? null }]));
  const want = [...families.flatMap(([f, plats]) => plats.map((p) => `${f}-${p}`)), ...wasm];
  const missing = want.filter((n) => !assets.has(n));
  if (missing.length) {
    die(
      `release ${tag} exists but is missing ${missing.length} of ${want.length} ` +
      `pinned assets:\n${missing.map((m) => `    ${m}`).join("\n")}\n` +
      `  A build job likely failed. Do not bump against a partial release.`,
    );
  }
  return { count: want.length, assets };
}

/**
 * Download one release asset over REST and hash it. The hash is ours, from the
 * bytes; where GitHub lists the asset's digest too, the two must agree, or the
 * bump stops rather than pin bytes nobody else would fetch.
 */
function assetDigest(assets, name) {
  const asset = assets.get(name);
  const bytes = execFileSync("gh", [
    "api", "-H", "Accept: application/octet-stream", `repos/${REPO}/releases/assets/${asset.id}`,
  ], { maxBuffer: 256 * 1024 * 1024 });
  const hex = sha256(bytes);
  if (asset.digest && asset.digest !== `sha256:${hex}`) {
    die(`${name}: the downloaded bytes hash to sha256:${hex}, but the release lists ${asset.digest}.`);
  }
  return hex;
}

/** Download each pinned wasm module and hash it. */
function wasmDigests(assets, names) {
  return Object.fromEntries(names.map((n) => [n, assetDigest(assets, n)]));
}

/** Download each pinned generator and hash it. */
function generatorDigests(assets, families) {
  const out = {};
  for (const [fam, plats] of families) {
    out[fam] = {};
    for (const plat of plats) out[fam][plat] = assetDigest(assets, `${fam}-${plat}`);
  }
  return out;
}

// ── Writers ──────────────────────────────────────────────────────────────────
//
// NO PATTERN MATCHING. `lint:structured-parse` requires a format with a parser
// to be parsed, and CLAUDE.md records a `name = "X"` TOML regex producing four
// phantom binding-parity violations before a real parser replaced it. A regex
// that WRITES is worse than one that reads: a near-miss corrupts the file
// instead of miscounting.
//
// But a parse/serialise round-trip is equally wrong here: it drops comments,
// which a manifest carries and a cluster.toml may.
//
// So: PARSE to learn the exact current values, then replace those literals
// inside a structurally-located slice. There is no pattern to get wrong —
// a 40-hex commit sha and a known version string are unambiguous — and the
// surrounding bytes, comments included, are untouched.

/** Line range of a top-level TOML table, located by scanning headers. */
function tableSlice(lines, header) {
  const start = lines.findIndex((l) => l.trim() === header);
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) { end = i; break; }
  }
  return { start, end };
}

/** Replace exact literals on lines that already name the upstream dependency. */
function writeCargo(pins, commit, version, dry) {
  let touched = 0;
  for (const rel of new Set(pins.map((p) => p.file))) {
    const abs = resolve(ROOT, rel);
    // lint-allow-rawparse: the write keeps the manifest's comments, which a parse and stringify drops, and replaces only the literals the pins were parsed to.
    const lines = readFileSync(abs, "utf8").split("\n");
    let changed = false;
    for (let i = 0; i < lines.length; i++) {
      // Structural predicate: this line declares the upstream git dep. Only
      // then are the two literals below replaced, so an unrelated line that
      // happens to contain the same version string is never touched.
      if (!lines[i].includes(UPSTREAM)) continue;
      const before = lines[i];
      for (const pin of pins.filter((p) => p.file === rel)) {
        if (pin.rev) lines[i] = lines[i].split(pin.rev).join(commit);
        if (pin.version) lines[i] = lines[i].split(`"${pin.version}"`).join(`"${version}"`);
      }
      if (lines[i] !== before) changed = true;
    }
    if (changed) { touched += 1; if (!dry) writeFileSync(abs, lines.join("\n")); }
  }
  return touched;
}

/**
 * Re-resolve each workspace's lockfile against the manifests just written.
 * `cargo metadata` resolves without building, and moves only the entries the
 * manifests no longer match, the ley-line-open packages. A lock left behind
 * still builds, because cargo re-resolves it, so nothing failed until
 * `cargo build --locked`. Run in the workspace, so its rust-toolchain.toml
 * chooses the toolchain.
 */
function writeLocks(workspaces, dry) {
  for (const ws of workspaces) {
    if (dry) continue;
    const dir = resolve(ROOT, ws.dir);
    try {
      execFileSync("cargo", ["metadata", "--format-version", "1", "--manifest-path", join(dir, "Cargo.toml")], {
        cwd: dir,
        stdio: ["ignore", "ignore", "inherit"],
      });
    } catch (error) {
      die(`could not re-resolve ${ws.lock}: ${error.message}`);
    }
  }
  return workspaces.map((ws) => ws.lock);
}

/**
 * Each input the rail lists: its ref's commit and its version, in its own table
 * only. The rail read them with a parser, so each literal replaced is one it
 * found there, and a file's comments, which a parse and stringify drops, stay.
 */
export function writeInputs(pins, commit, version, { dry = false, root = ROOT } = {}) {
  for (const { file, input, rev, version: from } of pins) {
    const abs = resolve(root, file);
    // lint-allow-rawparse: the write keeps the file's comments, and replaces only the literals the rail parsed.
    const lines = readFileSync(abs, "utf8").split("\n");
    const span = tableSlice(lines, `[inputs.${input}]`);
    if (!span) die(`${file}: could not locate the [inputs.${input}] table`);
    for (let i = span.start; i < span.end; i++) {
      lines[i] = lines[i].split(rev).join(commit).split(`"${from}"`).join(`"${version}"`);
    }
    if (!dry) writeFileSync(abs, lines.join("\n"));
  }
}

/** schema-bridge.lock.json: JSON, so a real round-trip is correct here. */
function writeGeneratorLock(tag, digests, dry, wasm = {}) {
  const abs = resolve(ROOT, "schema-bridge.lock.json");
  const lock = JSON.parse(readFileSync(abs, "utf8"));
  lock.version = tag;
  for (const fam of Object.keys(lock.binaries)) lock.binaries[fam] = digests[fam];
  for (const name of Object.keys(lock.wasm ?? {})) lock.wasm[name] = wasm[name];
  if (!dry) writeFileSync(abs, `${JSON.stringify(lock, null, 2)}\n`);
}

/**
 * Re-vendor the generated execution/v1 contract artifact.
 *
 * This is the step that cannot be a version string: the artifact is GENERATED
 * from LLO's schema by LLO's plugin, so bumping the pins without regenerating
 * leaves cloister validating against the previous contract while claiming the
 * new one: `callLloJson` checks each request it sends LLO and each reply against
 * the artifact (ADR-0063 §1). `llo-execution-contract.lock.json` records the
 * pair.
 *
 * The generator comes from the DIGEST-VERIFIED path, never a hand download.
 * The v0.15.0 re-vendor was first done with a binary fetched straight from the
 * release, which is the exact unverified input schema-bridge.lock.json exists
 * to refuse.
 */
function revendorArtifact(tag, commit, lloRoot, dry) {
  const plugin = sh("node", [resolve(ROOT, "gen/fetch-schema-bridge.mjs"),
                             "capnpc-schema-bridge-tooldefs"]);
  const tmp = mkdtempSync(join(tmpdir(), "llo-revendor-"));
  const specDir = join(tmp, "spec");
  mkdirSync(specDir, { recursive: true });
  // `git archive | tar -x` rather than a checkout: no working-tree mutation in
  // the LLO clone, which may be someone's active branch.
  execFileSync("sh", ["-c",
    `git -C ${JSON.stringify(lloRoot)} archive ${JSON.stringify(tag)} rs/ll-core/schema-spec | tar -x -C ${JSON.stringify(specDir)}`,
  ]);
  const specRoot = join(specDir, "rs/ll-core/schema-spec");
  const out = join(tmp, "out");
  mkdirSync(out, { recursive: true });
  sh("capnp", ["compile", `-o${plugin}:${out}`, "--src-prefix=.",
               "execution/v1/execution.capnp"], { cwd: specRoot });

  const generated = join(out, "execution.tools.json");
  if (!existsSync(generated)) die("capnp produced no execution.tools.json — check the plugin");
  const bytes = readFileSync(generated);
  const sha = sha256(bytes);

  const artifactPath = resolve(ROOT, "src/generated/llo-execution-tools.json");
  const unchanged = existsSync(artifactPath)
    && sha256(readFileSync(artifactPath)) === sha;

  if (!dry) {
    writeFileSync(artifactPath, bytes);
    const lp = resolve(ROOT, "llo-execution-contract.lock.json");
    const lock = JSON.parse(readFileSync(lp, "utf8"));
    lock.sourceCommit = commit;
    lock.sourceTag = tag;
    lock.sha256 = sha;
    writeFileSync(lp, `${JSON.stringify(lock, null, 2)}\n`);
  }
  return { sha, unchanged };
}

// ── Entry ────────────────────────────────────────────────────────────────────

function main(argv) {
  const dry = argv.includes("--dry-run");
  const tag = argv.find((a) => !a.startsWith("--"));
  if (!tag) die("usage: node gen/llo-bump.mjs <tag> [--dry-run]");

  const { root: lloRoot, why } = locateCheckout({ name: "ley-line-open", variable: "LLO_ROOT", env: process.env, repoRoot: ROOT });
  if (lloRoot === null) die(`${why}. The bump reads the release's files from one.`);

  const lock = JSON.parse(readFileSync(resolve(ROOT, "schema-bridge.lock.json"), "utf8"));
  const families = lockedFamilies(lock);
  const wasmNames = lockedWasm(lock);
  const version = tag.replace(/^v/, "");

  process.stdout.write(`llo-bump: ${tag}\n`);
  const commit = resolveCommit(tag, lloRoot);
  const release = requireRelease(tag, families, wasmNames);
  process.stdout.write(`  release OK — ${release.count} pinned assets present\n`);

  // The channel list is the RAIL's, imported. See the header.
  let channels;
  let pins;
  let inputs;
  try {
    channels = upstreamChannels();
    pins = collectLloPins();
    inputs = collectInputPins();
  } catch (error) {
    die(error.message);
  }
  process.stdout.write(`  ${channels.length} channel(s) from lint:upstream-pins\n`);

  const digests = generatorDigests(release.assets, families);
  const n = writeCargo(pins, commit, version, dry);
  const locks = writeLocks(lloWorkspaces(pins), dry);
  writeInputs(inputs, commit, version, { dry });
  writeGeneratorLock(tag, digests, dry, wasmDigests(release.assets, wasmNames));
  // Needs only the checkout, so it is never skipped. It refuses unless the
  // checkout is at the tag being bumped to.
  const vendored = vendorLloSpecs(lloRoot, { tag, commit, dry });

  process.stdout.write(
    `${dry ? "  DRY RUN — nothing written\n" : ""}` +
    `  cargo: ${n} manifest(s) @ ${commit.slice(0, 8)} / ${version}\n` +
    `  locks: ${dry ? "would re-resolve" : "re-resolved"} ${locks.join(", ")}\n` +
    `  inputs: ${inputs.map((pin) => pin.name).join(", ")} @ ${commit.slice(0, 8)} / ${version}\n` +
    `  generator: schema-bridge.lock.json @ ${tag}, ${families.length} famil(ies) + ${wasmNames.length} wasm module(s) re-digested\n` +
    `  spec fixtures: ${LLO_SPECS.length} spec(s) + leyline-net/v1 vectors, ${vendored.written.length ? `re-vendored ${vendored.written.length} file(s)` : "unchanged"}\n`,
  );
  // The artifact is generated, so it is part of the bump rather than a
  // follow-up. Skippable only because `capnp` is not everywhere.
  if (argv.includes("--skip-revendor")) {
    process.stdout.write("  artifact: SKIPPED (--skip-revendor)\n");
  } else {
    const { sha, unchanged } = revendorArtifact(tag, commit, lloRoot, dry);
    process.stdout.write(
      `  artifact: ${unchanged ? "unchanged" : "regenerated"} @ ${sha.slice(0, 16)}…\n`,
    );
  }

  if (!dry) {
    // Each cluster.toml written has a lock that is no longer its own, which the
    // renders below refuse until it is resolved again.
    const resolves = [...new Set(inputs.map((pin) => dirname(pin.file)))].map((dir) => `node bin/cloister.mjs cluster resolve --dir ${dir}`);
    process.stdout.write(
      `\n  Next: ${resolves.join("\n        ")}\n` +
      "        task cluster:emit cluster:ts recipes:generate\n" +
      "        then task lint && task rs:test\n",
    );
  }
  return 0;
}

if (startedAsScript(import.meta)) {
  process.exit(main(process.argv.slice(2)));
}
