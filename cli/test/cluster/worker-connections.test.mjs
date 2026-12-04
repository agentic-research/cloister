// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which env rows of a Worker's bundle are its service bindings, and which
// rows a binding cannot carry (ADR-0075 §14).
//
// Run with:
//   node --test cli/test/cluster/worker-connections.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { WORKER_CONNECTION_PROTOCOLS, workerConnections } from "../../lib/cluster/worker-connections.mjs";

/** A bundle; `worker` makes it a Worker in config.capnp. */
function bundle(name, { worker = "", env = [] } = {}) {
  return { name, workerdServiceName: worker, kind: { external: { image: `${name}:test`, args: [], env } } };
}

function connection(from, name, to, appProtocol = "art.http") {
  return { from, name, appProtocol, minStrength: "", targets: (Array.isArray(to) ? to : [to]).map((t, i) => ({ env: `env${i}`, bundle: t, port: "http" })) };
}

const GATEWAY_ROWS = [
  { name: "MACHE_MCP", connection: "mache-bundle" },
  { name: "NOTME", connection: "notme" },
];

function cluster(over = {}) {
  return {
    bundles: [
      bundle("cloister-router", { worker: "cloister", env: GATEWAY_ROWS }),
      bundle("mache"),
      bundle("notme-identity"),
    ],
    connections: [
      connection("cloister-router", "mache-bundle", "mache"),
      connection("cloister-router", "notme", "notme-identity"),
    ],
    ...over,
  };
}

test("each env row of a Worker's bundle is a binding of its name, to an external service of that name", () => {
  assert.deepEqual(workerConnections(cluster()), [
    { worker: "cloister", bundle: "cloister-router", name: "MACHE_MCP", connection: "mache-bundle", appProtocol: "art.http", service: "MACHE_MCP", external: true },
    { worker: "cloister", bundle: "cloister-router", name: "NOTME", connection: "notme", appProtocol: "art.http", service: "NOTME", external: true },
  ]);
});

test("a bundle that is not a Worker has none, whatever it reads", () => {
  const c = cluster();
  c.bundles.push(bundle("companion", { env: [{ name: "ROSARY_SOCKET", connection: "rosary" }] }));
  c.connections.push(connection("companion", "rosary", "mache"));
  assert.equal(workerConnections(c).length, 2);
});

test("a connection to a bundle inside the workerd is bound to its Worker, with no external service", () => {
  const c = cluster();
  c.bundles[2] = { ...bundle("notme-identity"), workerdServiceName: "notme" };
  const [, notme] = workerConnections(c);
  assert.equal(notme.service, "notme");
  assert.equal(notme.external, false);
});

test("a connection to a Worker and to another bundle is refused: the image's binding has one target", () => {
  const c = cluster();
  c.bundles[2] = { ...bundle("notme-identity"), workerdServiceName: "notme" };
  c.connections[1] = connection("cloister-router", "notme", ["notme-identity", "mache"]);
  assert.throws(() => workerConnections(c), /reads connection "notme" as "NOTME", which targets "notme-identity", "mache"; "notme-identity" runs inside the gateway's workerd\. The image's config is one for every env, so its binding has one target/);
});

test("a row a service binding cannot carry is refused, by name", () => {
  const withRow = (row) => cluster({ bundles: [bundle("cloister-router", { worker: "cloister", env: [row] }), bundle("mache"), bundle("notme-identity")] });
  const where = /bundle "cloister-router" \(the Worker "cloister" in config\.capnp\)/;

  assert.throws(() => workerConnections(withRow({ name: "MODE", value: "dev" })), /declares env row "MODE" bound to no connection\. A Worker reads only the bindings its config declares/);
  assert.throws(() => workerConnections(withRow({ name: "X", connection: "nowhere" })), /reads connection "nowhere" as "X", and declares no connection of that name/);
  assert.throws(() => workerConnections(withRow({ name: "MACHE-MCP", connection: "mache-bundle" })), /character "-" at 5 is not a letter, digit or underscore/);
  assert.throws(() => workerConnections(withRow({ name: "9LIVES", connection: "mache-bundle" })), /a name starts with a letter or underscore/);
  assert.throws(() => workerConnections(withRow({ name: "MACHE_MCP", connection: "mache-bundle", secret: "mache-url" })), /with its address kept in secret "mache-url"/);
  assert.throws(() => workerConnections(withRow({ name: "MACHE_MCP", connection: "mache-bundle", path: "/mcp" })), /with path "\/mcp" appended/);
  assert.throws(() => workerConnections(withRow({ name: "MODE", value: "dev" })), where);
});

test("only HTTP/1.1 protocols are carried", () => {
  assert.deepEqual([...WORKER_CONNECTION_PROTOCOLS], ["art.http", "art.mcp-jsonrpc"]);
  for (const appProtocol of ["art.http2", "art.grpc", "art.mysql"]) {
    const c = cluster();
    c.connections[0] = connection("cloister-router", "mache-bundle", "mache", appProtocol);
    assert.throws(() => workerConnections(c), new RegExp(`which speaks "${appProtocol.replace(".", "\\.")}"\\. A service binding carries HTTP/1\\.1 requests`));
  }
  const c = cluster();
  c.connections[0] = connection("cloister-router", "mache-bundle", "mache", "art.mcp-jsonrpc");
  assert.equal(workerConnections(c)[0].appProtocol, "art.mcp-jsonrpc");
});

test("one name is read once on a Worker", () => {
  const c = cluster();
  c.bundles.push(bundle("sidecar", { worker: "cloister", env: [{ name: "NOTME", connection: "notme" }] }));
  c.connections.push(connection("sidecar", "notme", "notme-identity"));
  assert.throws(() => workerConnections(c), /and bundle "cloister-router" reads "NOTME" on the same Worker: a binding has one name/);
});
