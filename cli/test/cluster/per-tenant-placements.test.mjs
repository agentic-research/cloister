// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bundle that runs once per tenant is placed only where each tenant is
// given an instance of its own (ADR-0078 §6). Compose writes a service per
// tenant (`tenantInstances`); every other placement runs a bundle once and is
// refused when cluster.toml is parsed, by name. So is a bundle no tenant
// reaches, which compose would run once too. A launch plan starts one
// instance, so `runtime plan` refuses the bundle as well.

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { buildLaunchPlan } from "../../commands/runtime-plan.mjs";
import { PLACEMENT_KINDS, TENANT_PLACEMENTS } from "../../lib/cluster/connections.mjs";
import { editToml } from "../fixtures/parsed.mjs";
import { TENANT_PORT, dispatcherTo, tenantRoute, withTenant } from "../fixtures/tenants.mjs";

/** A bundle, with a placement row for each [env, kind] pair in `rows`. */
const bundle = ({ perTenant = true, mode = "", rows = [] } = {}) => `
[[bundles]]
name = "store"
kind = "external"
tier = "cluster"
perTenant = ${perTenant}

[bundles.external]
image = "store:1"
${mode === "" ? "" : `executionMode = "${mode}"\nentryPoint = "/usr/bin/store"`}
${mode === "process" ? 'executionModeRationale = "a fixture"' : ""}
${rows.map(([env, kind]) => `\n[[bundles.placements]]\nenv = "${env}"\nkind = "${kind}"\n`).join("")}${TENANT_PORT}`;

/** Another bundle, which runs once, at the port a tenant's requests reach one at. */
const OTHER = `
[[bundles]]
name = "other"
kind = "external"
tier = "cluster"

[bundles.external]
image = "other:1"
${TENANT_PORT}`;

/** The bundle, and the tenant alice, who reaches it. */
const served = (declared) => `${bundle(declared)}${withTenant("store")}`;

const toml = (body) => `
[metadata]
name = "tenant-fixture"
version = "0.0.1"
${body}
`;

const refusal = (runs) =>
  `bundle "store" is perTenant, and ${runs}, so every tenant would reach one instance. ` +
  `Only "compose" runs a bundle once per tenant (ADR-0078 §6)`;

// Every placement kind but compose runs a bundle once, so a new kind is held
// too: it is refused until it is listed as giving each tenant an instance.
const ONCE = PLACEMENT_KINDS.filter((kind) => !TENANT_PLACEMENTS.includes(kind));

test("compose is the one placement that gives each tenant an instance of its own", () => {
  assert.deepEqual(TENANT_PLACEMENTS, ["compose"]);
  assert.deepEqual(ONCE, ["microvm", "kubernetes", "knative", "cloudRun"]);
});

test("a perTenant bundle placed where it runs once is refused, naming the placement and its env", async () => {
  for (const kind of ONCE) {
    const placed = bundle({ mode: kind === "microvm" ? "microvm" : "", rows: [["compose", "compose"], ["prod", kind]] });
    await assert.rejects(parseTomlToCluster(toml(placed)), {
      message: refusal(`its "${kind}" placement for env "prod" runs it once`),
    });
  }
});

test("it is refused for that where the connections of two tenants reach it there, which are two edges only where each has an instance", async () => {
  const there = { env: "prod", kind: "kubernetes" };
  const reached = editToml(toml(served({ rows: [["prod", "kubernetes"]] })), (doc) => {
    doc.bundles[1].placements = [there];
    const [alice] = doc.connections;
    alice.targets[0].env = "prod";
    doc.connections.push({ ...alice, name: "bob" });
  });
  await assert.rejects(parseTomlToCluster(reached), { message: refusal('its "kubernetes" placement for env "prod" runs it once') });
});

test("the microvm placement executionMode gives a bundle with no placement row is refused too", async () => {
  await assert.rejects(parseTomlToCluster(toml(bundle({ mode: "microvm" }))), {
    message: refusal(`executionMode = "microvm" with no placement row places it "microvm" in every env, which runs it once`),
  });
});

test("compose places a perTenant bundle, by a row or with none; a bundle not perTenant is placed anywhere", async () => {
  for (const body of [
    served({ rows: [["compose", "compose"]] }),
    served({ mode: "microvm", rows: [["compose", "compose"]] }),
    served(),
    served({ mode: "process" }),
    ...ONCE.map((kind) => bundle({ perTenant: false, mode: kind === "microvm" ? "microvm" : "", rows: [["prod", kind]] })),
    bundle({ perTenant: false, mode: "microvm" }),
  ]) {
    const cluster = await parseTomlToCluster(toml(body));
    assert.equal(cluster.bundles[0].name, "store");
  }
});

test("a perTenant bundle no tenant reaches is refused, with what it has of a tenant's way to it", async () => {
  const unreached = (row, dispatched) =>
    'bundle "store" is perTenant, and no tenant reaches it in env "compose", so it would run as one instance. ' +
    "A tenant reaches it when its tenantDispatch row's binding names an env row bound to a connection to the bundle: " +
    `${row}, and ${dispatched}. Give the bundle a tenant, or remove perTenant (ADR-0078 §6)`;
  for (const [declared, message] of [
    ["", unreached("no such env row is declared", "there is no tenantDispatch row")],
    [tenantRoute(), unreached("no such env row is declared", "the tenantDispatch rows name T_ALICE")],
    [dispatcherTo("store"), unreached("such env rows are T_ALICE", "there is no tenantDispatch row")],
    [`${dispatcherTo("store")}${tenantRoute("T_BOB")}`, unreached("such env rows are T_ALICE", "the tenantDispatch rows name T_BOB")],
    [`${OTHER}${dispatcherTo("other")}${tenantRoute()}`, unreached("no such env row is declared", "the tenantDispatch rows name T_ALICE")],
  ]) {
    for (const placed of [bundle(), bundle({ rows: [["compose", "compose"]] })]) {
      await assert.rejects(parseTomlToCluster(toml(`${placed}${declared}`)), { message });
    }
    // One that is not perTenant runs once, and needs no tenant.
    await parseTomlToCluster(toml(`${bundle({ perTenant: false })}${declared}`));
  }
});

test("a launch plan refuses a perTenant bundle, whatever places it: it starts one instance", async () => {
  for (const body of [
    served({ mode: "microvm", rows: [["compose", "compose"]] }),
    served({ mode: "process" }),
  ]) {
    const cluster = await parseTomlToCluster(toml(body));
    assert.throws(() => buildLaunchPlan(cluster, {}, { bundle: "store" }), {
      message: refusal("a launch plan runs it once"),
    });
  }
  // A bundle that is not perTenant is not refused for it: its plan goes on
  // to the lock, and is refused there for this fixture's empty one.
  const shared = await parseTomlToCluster(toml(bundle({ perTenant: false, mode: "microvm" })));
  assert.throws(
    () => buildLaunchPlan(shared, {}, { bundle: "store" }),
    /^Error: bundle "store" runs image store:1, a local build: .* cluster\.lock\.toml records no build of it/,
  );
});
