// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Node is stated once: `engines.node` in package.json, the releases this
// repository runs on.
//
// It said `>=22`, and the bootstrap install compared the major with 22 by
// hand. The locked dependencies declared less: mermaid, its parser and
// commander `>=22.12.0`, vite `^20.19.0 || >=22.12.0`, vitest
// `^20.0.0 || ^22.0.0 || >=24.0.0`, and @napi-rs/lzma-linux-x64-gnu, which
// rollup lists as an optional dependency, `^22.20 || ^24.12 || >=25`. pnpm
// only warned when it installed one on a Node it does not declare, so Node
// 22.0 to 22.19, and any 23, passed every check the repository had.
//
// What runs is held by pnpm: pnpm-workspace.yaml sets `engineStrict`, so an
// install on a Node the range does not admit is refused, and so is an install
// of a locked dependency that declares it does not run on that Node (an
// optional one is left out). Every install this repository makes is pnpm's:
// CI's, the install image's, the image recipe's and a developer's. The
// workflows and the install image choose a Node and state no range of their
// own; pnpm refuses one outside this one.
//
// pnpm checks only the Node it runs on. These tests hold the rest:
//
//   - the range is one pnpm reads: the pnpm this repository pins
//     (`pinnedPnpm`), with the pnpm-workspace.yaml it installs with, refuses
//     an install on a release below the range and runs one on its lowest
//     release. Both are run here;
//   - every locked package that installs on a platform package.json names
//     (its `os` and `cpu`) runs, as it declares, on every Node the range
//     admits. An optional one is counted too: on a Node it does not declare,
//     pnpm leaves it out, and the tree is not the one the lockfile records.
//     package.json names no libc, so a package for any libc is counted.
//
// Run with:
//   node --test lint/test/node-range.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import semver from "semver";

import { pinnedPnpm } from "../lib/pinned-pnpm.mjs";
import { projectLockfile } from "../lib/pnpm-lock.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MANIFEST = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
const RANGE = MANIFEST.engines?.node;

/**
 * Ranges read as pnpm reads them: a prerelease of Node is in a range its
 * release is in. pnpm runs an install on 26.0.0-rc.1 under `>=25.0.0`, which
 * a range read without prereleases does not admit.
 */
const AS_PNPM_READS = { includePrerelease: true };

/**
 * Whether a package that names `wanted` platforms (its `os` or its `cpu`)
 * installs on at least one of `ours`. The rule is npm's and pnpm's: a name
 * admits that platform, `!name` refuses it, a list of refusals alone admits
 * every other platform, and npm reads `any` as every platform.
 */
function installsOnOneOf(ours, wanted) {
  if (wanted === undefined) return true;
  const list = typeof wanted === "string" ? [wanted] : wanted;
  if (list.length === 1 && list[0] === "any") return true;
  const refused = list.filter((name) => name.startsWith("!")).map((name) => name.slice(1));
  const named = list.filter((name) => !name.startsWith("!"));
  return ours.some(
    (platform) => !refused.includes(platform) && (named.length === 0 || named.includes(platform)),
  );
}

/**
 * A release before `version`, where it last moved: one patch less, else the
 * minor before it, else the major before it. pnpm takes an exact version of
 * the usual size, and refuses 22.19.9007199254740991 as not one.
 */
function releaseBefore(version) {
  const { major, minor, patch } = semver.parse(version);
  if (patch > 0) return `${major}.${minor}.${patch - 1}`;
  if (minor > 0) return `${major}.${minor - 1}.0`;
  return `${major - 1}.0.0`;
}

test("package.json states Node's range as a range, and the platforms it runs on", () => {
  assert.equal(typeof RANGE, "string", "package.json states engines.node");
  assert.notEqual(semver.validRange(RANGE, AS_PNPM_READS), null, `engines.node is a range: ${RANGE}`);
  for (const field of ["os", "cpu"]) {
    const value = MANIFEST[field];
    assert.ok(
      Array.isArray(value) && value.length > 0 && value.every((name) => /^[a-z0-9]+$/.test(name)),
      `package.json names the ${field} values this repository runs on, each a platform, not a refusal: ${JSON.stringify(value)}`,
    );
  }
});

test("pnpm refuses an install below the range and runs one at its lowest release", () => {
  const lowest = semver.minVersion(RANGE, AS_PNPM_READS).version;
  const below = releaseBefore(lowest);
  assert.ok(!semver.satisfies(below, RANGE, AS_PNPM_READS), `${below} is outside ${RANGE}`);

  // A project of no dependencies, with the range package.json states and the
  // settings this repository installs with, installed by the pnpm it pins.
  // `--no-frozen-lockfile`: in CI, pnpm's default is a frozen install, which
  // this project, with no lockfile, could not make. CI=true: no update check.
  const pnpm = pinnedPnpm(REPO);
  const dir = mkdtempSync(join(tmpdir(), "node-range-"));
  try {
    writeFileSync(
      join(dir, "package.json"),
      `${JSON.stringify({ name: "node-range", private: true, engines: { node: RANGE } }, null, 2)}\n`,
    );
    copyFileSync(join(REPO, "pnpm-workspace.yaml"), join(dir, "pnpm-workspace.yaml"));
    const install = (node) =>
      spawnSync(pnpm.file, [...pnpm.args, "install", "--no-frozen-lockfile", `--config.node-version=${node}`], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, CI: "true" },
      });

    const refused = install(below);
    assert.equal(refused.error, undefined, `pnpm runs: ${refused.error?.message}`);
    assert.notEqual(refused.status, 0, `pnpm installed on Node ${below}, outside ${RANGE}`);
    assert.match(
      `${refused.stdout}${refused.stderr}`,
      /ERR_PNPM_UNSUPPORTED_ENGINE/,
      `pnpm refused Node ${below} for its engines:\n${refused.stdout}${refused.stderr}`,
    );

    const ran = install(lowest);
    assert.equal(ran.status, 0, `pnpm runs an install on Node ${lowest}:\n${ran.stdout}${ran.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every locked package runs, as it declares, on every Node the range admits", () => {
  const lock = projectLockfile(join(REPO, "pnpm-lock.yaml"));
  const counted = [];
  const outside = [];
  for (const [id, entry] of Object.entries(lock.packages ?? {})) {
    const declared = entry?.engines?.node;
    if (declared === undefined) continue;
    if (!installsOnOneOf(MANIFEST.os, entry.os) || !installsOnOneOf(MANIFEST.cpu, entry.cpu)) continue;
    counted.push(id);
    const platform = ["os", "cpu", "libc"]
      .filter((field) => entry[field] !== undefined)
      .map((field) => `${field} ${[entry[field]].flat().join(",")}`)
      .join(", ");
    const where = platform === "" ? "" : ` (${platform})`;
    if (semver.validRange(declared, AS_PNPM_READS) === null) {
      outside.push(`${id}${where}: engines.node ${JSON.stringify(declared)} is not a range`);
    } else if (!semver.subset(RANGE, declared, AS_PNPM_READS)) {
      outside.push(`${id}${where}: node ${declared}`);
    }
  }
  assert.ok(counted.length > 0, "no locked package declares engines.node: the reader is broken, not the tree");
  assert.deepEqual(
    outside,
    [],
    `package.json's engines.node, ${RANGE}, admits a Node that these locked packages do not declare they run on:\n` +
      outside.map((line) => `  ${line}\n`).join("") +
      "Narrow the range to what they declare, or move off the package.",
  );
});
