// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What starts a gateway from a cluster directory asks first whether the files
// of gateway/ it serves are what the directory's cluster.toml renders now
// (ADR-0090 §4, amended 2026-12-31): `gatewayDrift` of both, where workerd
// serves the gateway, and `declarationDrift` of the declaration alone, where
// `wrangler dev` does. Each launcher's own test shows that it asks.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { gatewayHost } from "../../lib/cluster/gateway-host.mjs";
import { declarationDrift, gatewayDrift } from "../../lib/cluster/generate.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { clusterDirectories } from "../../../lint/lib/clusters.mjs";
import { taskGraph } from "../../../lint/lib/taskfiles.mjs";
import { FROM_TOML, clusterCopy, servedEdit, staleConfig, staleDeclaration, unservedEdit } from "../fixtures/cluster-copy.mjs";
import { bundleIn, named } from "../fixtures/parsed.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** What each says of `dir`: the declaration's sentence, or null, and one for each file of gateway/. */
const said = async (dir) => [await declarationDrift(dir), (await gatewayDrift(dir)).stale];
const CURRENT = [null, []];

test("the gateway/ of each cluster directory this repository ships is what its cluster.toml renders", async () => {
  const directories = clusterDirectories(ROOT);
  assert.ok(directories.length > 1, "this repository's own and each recipe's");
  for (const name of directories) assert.deepEqual([name, ...(await said(join(ROOT, name)))], [name, ...CURRENT]);
});

test("an edit the declaration states makes it stale until it is generated again, and one no file of gateway/ states makes none stale", async (t) => {
  const { dir, edit, generate } = await clusterCopy(t);
  edit(unservedEdit);
  assert.deepEqual(await said(dir), CURRENT);
  edit(servedEdit);
  // config.capnp embeds the declaration by its file's name, so its text is as it was.
  assert.deepEqual(await said(dir), [staleDeclaration(dir), [staleDeclaration(dir)]]);
  await generate();
  assert.deepEqual(await said(dir), CURRENT);
});

test("an edit the workerd config alone states makes that file stale, which wrangler does not serve", async (t) => {
  const { dir, edit } = await clusterCopy(t);
  const { name } = gatewayHost(await parseTomlToCluster(readFileSync(join(dir, "cluster.toml"), "utf8")));
  edit((doc) => { named(bundleIn(doc, name).ports, "mcp", "ports").port = 8999; });
  assert.deepEqual(await said(dir), [null, [staleConfig(dir)]]);
});

test("a file of gateway/ that is not there is as stale as another", async (t) => {
  const { dir } = await clusterCopy(t);
  rmSync(join(dir, "gateway"), { recursive: true });
  assert.deepEqual(await said(dir), [staleDeclaration(dir), [staleDeclaration(dir), staleConfig(dir)]]);
});

test("a cluster no bundle of which runs the gateway renders no workerd config, so one that is there is refused; with no lock, cluster.toml alone is what renders", async (t) => {
  const { dir, generate } = await clusterCopy(t);
  rmSync(join(dir, "gateway"), { recursive: true });
  rmSync(join(dir, "cluster.lock.toml"));
  writeFileSync(join(dir, "cluster.toml"), '[metadata]\nname = "shop"\nversion = "0.1.0"\n');
  assert.deepEqual(await said(dir), [staleDeclaration(dir, FROM_TOML), [staleDeclaration(dir, FROM_TOML)]]);
  await generate();
  assert.deepEqual(await said(dir), CURRENT);
  writeFileSync(join(dir, "gateway/config.capnp"), "# of a cluster that ran one\n");
  assert.deepEqual(await said(dir), [null, [
    "gateway/config.capnp is not rendered by cluster.toml, which declares no bundle that runs the gateway. " +
      `\`cloister cluster generate --dir ${dir}\` removes it (ADR-0090)`,
  ]]);
});

test("a cluster.toml that cannot be rendered is refused in the words generate refuses it with: unread, of another lock, or one the gateway would refuse", async (t) => {
  for (const [edited, why] of [
    [({ dir }) => writeFileSync(join(dir, "cluster.toml"), "[metadata\n"), /cluster\.toml: TOML parse error: /],
    [({ edit }) => edit((doc) => { delete doc.inputs[Object.keys(doc.inputs)[0]]; }), /cluster\.lock\.toml is not the lock of its cluster\.toml:\n/],
    [({ edit }) => edit((doc) => { doc.routes.push({ ...doc.routes[0] }); }), /cluster\.toml: /],
  ]) {
    const copy = await clusterCopy(t);
    edited(copy);
    const refusal = await copy.generate().then(() => assert.fail("generate writes it"), (error) => error.message);
    assert.match(refusal, why);
    assert.deepEqual([await declarationDrift(copy.dir), await gatewayDrift(copy.dir)], [refusal, { stale: [refusal], notes: [], served: null }]);
  }
});

test("this repository's tasks that start a gateway beside its bundles, or run its image alone, render gateway/ first", () => {
  const tasks = taskGraph(ROOT);
  for (const name of ["cluster:up", "cluster:dev", "image:run"]) {
    assert.ok(tasks.get(name).deps.includes("cluster:toml"), name);
  }
});

test("beside what is stale, it gives what generate tells an operator the cluster lacks", async (t) => {
  const { dir, edit, generate } = await clusterCopy(t);
  const { notes } = await generate();
  assert.ok(notes.length > 0, "this repository's cluster lacks nothing, so nothing is compared");
  edit(servedEdit);
  const drift = await gatewayDrift(dir);
  assert.deepEqual([drift.stale, drift.notes], [[staleDeclaration(dir)], notes]);
});

test("what the gateway serves has one digest, which an edit that either file of gateway/ states changes, and no other (ADR-0090 §4)", async (t) => {
  const { dir, edit } = await clusterCopy(t);
  const { name } = gatewayHost(await parseTomlToCluster(readFileSync(join(dir, "cluster.toml"), "utf8")));
  const digestAfter = async (change) => {
    edit(change);
    const { served } = await gatewayDrift(dir);
    assert.equal(served.bundle, name);
    assert.match(served.digest, /^sha256:[0-9a-f]{64}$/);
    return served.digest;
  };
  const first = await digestAfter(() => {});
  assert.equal(await digestAfter(unservedEdit), first);
  const declared = await digestAfter(servedEdit);
  const configured = await digestAfter((doc) => { named(bundleIn(doc, name).ports, "mcp", "ports").port = 8999; });
  assert.equal(new Set([first, declared, configured]).size, 3);

  writeFileSync(join(dir, "cluster.toml"), '[metadata]\nname = "shop"\nversion = "0.1.0"\n');
  rmSync(join(dir, "cluster.lock.toml"));
  assert.equal((await gatewayDrift(dir)).served, null, "no bundle of this cluster runs the gateway");
});
