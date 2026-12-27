// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What dev/compose-serves.mjs starts and asks, held to the declarations it is
// run on. The containers themselves run in CI's `compose-serves` job.

import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { WORK, declaredTools, withAuthority } from "../compose-serves.mjs";
import { readCompose } from "../../cli/lib/cluster/compose-file.mjs";
import { generateClusterArtifacts } from "../../cli/lib/cluster/generate.mjs";
import { editToml } from "../../cli/test/fixtures/parsed.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const HOST = "cloister-router";

/** A service's environment, by name. */
const environmentOf = ({ environment }) => Object.fromEntries(environment.map((row) => [row.slice(0, row.indexOf("=")), row.slice(row.indexOf("=") + 1)]));
const placedIn = (compose) => Object.keys(JSON.parse(environmentOf(compose.services[HOST]).CLOISTER_AUTHORITIES));

test("a tool is called of each upstream a bundle of this checkout's cluster runs, and each is one the declaration names", () => {
  const declaration = JSON.parse(readFileSync(join(ROOT, "gateway/gateway.json"), "utf8"));
  const named = declaredTools(declaration, placedIn(readCompose(readFileSync(join(ROOT, "cluster.compose.yaml"), "utf8"))));
  assert.deepEqual(Object.keys(WORK).sort(), [...named.keys()].sort());
  for (const [binding, tools] of named) {
    for (const [name] of WORK[binding]) assert.ok(tools.includes(name), `${binding} declares ${name}`);
  }
});

test("the cluster with the script's authority in notme's place is one `cluster generate` takes, and its gateway is given the authority's key", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "compose-serves-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(join(ROOT, "cluster.lock.toml"), join(dir, "cluster.lock.toml"));
  const key = Buffer.alloc(32, 7).toString("base64");
  const bundle = JSON.stringify({ keys: { a: "b" } });
  writeFileSync(join(dir, "cluster.toml"), editToml(readFileSync(join(ROOT, "cluster.toml"), "utf8"), (document) => withAuthority(document, HOST, { key, bundle })));
  await generateClusterArtifacts({ root: dir, env: {}, warn: () => {} });
  const { services } = readCompose(readFileSync(join(dir, "cluster.compose.yaml"), "utf8"));
  assert.equal(environmentOf(services[HOST]).INTERLACE_ROOT_PUBKEY, key);
  assert.equal(environmentOf(services["notme-identity"]).CA_BUNDLE, bundle);
  assert.match(services["notme-identity"].image, /\/python@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(services["notme-identity"].command.slice(0, 2), ["python3", "-c"]);
});
