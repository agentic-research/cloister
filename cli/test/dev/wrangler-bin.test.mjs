// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The wrangler a directory runs (cli/lib/dev/wrangler-bin.mjs): the package in
// the nearest node_modules at the directory or above it, as Node looks for a
// package imported there, and the script its manifest names as the `wrangler`
// command.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { wranglerBin } from "../../lib/dev/wrangler-bin.mjs";

/** This checkout, whose wrangler the image's build and every run's gateway run. */
const REPO = fileURLToPath(new URL("../../..", import.meta.url));

/**
 * A filesystem of the test's own: the manifests `files` holds, by path.
 *
 * @param {Record<string, object>} files
 */
function filesystem(files) {
  /** @type {string[]} */
  const asked = [];
  return {
    asked,
    io: {
      existsSync: (/** @type {string} */ path) => { asked.push(path); return Object.hasOwn(files, path); },
      readFileSync: (/** @type {string} */ path) => JSON.stringify(files[path]),
    },
  };
}

test("the checkout's wrangler is the package Node resolves there, run by the script its manifest names as wrangler", () => {
  // Node's resolver gives the package's real path; pnpm links it into
  // node_modules, which is where it is looked for.
  const manifestPath = createRequire(join(REPO, "package.json")).resolve("wrangler/package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const found = wranglerBin(REPO);
  assert.equal(found.bin, join(REPO, "node_modules", "wrangler", manifest.bin.wrangler));
  assert.equal(realpathSync(found.bin), resolve(dirname(manifestPath), manifest.bin.wrangler));
  assert.equal(found.version, manifest.version);
  // The version package.json names, which the image's build runs too.
  const pinned = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).devDependencies.wrangler;
  assert.equal(found.version, pinned);
});

test("a package installed above the directory is found, as Node finds one, in the nearest node_modules", (t) => {
  const tree = realpathSync(mkdtempSync(join(tmpdir(), "wrangler-bin-")));
  t.after(() => rmSync(tree, { recursive: true, force: true }));
  const manifestDir = join(tree, "project", "node_modules", "wrangler");
  mkdirSync(join(manifestDir, "bin"), { recursive: true });
  writeFileSync(join(manifestDir, "package.json"), JSON.stringify({ name: "wrangler", version: "0.0.0-fixture", bin: { wrangler: "./bin/wrangler.js" } }));
  writeFileSync(join(manifestDir, "bin", "wrangler.js"), "// a fixture: never run\n");
  const worker = join(tree, "project", "workers", "fixture");
  mkdirSync(worker, { recursive: true });
  assert.deepEqual(wranglerBin(worker), { bin: join(manifestDir, "bin", "wrangler.js"), version: "0.0.0-fixture" });
  assert.equal(
    createRequire(join(worker, "index.js")).resolve("wrangler/package.json"),
    join(manifestDir, "package.json"),
    "where Node's resolver finds it",
  );
});

test("each directory from the one asked up to the root is looked in, but none inside a node_modules, as NODE_MODULES_PATHS lists them", () => {
  const { asked, io } = filesystem({});
  assert.equal(wranglerBin("/a/node_modules/b/c", io), null);
  assert.deepEqual(asked, [
    "/a/node_modules/b/c/node_modules/wrangler/package.json",
    "/a/node_modules/b/node_modules/wrangler/package.json",
    "/a/node_modules/wrangler/package.json",
    "/node_modules/wrangler/package.json",
  ]);
});

test("the nearest one wins, and a relative directory is read from the working directory", () => {
  const { io } = filesystem({
    "/a/b/node_modules/wrangler/package.json": { version: "2.0.0-fixture", bin: { wrangler: "bin/near.js" } },
    "/a/node_modules/wrangler/package.json": { version: "1.0.0-fixture", bin: { wrangler: "bin/far.js" } },
  });
  assert.deepEqual(wranglerBin("/a/b/c", io), { bin: "/a/b/node_modules/wrangler/bin/near.js", version: "2.0.0-fixture" });
  const { asked, io: empty } = filesystem({});
  wranglerBin("relative", empty);
  assert.equal(asked[0], join(resolve("relative"), "node_modules", "wrangler", "package.json"));
});

test("a manifest's bin may be the one command's script, as npm reads a string", () => {
  const { io } = filesystem({ "/p/node_modules/wrangler/package.json": { version: "0.0.0-fixture", bin: "./cli.js" } });
  assert.deepEqual(wranglerBin("/p", io), { bin: "/p/node_modules/wrangler/cli.js", version: "0.0.0-fixture" });
});

for (const [what, bin] of [["names no bin", undefined], ["names other commands only", { other: "./other.js" }], ["names an empty one", { wrangler: "" }]]) {
  test(`a package whose manifest ${what} is refused, naming the manifest`, () => {
    const { io } = filesystem({ "/p/node_modules/wrangler/package.json": { version: "0.0.0-fixture", ...(bin === undefined ? {} : { bin }) } });
    assert.throws(() => wranglerBin("/p", io), {
      name: "Error",
      message: '/p/node_modules/wrangler/package.json names no wrangler command: its "bin" has no "wrangler"',
    });
  });
}
