// SPDX-License-Identifier: AGPL-3.0-or-later
//
// No package is installed at a version that an advisory names, once a release
// has the fix.
//
// Most such packages come with another, so no line of package.json names them,
// and the lockfile is what says which version an install has. Where the one
// that brings it asks for exactly a version without the fix, an override in
// pnpm-workspace.yaml replaces that. Once the one that asked has moved on, the
// override replaces nothing and says something that is no longer so. Four of
// five had come to that when workerd moved (ADR-0001, amended 2027-01-01), so
// each is held to what the installed packages ask for.
//
// Nothing here asks which advisories there are, which takes the network:
// Dependabot does, and a row of FIXED goes with the change that answers one.
//
// Run with:
//   node --test lint/test/dependency-security.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import semver from "semver";

import { projectLockfile, resolvedVersions } from "../lib/pnpm-lock.mjs";

const MANIFEST = join(resolve(dirname(fileURLToPath(import.meta.url)), "../.."), "package.json");

/** Each package an advisory has named: the first version with every fix, and the latest advisory it fixes. */
const FIXED = {
  esbuild: ["0.28.1", "GHSA-g7r4-m6w7-qqqr"],
  postcss: ["8.5.23", "GHSA-fxqj-rqcc-2cmp"],
  sharp: ["0.35.5", "GHSA-wq5f-xc86-pv6w"],
  undici: ["7.30.1", "GHSA-4w7w-5xrc-9h26"],
  ws: ["8.23.4", "GHSA-8862-65x6-997w"],
  zod: ["4.6.6", "GHSA-mrhx-c7xc-m3w5"],
};

test("the lockfile resolves each package an advisory has named at a version with the fix", () => {
  const lock = projectLockfile();
  const resolved = Object.keys(FIXED).map((name) => [name, resolvedVersions(lock, name)]);
  assert.deepEqual(resolved.filter(([, versions]) => versions.length === 0), [], "FIXED has a row for a package that is no longer installed");
  const named = resolved.flatMap(([name, versions]) => versions.filter((version) => semver.lt(version, FIXED[name][0])).map((version) => `${name}@${version}: ${FIXED[name][1]}`));
  assert.deepEqual(named, []);
});

/** What `manifest`'s package asks for, and each installed package it brings: [name, range] pairs. */
function askedFor(manifest) {
  const asked = new Map();
  const read = (path) => {
    if (asked.has(path)) return;
    const { dependencies, devDependencies, optionalDependencies } = JSON.parse(readFileSync(path, "utf8"));
    // A package's devDependencies are installed for the root alone.
    const named = { ...dependencies, ...optionalDependencies, ...(path === manifest && devDependencies) };
    asked.set(path, Object.entries(named));
    for (const name of Object.keys(named)) {
      const found = installed(name, path);
      if (found !== undefined) read(found);
    }
  };
  read(manifest);
  return [...asked.values()].flat();
}

/** The manifest of the package `name` that the one at `from` is given, or undefined where this platform has none. */
function installed(name, from) {
  try {
    return realpathSync(findPackageJSON(name, pathToFileURL(from)));
  } catch (error) {
    if (error.code === "ERR_MODULE_NOT_FOUND") return undefined;
    throw error;
  }
}

/** The overrides among `keys`, each `<name>@<the versions it replaces>`, that replace nothing any package in `asked` asks for. */
function unneeded(keys, asked) {
  return keys.filter((key) => {
    const at = key.indexOf("@", 1);
    const [name, replaced] = [key.slice(0, at), key.slice(at + 1)];
    return !asked.some(([dependency, range]) => dependency === name && semver.subset(range, replaced));
  });
}

test("an override stays while an installed package asks for nothing but what it replaces, and no longer", () => {
  const asked = askedFor(MANIFEST);
  assert.ok(asked.some(([name]) => name === "workerd"), "the packages that wrangler brings were not read");
  assert.deepEqual(unneeded(Object.keys(projectLockfile().overrides ?? {}), asked), []);

  // A range that a later release is in resolves to that one by itself.
  const asking = [["ws", "^8.18.0"], ["other", "8.23.1"], ["@scope/held", "1.0.0"]];
  const keys = ["ws@>=8.0.0 <8.23.4", "@scope/held@<1.0.1"];
  assert.deepEqual(unneeded(keys, asking), ["ws@>=8.0.0 <8.23.4"]);
  assert.deepEqual(unneeded(keys, [...asking, ["ws", "8.23.1"]]), []);
});

test("the development toolchain resolves one Miniflare generation", () => {
  // The project's document, parsed. This used to cut the text at the first
  // `snapshots:`, which is the end of the document that pins pnpm once the
  // lockfile has one, and holds no Miniflare at all.
  const versions = resolvedVersions(projectLockfile(), "miniflare");
  assert.equal(versions.length, 1, `expected one Miniflare package, found: ${versions.join(", ") || "none"}`);
});
