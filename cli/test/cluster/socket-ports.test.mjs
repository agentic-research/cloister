// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A port served on a unix socket (ADR-0075 §9, §11): what cluster.toml may
// declare, how compose lowers a connection to one, and what the graph says
// holds it.
//
// Run with:
//   node --import tsx --test cli/test/cluster/socket-ports.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { emitCompose } from "../../lib/cluster/emit-compose.mjs";
import { clusterGraph } from "../../lib/cluster/graph.mjs";
import { lowerChannelGrants } from "../../lib/cluster/connections.mjs";
import { socketPlan } from "../../lib/cluster/socket-dirs.mjs";

const IMAGE = `example.test/hold@sha256:${"0".repeat(64)}`;
const PROTO = "x-cloister-rpc";
const SOCK = "/run/t/store/s.sock";

const rows = (table, fields) => `\n[[${table}]]\n${Object.entries(fields).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join("\n")}\n`;
const portRow = (fields) => rows("bundles.ports", { appProtocol: PROTO, expose: "cluster", ...fields });
const envRow = (fields) => rows("bundles.external.env", fields);

/**
 * One bundle. `top` is written on the bundle's own table, `external` on
 * [bundles.external], `after` (ports, placements) after its env rows.
 */
function bundle(name, { top = {}, external = {}, env = "", after = "" } = {}) {
  const kv = (o) => Object.entries(o).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join("\n");
  return `
[[bundles]]
name = "${name}"
kind = "external"
tier = "cluster"
${kv(top)}

[bundles.external]
image = "${IMAGE}"
${kv(external)}
${env}${after}`;
}

function connectionRows({ from = "api", name = "store", to = "store", port = "rpc", minStrength = "", env = "compose" } = {}) {
  return rows("connections", { from, name, appProtocol: PROTO, ...(minStrength ? { minStrength } : {}) }) + rows("connections.targets", { env, bundle: to, port });
}

/**
 * store serves `rpc` on a unix socket; api has a connection to it, read
 * through STORE_SOCK; other is idle. Each part can be replaced.
 */
function fixture({ store = {}, api = {}, other = {}, connections = connectionRows(), tail = "" } = {}) {
  return `
[metadata]
name = "socket-ports"
version = "0.0.1"

[storage]
${bundle("store", { after: portRow({ name: "rpc", socket: SOCK }), ...store })}
${bundle("api", { env: envRow({ name: "STORE_SOCK", connection: "store" }), ...api })}
${bundle("other", other)}
${connections}${tail}`;
}

const serviceBlock = (yaml, service) => new RegExp(`^  ${service}:\\n((?:    .*\\n|\\n)*)`, "m").exec(yaml)?.[1] ?? "";
const listOf = (yaml, service, key) => new RegExp(`^    ${key}:\\n((?:      - .*\\n)*)`, "m").exec(serviceBlock(yaml, service))?.[1].trim().split("\n").map((l) => l.replace(/^\s*- /, "")) ?? [];

// ── What cluster.toml may declare ────────────────────────────────────────

test("a port may name a unix socket in place of a number", async () => {
  const c = await parseTomlToCluster(fixture());
  const [rpc] = c.bundles.find((b) => b.name === "store").ports;
  assert.equal(rpc.socket, SOCK);
  assert.equal(rpc.port, 0);
});

test("a socket port survives cluster-to-toml and back", async () => {
  const c = await parseTomlToCluster(fixture());
  const again = await parseTomlToCluster(clusterToToml(c));
  assert.deepEqual(again.bundles.find((b) => b.name === "store").ports, c.bundles.find((b) => b.name === "store").ports);
  assert.deepEqual(again.connections, c.connections);
});

const SECOND = (fields) => ({ store: { after: portRow({ name: "rpc", socket: SOCK }) + portRow(fields) } });
const refusals = [
  ["a port that is both a number and a socket", { store: { after: portRow({ name: "rpc", port: 7000, socket: SOCK }) } }, /bundle "store" port "rpc" sets both port 7000 and socket "\/run\/t\/store\/s\.sock": a port is a TCP number or a unix socket, exactly one of the two/],
  ["a relative socket path", { store: { after: portRow({ name: "rpc", socket: "run/s.sock" }) } }, /port "rpc": socket "run\/s\.sock" is not an absolute path/],
  ["a socket directly under /", { store: { after: portRow({ name: "rpc", socket: "/s.sock" }) } }, /port "rpc": socket "\/s\.sock" is directly under \//],
  ["a socket in a directory compose cannot mount", { store: { after: portRow({ name: "rpc", socket: "/run/a b/s.sock" }) } }, /port "rpc": socket "\/run\/a b\/s\.sock" is in a directory with a character a compose mount line cannot carry/],
  ["one socket declared by two ports", SECOND({ name: "rpc2", socket: "/run/t//store/s.sock" }), /bundle "store" declares socket "\/run\/t\/store\/s\.sock" twice \("rpc" and "rpc2"\)/],
  ["a port with neither a number nor a socket", SECOND({ name: "admin" }), /port "admin": port must be 1-65535 \(got 0\), unless the port is a unix socket, named in socket/],
  ["a socket port exposed edge", { store: { after: portRow({ name: "rpc", socket: SOCK, expose: "edge" }) } }, /port "rpc": expose "edge" publishes a TCP number on the host's loopback, and a unix socket has none/],
  ["a microvm bundle that exposes a socket port", { store: { external: { executionMode: "microvm" }, after: portRow({ name: "rpc", socket: SOCK }) } }, /bundle "store" exposes port "rpc", a unix socket, and is placed "microvm" \(implicitly: .*\)\. Only compose carries a socket: confinement\/v1 §6 presents a guest's TCP port/],
  [
    "a bundle placed kubernetes in another env that exposes a socket port",
    { store: { after: portRow({ name: "rpc", socket: SOCK }) + rows("bundles.placements", { env: "compose", kind: "compose" }) + rows("bundles.placements", { env: "prod", kind: "kubernetes", manifest: "store.yaml" }) } },
    /bundle "store" exposes port "rpc", a unix socket, and is placed "kubernetes" for env "prod"\. Only compose carries a socket: a "kubernetes" placement runs the bundle as a workload of its own/,
  ],
  [
    "a placement row that renumbers a socket port",
    { store: { after: portRow({ name: "rpc", socket: SOCK }) + rows("bundles.placements", { env: "prod", kind: "kubernetes", manifest: "store.yaml" }) + rows("bundles.placements.ports", { name: "rpc", port: 7000 }) } },
    /bundle "store" placement env "prod": port "rpc" is a unix socket, which is not dialled on a number, and a "kubernetes" placement does not carry one/,
  ],
  ["a connection from a microvm bundle to a socket port", { api: { external: { executionMode: "microvm" } } }, /connection "store" \(from "api"\) env "compose": port "store\.rpc" is a unix socket, which only compose carries, and "api" is placed "microvm" for env "compose"/],
  ["a path appended to a socket's address", { api: { env: envRow({ name: "STORE_SOCK", connection: "store", path: "/v1" }) } }, /appends path "\/v1" to connection "store", whose target in env "compose" is the unix socket "store\.rpc"/],
];

for (const [label, parts, pattern] of refusals) {
  test(`toml-to-cluster refuses by name: ${label}`, async () => {
    await assert.rejects(parseTomlToCluster(fixture(parts)), pattern);
  });
}

test("a socket port nothing reaches (expose none) is a declaration only, on any bundle", async () => {
  const toml = fixture({ store: { external: { executionMode: "microvm" }, after: portRow({ name: "rpc", socket: SOCK, expose: "none" }) }, api: { env: "" }, connections: "" });
  const c = await parseTomlToCluster(toml);
  assert.equal(c.bundles.find((b) => b.name === "store").ports[0].socket, SOCK);
});

// ── How compose lowers it ────────────────────────────────────────────────

test("a connection to a socket port mounts its directory into the two ends and no one else, and the env row is the path", async () => {
  const yaml = emitCompose(await parseTomlToCluster(fixture({ connections: connectionRows({ minStrength: "capability" }) })));
  assert.deepEqual(listOf(yaml, "store", "volumes"), ["uds-run-t-store:/run/t/store"]);
  assert.deepEqual(listOf(yaml, "api", "volumes"), ["uds-run-t-store:/run/t/store"]);
  assert.deepEqual(listOf(yaml, "other", "volumes"), []);
  assert.deepEqual(listOf(yaml, "api", "environment"), [`"STORE_SOCK=${SOCK}"`]);
  // A socket is reached through the filesystem: no network joins the two.
  assert.deepEqual(listOf(yaml, "api", "networks"), ["solo-api"]);
  assert.deepEqual(listOf(yaml, "store", "networks"), ["solo-store"]);
});

test("minStrength capability is refused when another bundle mounts the socket's directory, and names it", async () => {
  const other = { external: { ipcSocket: "/run/t/store/o.sock" } };
  await assert.rejects(
    (async () => emitCompose(await parseTomlToCluster(fixture({ other, connections: connectionRows({ minStrength: "capability" }) }))))(),
    /connection "store" \(api → store\) for env "compose": minStrength "capability" is not met\. "other" also mounts \/run\/t\/store, with no wire or connection to \/run\/t\/store\/s\.sock, which makes the edge's strength "none"/,
  );
  // Asking for nothing, the same cluster is written.
  assert.deepEqual(listOf(emitCompose(await parseTomlToCluster(fixture({ other }))), "other", "volumes"), ["uds-run-t-store:/run/t/store"]);
});

test("a socket port at the ipcSocket path is that listener: one bind, one directory, reached by a wire and a connection alike", async () => {
  const wire = rows("wires", { binding: "STORE_WIRE", from: "api", to: "store", transport: "uds" });
  const c = await parseTomlToCluster(fixture({ store: { external: { ipcSocket: SOCK }, after: portRow({ name: "rpc", socket: SOCK }) }, tail: wire }));
  assert.deepEqual(socketPlan(c).binds.map((b) => [b.service, b.path]), [["store", SOCK]]);
  const yaml = emitCompose(c);
  assert.deepEqual(listOf(yaml, "store", "volumes"), ["uds-run-t-store:/run/t/store"]);
  assert.deepEqual(listOf(yaml, "api", "environment"), [`"STORE_WIRE=${SOCK}"`, `"STORE_SOCK=${SOCK}"`]);
});

test("one socket is bound by one bundle, whichever field declares it", async () => {
  const c = await parseTomlToCluster(fixture({ other: { external: { ipcSocket: SOCK } } }));
  assert.throws(() => socketPlan(c), /bundles "store" and "other" both bind \/run\/t\/store\/s\.sock\. A socket is bound by one bundle/);
  assert.throws(() => emitCompose(c), /both bind/);
});

/** store as one container per tenant, alice and bob, by a dispatch route on a wire's binding. */
function perTenant(storeExternal = {}) {
  const tail = rows("wires", { binding: "T_STORE", from: "api", to: "store", transport: "uds" }) +
    rows("routes", { kind: "tenantDispatch", path: "/" }) +
    rows("routes.tenantDispatch.tenants", { binding: "T_STORE", matchValue: "alice.example", mode: "sni", name: "alice" }) +
    rows("routes.tenantDispatch.tenants", { binding: "T_STORE", matchValue: "bob.example", mode: "sni", name: "bob" });
  return { store: { top: { perTenant: true }, external: storeExternal, after: portRow({ name: "rpc", socket: SOCK }) }, tail };
}

test("a connection to a perTenant bundle's socket port names no tenant, and is refused by that reason", async () => {
  const c = await parseTomlToCluster(fixture(perTenant()));
  assert.deepEqual(socketPlan(c).binds.map((b) => b.path), ["/run/t/store/alice/s.sock", "/run/t/store/bob/s.sock"]);
  assert.throws(() => emitCompose(c), /connection "store" \(api → store\) for env "compose" cannot be addressed: "store" runs as one container per tenant, each binding a socket of its own, and a connection names no tenant/);
});

test("a perTenant bundle binds one socket: each tenant's container is handed one path", async () => {
  const c = await parseTomlToCluster(fixture({ ...perTenant({ ipcSocket: "/run/t/store/a.sock" }), connections: "", api: { env: "" } }));
  assert.throws(() => socketPlan(c), /bundle "store" runs one container per tenant and binds 2 sockets \(ipcSocket, port "rpc" socket\)\. Each tenant's container is handed one path to bind, TENANT_SOCKET/);
});

test("the emitter refuses a path on a socket's env row even when handed a cluster no parser checked", async () => {
  const c = await parseTomlToCluster(fixture());
  c.bundles.find((b) => b.name === "api").kind.external.env[0].path = "/v1";
  assert.throws(() => emitCompose(c), /bundle "api" env "STORE_SOCK" appends path "\/v1" to connection "store", whose target is the unix socket \/run\/t\/store\/s\.sock/);
});

// ── What the graph says holds it ─────────────────────────────────────────

test("the graph holds a connection to a socket port by who mounts its directory", async () => {
  const edgeOf = (graph) => graph.edges.find((e) => e.declaredAs === "connection" && e.name === "store");
  const held = edgeOf(clusterGraph(await parseTomlToCluster(fixture()), "compose"));
  assert.equal(held.strength, "capability");
  assert.match(held.carrier, /port "rpc", socket \/run\/t\/store\/s\.sock$/);
  assert.match(held.why, /\/run\/t\/store is mounted only into "store" and its declared caller "api"/);

  const shared = edgeOf(clusterGraph(await parseTomlToCluster(fixture({ other: { external: { ipcSocket: "/run/t/store/o.sock" } } })), "compose"));
  assert.equal(shared.strength, "none");
  assert.match(shared.why, /"other" also mounts \/run\/t\/store .* with no wire or connection to this socket, and can open it/);
});

// ── The microVM lowering refuses one, should a cluster reach it unchecked ──

const vm = (name, ports = [], placements = []) => ({ name, kind: "external", executionMode: "microvm", ports, placements, perTenant: false });
const socketPort = { name: "rpc", port: 0, socket: SOCK, appProtocol: PROTO, expose: "cluster" };

test("lowerChannelGrants refuses to present a socket port as a guest's TCP port", () => {
  assert.throws(
    () => lowerChannelGrants([vm("vm", [socketPort])], [], { bundle: "vm", env: "local", channelDir: "/tmp/ch" }),
    /bundle "vm" port "rpc" is a unix socket: confinement\/v1 §6 presents a guest's TCP port, and has no grant for a socket inside the guest/,
  );
});

test("lowerChannelGrants refuses a connection to a socket port", () => {
  const db = { ...vm("db", [socketPort]), executionMode: "", placements: [{ env: "local", kind: "kubernetes", manifest: "db.yaml", ports: [], name: "", sharesNetworkOf: "" }] };
  const conn = { from: "app", name: "db", appProtocol: PROTO, minStrength: "", targets: [{ env: "local", bundle: "db", port: "rpc" }] };
  assert.throws(
    () => lowerChannelGrants([vm("app"), db], [conn], { bundle: "app", env: "local", channelDir: "/tmp/ch" }),
    /connection "db" \(from "app"\) reaches "db\.rpc", a unix socket, which only compose carries/,
  );
});
