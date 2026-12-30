// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bundle that runs once per tenant, over HTTP (ADR-0075 §20). Each instance
// is reached at its own name, by the connection that names its tenant, on a
// network of the two alone, and dials on a network of its own.

import { test } from "node:test";
import assert from "node:assert/strict";

import { readCompose } from "../../lib/cluster/compose-file.mjs";
import { emitCompose } from "../../lib/cluster/emit-compose.mjs";
import { GATEWAY_ARGS, GATEWAY_WORKER } from "../../lib/cluster/gateway-host.mjs";
import { clusterGraph } from "../../lib/cluster/graph.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";

const bundle = (name, { more = "", external = "", env = [], port = "" } = {}) => `
[[bundles]]
name = "${name}"
kind = "external"
tier = "cluster"
${more}

[bundles.external]
image = "${name}:1"
${external}
${env.map(([variable, connection]) => `
[[bundles.external.env]]
name = "${variable}"
connection = "${connection}"
`).join("")}${port === "" ? "" : `
[[bundles.ports]]
name = "http"
port = ${port}
appProtocol = "art.http"
expose = "cluster"
`}`;

const connection = (from, name, to) => `
[[connections]]
from = "${from}"
name = "${name}"
appProtocol = "art.http"

[[connections.targets]]
env = "compose"
bundle = "${to}"
port = "http"
`;

/** A relay runs the image of the bundle that runs the gateway's Worker (ADR-0091). */
const GATEWAY = bundle("gateway", { more: `workerdServiceName = "${GATEWAY_WORKER}"`, external: `args = ${JSON.stringify(GATEWAY_ARGS)}\nstate = "gateway"` });

/**
 * `api` reaches `store`, which runs once per tenant, by a connection for each
 * tenant, or by one for all of them (`shared`). `dials` has `store` reach
 * `db`, `loopback` has it serve its port on loopback alone, and `beside` is the
 * name of one more bundle.
 */
const cluster = (tenants, { shared = false, dials = false, loopback = false, beside = "" } = {}) => {
  const wires = shared ? [0] : tenants.map((_, i) => i);
  return parseTomlToCluster(`
[metadata]
name = "tenant-networks"
version = "0.0.1"
${bundle("api", { env: wires.map((i) => [`T_${i}`, `t-${i}`]) })}
${bundle("store", {
    more: "perTenant = true",
    external: loopback ? 'args = ["--http", "${CLOISTER_ADDR_http}"]' : "",
    env: dials ? [["DB_URL", "db"]] : [],
    port: `8080${loopback ? "\nloopbackOnly = true" : ""}`,
  })}
${loopback ? GATEWAY : ""}
${beside === "" ? "" : bundle(beside)}
${dials ? bundle("db", { port: "5000" }) + connection("store", "db", "db") : ""}
${wires.map((i) => connection("api", `t-${i}`, "store")).join("")}
[[routes]]
kind = "tenantDispatch"
path = "/"
${tenants.map((name, i) => `
[[routes.tenantDispatch.tenants]]
name = "${name}"
mode = "sni"
matchValue = "tenant-${i}.example"
binding = "T_${shared ? 0 : i}"
`).join("")}`);
};

const compose = (declared) => readCompose(emitCompose(declared)).services;
/** The networks each service with one of its own is on. */
const networks = (services) => Object.fromEntries(Object.entries(services).filter(([, { networks: on }]) => on).map(([name, { networks: on }]) => [name, Array.isArray(on) ? on : Object.keys(on)]));
const edges = (declared) => Object.fromEntries(clusterGraph(declared, "compose").edges.map(({ name, strength, why }) => [name, [strength, why.split(", and no container")[0]]]));

test("a connection over HTTP reaches the tenant it names, at its instance's own name, on a network of the two alone", async () => {
  const declared = await cluster(["alice", "bob"]);
  const services = compose(declared);
  assert.deepEqual(services.api.environment, ["T_0=http://store-alice:8080", "T_1=http://store-bob:8080"]);
  assert.deepEqual(networks(services), {
    api: ["between.api.store-alice", "between.api.store-bob"],
    "store-alice": ["between.api.store-alice"],
    "store-bob": ["between.api.store-bob"],
  });
  assert.deepEqual(edges(declared), {
    "t-0": ["capability", 'only "api" and "store-alice" are on network between.api.store-alice'],
    "t-1": ["capability", 'only "api" and "store-bob" are on network between.api.store-bob'],
  });
});

test("each instance dials on a network of its own, so the bundle they all reach joins none to another", async () => {
  const declared = await cluster(["alice", "bob"], { dials: true });
  const services = compose(declared);
  for (const tenant of ["alice", "bob"]) assert.ok(services[`store-${tenant}`].environment.includes("DB_URL=http://db:5000"), tenant);
  assert.deepEqual(networks(services), {
    api: ["between.api.store-alice", "between.api.store-bob"],
    "store-alice": ["between.api.store-alice", "between.store-alice.db"],
    "store-bob": ["between.api.store-bob", "between.store-bob.db"],
    db: ["between.store-alice.db", "between.store-bob.db"],
  });
  const { strength, why } = clusterGraph(declared, "compose").edges.find(({ name }) => name === "db");
  assert.equal(strength, "capability");
  assert.equal(
    why,
    'only "store-alice" and "db" are on network between.store-alice.db, only "store-bob" and "db" are on network between.store-bob.db, ' +
      "and no container is on a shared one, so a bundle with no connection has no route to the port. " +
      `Each network joins its two both ways: "db" can reach "store-alice"'s and "store-bob"'s ports too`,
  );
});

test("an instance that serves its port on loopback alone has a relay of its own, on its networks by its name (ADR-0091)", async () => {
  const declared = await cluster(["alice", "bob"], { loopback: true });
  const services = compose(declared);
  for (const tenant of ["alice", "bob"]) {
    assert.equal(services[`store-${tenant}`].network_mode, `service:store-${tenant}.http`);
    assert.deepEqual(services[`store-${tenant}`].command, ["--http", "127.0.0.1:8081"]);
    assert.deepEqual(services[`store-${tenant}.http`].networks, { [`between.api.store-${tenant}`]: { aliases: [`store-${tenant}`] } });
  }
  const { edges: [edge] } = clusterGraph(declared, "compose");
  assert.equal(edge.strength, "capability");
  assert.ok(edge.why.endsWith('. "store-alice" serves the port on loopback alone, and a relay in its network namespace presents it (ADR-0091)'), edge.why);
});

test("two bundles that would run one service are refused, each named, since the name is the host its peers dial", async () => {
  // The bundle beside `store` has the name of its instance for alice.
  const declared = await cluster(["alice", "bob"], { beside: "store-alice" });
  const refusal = new Error('bundles "store" and "store-alice" would both run the compose service "store-alice": a perTenant bundle runs one called <bundle>-<tenant> for each tenant. Rename a bundle or the tenant (ADR-0075 §20)');
  assert.throws(() => emitCompose(declared), refusal);
  assert.throws(() => clusterGraph(declared, "compose"), refusal);
});

for (const [label, tenants, options, reason] of [
  ["a tenant whose name is no host's", ["Acme"], {}, `tenant "Acme"'s instance is reached by its name, and "store-Acme" contains "A" (allowed: a-z, 0-9, hyphen), so it names no host`],
  ["a tenant whose name is too long for one", ["a".repeat(58)], {}, `tenant "${"a".repeat(58)}"'s instance is reached by its name, and "store-${"a".repeat(58)}" is 64 characters (at most 63), so it names no host`],
  ["two tenants behind one connection", ["alice", "bob"], { shared: true }, '"store" runs as one instance per tenant, and connection "t-0" names no one tenant: its env row "T_0" is the binding of 2 tenantDispatch rows (alice, bob). Give each tenant a binding of its own'],
]) {
  test(`${label}: the connection is unaddressed, and the compose file is refused with the reason`, async () => {
    const declared = await cluster(tenants, options);
    assert.throws(() => emitCompose(declared), new Error(`emit-compose: connection "t-0" (api → store) for env "compose" cannot be addressed: ${reason}`));
    assert.deepEqual(clusterGraph(declared, "compose").edges.map(({ strength, why }) => [strength, why]), [["none", `${reason}, so compose cannot carry it`]]);
  });
}
