// SPDX-License-Identifier: AGPL-3.0-or-later
//
// gen/cluster-ts.mjs writes src/generated/cluster.ts, this repository's
// cluster.toml as a typed module (`task cluster:ts:check-drift`, in `task lint`).

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { OUTPUT, generate, render } from "../cluster-ts.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), "gen-cluster-ts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("src/generated/cluster.ts is what cluster.toml renders", async () => {
  assert.equal(await generate({ check: true }), false);
});

test("a missing or stale src/generated/cluster.ts is reported, --check writes nothing, and writing renews it", async (t) => {
  const root = scratch(t);
  writeFileSync(join(root, "cluster.toml"), readFileSync(join(ROOT, "cluster.toml"), "utf8"));

  assert.equal(await generate({ root, check: true }), true, "a missing file differs from the render");
  assert.equal(existsSync(join(root, OUTPUT)), false, "--check writes nothing");
  assert.equal(await generate({ root }), true);
  assert.equal(readFileSync(join(root, OUTPUT), "utf8"), await render(root));
  assert.equal(await generate({ root, check: true }), false);

  writeFileSync(join(root, OUTPUT), "export const cluster = {};\n");
  assert.equal(await generate({ root, check: true }), true, "a stale file differs from the render");
});

test("a cluster.toml the parser refuses is reported by its path, and nothing is written", async (t) => {
  const root = scratch(t);
  // A key the schema does not declare, which cloister's parser refuses.
  const declaration = parseToml(readFileSync(join(ROOT, "cluster.toml"), "utf8"));
  declaration.inputs = { ...declaration.inputs, probe: { ref: "x", urlBindingg: "TYPO" } };
  writeFileSync(join(root, "cluster.toml"), stringifyToml(declaration));
  await assert.rejects(generate({ root }), (error) => {
    assert.ok(error.message.startsWith(`${join(root, "cluster.toml")}: `), error.message);
    assert.match(error.message, /cluster\.toml declares "inputs\.probe\.urlBindingg", which the cluster\.toml schema does not define/);
    return true;
  });
  assert.equal(existsSync(join(root, OUTPUT)), false);
});
