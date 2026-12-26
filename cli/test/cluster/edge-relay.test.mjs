// SPDX-License-Identifier: AGPL-3.0-or-later
//
// expose = "edge" for microvm placements (cloister-991e65, ADR-0069 §1):
// cli/lib/cluster/edge-relay.mjs, with real sockets — a fake bind socket that
// echoes bytes stands in for the guest service.

import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, createServer } from "node:net";
import { rmSync } from "node:fs";
import { join } from "node:path";

import { EDGE_HOST, describeEdge, edgePorts, isEdge, openEdgeListeners } from "../../lib/cluster/edge-relay.mjs";
import { makeChannelDir } from "../../lib/cluster/up.mjs";
import { freePort } from "./free-ports.mjs";

// A bundle as the parser returns it: placed microvm in every environment, or
// as its placement rows say.
const guest = (name, ports, placements = []) => ({ name, kind: { external: { executionMode: "microvm" } }, ports, placements });
const cluster = (ports) => ({ bundles: [guest("dolt", ports), guest("orders", [])] });
const port = (name, number, expose) => ({ name, port: number, appProtocol: "art.mysql", expose });

test("only expose = \"edge\" is published on the host: cluster and none are not", () => {
  assert.equal(isEdge({ expose: "edge" }), true);
  for (const expose of ["cluster", "none", ""]) assert.equal(isEdge({ expose }), false, expose);
  const edges = edgePorts(
    cluster([port("mysql", 3306, "edge"), port("admin", 3307, "cluster"), port("metrics", 9090, "none"), port("x", 9091, "")]),
    ["dolt", "orders"],
    "/c",
    "dev",
  );
  assert.deepEqual(edges, [{ bundle: "dolt", name: "mysql", port: 3306, appProtocol: "art.mysql", socketPath: "/c/dolt.mysql.sock" }]);
  assert.equal(describeEdge(edges[0]), "edge: 127.0.0.1:3306 → dolt.mysql (art.mysql)");
  // A bundle `up` does not start publishes nothing.
  assert.deepEqual(edgePorts(cluster([port("mysql", 3306, "edge")]), ["orders"], "/c", "dev"), []);
});

test("an edge port is published at the hostPort its placement row names, and relayed to its own socket (ADR-0069 §2)", () => {
  const c = { bundles: [guest("dolt", [port("mysql", 3306, "edge")], [
    { env: "dev", kind: "microvm", ports: [{ name: "mysql", hostPort: 13306 }] },
    { env: "prod", kind: "kubernetes", manifest: "dolt.yaml" },
  ])] };
  const edges = edgePorts(c, ["dolt"], "/c", "dev");
  assert.deepEqual(edges, [{ bundle: "dolt", name: "mysql", port: 13306, appProtocol: "art.mysql", socketPath: "/c/dolt.mysql.sock" }]);
  assert.equal(describeEdge(edges[0]), "edge: 127.0.0.1:13306 → dolt.mysql (art.mysql)");
  // Where the bundle is not placed on this host, nothing is published.
  assert.deepEqual(edgePorts(c, ["dolt"], "/c", "prod"), []);
  assert.deepEqual(edgePorts(c, ["dolt"], "/c", "elsewhere"), []);
});

test("two bundle ports on one host port are refused by name", () => {
  const c = { bundles: [
    guest("a", [port("p", 7000, "edge")]),
    guest("b", [port("q", 7000, "edge")]),
  ] };
  assert.throws(() => edgePorts(c, ["a", "b"], "/c", "dev"), /env "dev": host port 127\.0\.0\.1:7000 is wanted by both a\.p and b\.q \(expose = "edge"\)/);
  // A hostPort that moves one port onto another's number is refused the same way.
  const moved = { bundles: [
    guest("a", [port("p", 7000, "edge")]),
    guest("b", [port("q", 7001, "edge")], [{ env: "dev", kind: "microvm", ports: [{ name: "q", hostPort: 7000 }] }]),
  ] };
  assert.throws(() => edgePorts(moved, ["a", "b"], "/c", "dev"), /host port 127\.0\.0\.1:7000 is wanted by both a\.p and b\.q/);
});

/**
 * The error publishing `edges` is refused with. Edges that are published are
 * closed before the test fails, so a listener left open holds up no run.
 */
async function refusedWith(edges, deps = {}) {
  let listeners;
  try {
    listeners = await openEdgeListeners(edges, { errLog: () => {}, ...deps });
  } catch (error) {
    return error;
  }
  await Promise.all(listeners.map((listener) => listener.close()));
  return assert.fail("every edge port was published");
}

test("a busy host port is refused by name, and nothing stays bound", async (t) => {
  const holder = createServer();
  await new Promise((r) => holder.listen({ host: EDGE_HOST, port: 0 }, r));
  t.after(() => holder.close());
  const busy = holder.address().port;
  // Taken while the holder holds `busy`, so the two differ.
  const free = await freePort(EDGE_HOST);
  const edges = [
    { bundle: "orders", name: "grpc", port: free, appProtocol: "art.grpc", socketPath: "/nowhere" },
    { bundle: "dolt", name: "mysql", port: busy, appProtocol: "art.mysql", socketPath: "/nowhere" },
  ];
  assert.match(
    (await refusedWith(edges)).message,
    new RegExp(`host port 127\\.0\\.0\\.1:${busy} is already in use, and bundle "dolt" port "mysql" \\(expose = "edge"\\) publishes on it\\. Nothing was started\\.`),
  );
  // The listener that DID bind first was closed again.
  const again = createServer();
  await new Promise((resolve, reject) => { again.once("error", reject); again.listen({ host: EDGE_HOST, port: free }, resolve); });
  await new Promise((r) => again.close(r));
});

// On macOS a loopback bind succeeds while the same user listens on a wildcard
// address (SO_REUSEADDR), which silently took the port from that holder.
for (const [label, host] of [
  ["Node's default address", undefined],
  ["0.0.0.0", "0.0.0.0"],
  ["::", "::"],
]) {
  test(`a port held on ${label} is refused by name, nothing stays bound, and the holder keeps it`, async (t) => {
    const holder = createServer((c) => c.end("held"));
    const bound = await new Promise((resolve) => {
      holder.once("error", (e) => resolve(e));
      holder.listen({ host, port: 0 }, () => resolve(null));
    });
    if (bound) {
      t.skip(`cannot bind ${label} on this host: ${bound.code}`);
      return;
    }
    t.after(() => holder.close());
    const held = holder.address().port;
    const free = await freePort(EDGE_HOST);
    const edges = [
      { bundle: "orders", name: "grpc", port: free, appProtocol: "art.grpc", socketPath: "/nowhere" },
      { bundle: "dolt", name: "mysql", port: held, appProtocol: "art.mysql", socketPath: "/nowhere" },
    ];
    assert.match(
      (await refusedWith(edges)).message,
      // At the loopback address on Linux, where a wildcard listener holds it
      // too, and at the wildcard one on macOS, where it does not.
      new RegExp(`host port (127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::\\]):${held} is already in use, and bundle "dolt" port "mysql" \\(expose = "edge"\\) publishes on it\\. Nothing was started\\.`),
    );
    // The listener that bound first was released; the holder still serves.
    const again = createServer();
    await new Promise((resolve, reject) => { again.once("error", reject); again.listen({ host: EDGE_HOST, port: free }, resolve); });
    await new Promise((r) => again.close(r));
    assert.equal(await exchange(held, ""), "held", "the holder still serves its port");
  });
}

/** A `createServer` of a machine that answers the binds `refuses` gives a code for with it, and makes any other. */
const refusing = (refuses) => (onConnection) => {
  const server = createServer(onConnection);
  const listen = server.listen.bind(server);
  server.listen = (options, bound) => {
    const code = refuses(options);
    if (code === undefined) return listen(options, bound);
    queueMicrotask(() => server.emit("error", Object.assign(new Error(`listen ${code}: ${options.host}:${options.port}`), { code })));
    return server;
  };
  return server;
};

test("a port held at a wildcard address alone, as macOS lets one be, is refused by name before the loopback bind that would take it", async () => {
  const port = await freePort(EDGE_HOST);
  for (const [host, at] of [["0.0.0.0", `0.0.0.0:${port}`], ["::", `[::]:${port}`]]) {
    const { message } = await refusedWith(
      [{ bundle: "dolt", name: "mysql", port, appProtocol: "art.mysql", socketPath: "/nowhere" }],
      { createServer: refusing((options) => (options.host === host ? "EADDRINUSE" : undefined)) },
    );
    assert.ok(message.startsWith(`host port ${at} is already in use, and bundle "dolt" port "mysql" (expose = "edge") publishes on it. Nothing was started.`), message);
  }
});

test("an edge port whose bind is refused for another reason is refused by name, with why, and nothing stays bound", async () => {
  const free = await freePort(EDGE_HOST);
  const { message } = await refusedWith([
    { bundle: "orders", name: "grpc", port: free, appProtocol: "art.grpc", socketPath: "/nowhere" },
    { bundle: "web", name: "http", port: 80, appProtocol: "art.http", socketPath: "/nowhere" },
  ], { createServer: refusing(({ port }) => (port === 80 ? "EACCES" : undefined)) });
  assert.equal(message, "could not publish edge: 127.0.0.1:80 → web.http (art.http): could not tell whether port 80 is free: listen EACCES: 127.0.0.1:80");
  const again = createServer();
  await new Promise((resolve, reject) => { again.once("error", reject); again.listen({ host: EDGE_HOST, port: free }, resolve); });
  await new Promise((r) => again.close(r));
});

test("listeners bind loopback only, relay bytes after activation, and free the port on close", async (t) => {
  // The directory `cluster up` gives a bundle's sockets, short enough for
  // sun_path however deep the temp directory is.
  const dir = makeChannelDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = join(dir, "dolt.mysql.sock");
  const echo = createServer((c) => c.pipe(c));
  await new Promise((r) => echo.listen({ path: socketPath }, r));
  t.after(() => echo.close());
  const p = await freePort(EDGE_HOST);
  const [l] = await openEdgeListeners([{ bundle: "dolt", name: "mysql", port: p, appProtocol: "art.mysql", socketPath }], { errLog: () => {} });
  try {
    assert.equal(l.address().address, "127.0.0.1", "never 0.0.0.0");

    // Before activation (bundle not bound yet): the connection is closed, no bytes.
    const early = await exchange(p, "early");
    assert.equal(early, "");

    l.activate();
    assert.equal(await exchange(p, "hello over tcp"), "hello over tcp");
  } finally {
    await l.close();
  }
  await assert.rejects(exchange(p, "x"), /ECONNREFUSED/, "nothing listens after close");
});

test("a relay whose bind socket is gone closes the client, and says why", async () => {
  const p = await freePort(EDGE_HOST);
  const errors = [];
  const [l] = await openEdgeListeners([{ bundle: "dolt", name: "mysql", port: p, appProtocol: "art.mysql", socketPath: "/nonexistent/dolt.mysql.sock" }], { errLog: (m) => errors.push(m) });
  try {
    l.activate();
    assert.equal(await exchange(p, "x"), "");
    assert.match(errors.join("\n"), /edge: 127\.0\.0\.1:\d+ → dolt\.mysql \(art\.mysql\): connect ENOENT/);
  } finally {
    await l.close();
  }
});

/** Send `text`, half-close, and collect everything until the peer closes. */
function exchange(p, text) {
  return new Promise((resolve, reject) => {
    const s = connect({ host: EDGE_HOST, port: p });
    let got = "";
    s.setEncoding("utf8");
    s.on("connect", () => { s.end(text); });
    s.on("data", (d) => { got += d; });
    s.on("error", (e) => (e.code === "ECONNRESET" || e.code === "EPIPE" ? resolve(got) : reject(e)));
    s.on("close", () => resolve(got));
  });
}
