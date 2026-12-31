// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What dev/compose-serves.mjs starts and asks, held to the declarations it is
// run on. The containers themselves run in CI's `compose-serves` job.

import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { WORK, askedOf, declaredTools, heldEdges, madeAnewWith, withAuthority } from "../compose-serves.mjs";
import { COMPOSE_RUNTIMES } from "../../cli/commands/cluster.mjs";
import { listRecipes } from "../../cli/commands/init.mjs";
import { readCluster } from "../../cli/lib/cluster/cluster-directory.mjs";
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

test("each edge of this checkout's cluster is held, and is dialled where its target answers, from the namespaces the compose file gives its ends", async () => {
  const edges = heldEdges(await readCluster(ROOT));
  assert.deepEqual(edges, [
    { name: `${HOST} → llo (llo-bundle)`, connection: "llo-bundle", kind: "network", to: "llo", callers: [HOST], holder: "llo", address: "llo:8384" },
    { name: `${HOST} → mache (mache-bundle)`, connection: "mache-bundle", kind: "network", to: "mache", callers: [HOST], holder: "mache.mcp", address: "mache:7532" },
    { name: `${HOST} → rosary (rosary-bundle)`, connection: "rosary-bundle", kind: "network", to: "rosary", callers: [HOST], holder: "rosary", address: "rosary:8383" },
    { name: `${HOST} → notme-identity (notme)`, connection: "notme", kind: "network", to: "notme-identity", callers: [HOST], holder: "notme-identity", address: "notme-identity:8788" },
  ]);
  const { services } = readCompose(readFileSync(join(ROOT, "cluster.compose.yaml"), "utf8"));
  for (const { callers, holder } of edges) for (const service of [...callers, holder]) assert.equal(services[service].network_mode, undefined, `${service} holds a namespace of its own`);
  // Every service is in one the script joins, its own or the one it names.
  for (const [name, { network_mode: joins }] of Object.entries(services)) {
    if (joins !== undefined) assert.equal(services[joins.slice("service:".length)].network_mode, undefined, `${name} joins ${joins}`);
  }
  // An edge the graph does not hold is no claim to try.
  const hold = heldEdges(await readCluster(join(ROOT, "test/e2e/compose-hold")));
  const fixture = hold.map(({ name, kind }) => [name, kind]);
  assert.ok(fixture.some(([name, kind]) => name === "caller → listener (listener-sock)" && kind === "socket"));
  assert.ok(!fixture.some(([name]) => name.startsWith("caller → shared-a ")));
  // An end that runs once per tenant is its instances, each in a namespace of
  // its own: the one the connection names, and every one that dials.
  assert.deepEqual(hold.filter(({ name }) => /\bcell\b/.test(name)).map(({ name, callers, holder, address }) => [name, callers, holder, address]), [
    ["caller → cell (c-carol)", ["caller"], "cell-carol", "cell-carol:18083"],
    ["caller → cell (c-dave)", ["caller"], "cell-dave", "cell-dave:18083"],
    ["cell → inner (inner-url)", ["cell-carol", "cell-dave"], "inner", "inner:18081"],
  ]);
});

test("what keeps the network namespace or the address of a container that is made anew is made anew with it, and nothing else of this checkout's cluster (ADR-0091 §3, ADR-0075 §23)", () => {
  const { services } = readCompose(readFileSync(join(ROOT, "cluster.compose.yaml"), "utf8"));
  const with_ = (...names) => madeAnewWith(names, services);
  assert.deepEqual(with_(), []);
  assert.deepEqual(with_(HOST), [HOST]);
  assert.deepEqual(with_("rosary"), [HOST, "rosary"]);
  assert.deepEqual(with_("mache"), ["mache"], "the gateway dials its relay");
  assert.deepEqual(with_("mache.mcp"), [HOST, "mache", "mache.mcp"]);
  // However many are between.
  assert.deepEqual(madeAnewWith(["db"], { gw: { depends_on: ["api.http"] }, api: { network_mode: "service:api.http" }, "api.http": { depends_on: ["db"] }, db: {}, web: {} }), ["api", "api.http", "db", "gw"]);
});

test("the script runs a recipe, or none, on the engine named before it, or on docker", () => {
  const asked = (...argv) => {
    const { engine: { bin }, recipe } = askedOf(argv);
    return [bin, recipe];
  };
  assert.deepEqual([asked(), asked("agent-cluster"), asked("podman"), asked("podman", "agent-cluster"), asked("docker", "rosary-dev")], [
    ["docker", undefined], ["docker", "agent-cluster"], ["podman", undefined], ["podman", "agent-cluster"], ["docker", "rosary-dev"],
  ]);
});

test("CI starts this repository's cluster on each engine `cluster up` runs a compose of, and a scaffold of each recipe whose lock pins images", () => {
  const { steps } = parse(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8")).jobs["compose-serves"];
  const started = steps.flatMap(({ run = "" }) => run.split("\n")).filter((line) => line.startsWith("task smoke:compose-serves"));
  const pinned = listRecipes(join(ROOT, "recipes")).filter((name) => existsSync(join(ROOT, "recipes", name, "cluster.lock.toml")));
  const others = COMPOSE_RUNTIMES.map(({ bin }) => bin).filter((bin) => bin !== "docker");
  assert.ok(pinned.length > 0 && others.length > 0);
  assert.deepEqual(started, ["task smoke:compose-serves", ...[...pinned, ...others].map((name) => `task smoke:compose-serves -- ${name}`)]);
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
