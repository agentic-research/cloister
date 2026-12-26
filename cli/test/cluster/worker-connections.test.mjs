// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which env rows of a Worker's bundle are its service bindings, which rows a
// binding cannot carry (ADR-0075 §14), and which bundle a binding reaches
// inside the process: one with the same host (ADR-0089 §4). And how a
// placement starts a host: the address of each binding that leaves it, and
// for the gateway's, the authority of each (§18).
//
// Run with:
//   node --test cli/test/cluster/worker-connections.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { GATEWAY_BINDINGS } from "../../lib/cluster/gateway-host.mjs";
import { BINDING_PROTOCOLS } from "../../lib/cluster/hosts.mjs";
import { SOCKET_AUTHORITY, assertWorkerHosts, authorityOf, externalServiceName, hostBindings, hostStart, workerConnections } from "../../lib/cluster/worker-connections.mjs";

/** A bundle that runs its own image; `worker` makes it a host, with that Worker as its own. */
function bundle(name, { worker = "", env = [] } = {}) {
  return { name, workerdServiceName: worker, kind: { external: { image: `${name}:test`, args: [], env } } };
}

/** A Worker inside `host`'s workerd (ADR-0089 §3). */
function hosted(name, host, { worker = name, env = [] } = {}) {
  return { name, workerdServiceName: worker, kind: { workerd: { entryPoint: "", host, env } } };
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

test("each env row of a Worker's bundle is a binding of its name, to an external service named for the Worker and the binding", () => {
  assert.deepEqual(workerConnections(cluster()), [
    { worker: "cloister", bundle: "cloister-router", host: "cloister-router", name: "MACHE_MCP", connection: "mache-bundle", appProtocol: "art.http", service: "cloister.MACHE_MCP", external: true },
    { worker: "cloister", bundle: "cloister-router", host: "cloister-router", name: "NOTME", connection: "notme", appProtocol: "art.http", service: "cloister.NOTME", external: true },
  ]);
  // The binding is an identifier, so the name holds one "." and no "=", and
  // no service a config declares by hand without a "." is ever taken by it.
  assert.equal(externalServiceName("cloister", "NOTME"), "cloister.NOTME");
});

test("a bundle that is not a Worker has none, whatever it reads", () => {
  const c = cluster();
  c.bundles.push(bundle("companion", { env: [{ name: "ROSARY_SOCKET", connection: "rosary" }] }));
  c.connections.push(connection("companion", "rosary", "mache"));
  assert.equal(workerConnections(c).length, 2);
});

test("a connection to a Worker of the same host is bound to that Worker, with no external service", () => {
  const c = cluster();
  c.bundles[2] = hosted("notme-identity", "cloister-router", { worker: "notme" });
  const [mache, notme] = workerConnections(c);
  assert.equal(notme.service, "notme");
  assert.equal(notme.external, false);
  assert.equal(mache.external, true, "a bundle with another host is still reached at an address");
});

// The reading ADR-0089 retires: "inside" was any target that named a Worker,
// so a bundle with an image of its own was bound in the process and given no
// address, and nothing started what it declared.
test("a target that names a Worker and runs its own image is another workerd, reached at an address", () => {
  const c = cluster();
  c.bundles[2] = bundle("notme-identity", { worker: "notme" });
  const [, notme] = workerConnections(c);
  assert.equal(notme.service, "cloister.NOTME");
  assert.equal(notme.external, true);
});

test("a hosted Worker's env rows are its bindings, to a Worker of the same host", () => {
  const c = cluster();
  c.bundles.push(
    hosted("tool", "cloister-router", { env: [{ name: "PEER", connection: "peer" }, { name: "ROUTER", connection: "router" }] }),
    hosted("signer", "cloister-router"),
  );
  c.connections.push(connection("tool", "peer", "signer"), connection("tool", "router", "cloister-router"));
  assert.deepEqual(workerConnections(c).filter((r) => r.bundle === "tool"), [
    { worker: "tool", bundle: "tool", host: "cloister-router", name: "PEER", connection: "peer", appProtocol: "art.http", service: "signer", external: false },
    { worker: "tool", bundle: "tool", host: "cloister-router", name: "ROUTER", connection: "router", appProtocol: "art.http", service: "cloister", external: false },
  ]);
});

test("a hosted Worker's connection out of its host is an external service named for the Worker, which its host's process dials", () => {
  const c = cluster();
  c.bundles.push(hosted("tool", "cloister-router", { env: [{ name: "MACHE", connection: "mache" }] }));
  c.connections.push(connection("tool", "mache", "mache"));
  assert.deepEqual(workerConnections(c).filter((r) => r.bundle === "tool"), [
    { worker: "tool", bundle: "tool", host: "cloister-router", name: "MACHE", connection: "mache", appProtocol: "art.http", service: "tool.MACHE", external: true },
  ]);
  // A placement that starts the host gives its address after the host's own
  // (ADR-0089 §4, "Ends in two hosts"). The Worker is started by its host,
  // and given nothing of its own.
  const router = c.bundles[0];
  router.kind.external.args = ["serve", "/etc/config.capnp"];
  assert.deepEqual(hostStart(c, router, (r) => `${r.connection}:1`, "cloister-router"), {
    flags: ["--external-addr=cloister.MACHE_MCP=mache-bundle:1", "--external-addr=cloister.NOTME=notme:1", "--external-addr=tool.MACHE=mache:1"],
    // The gateway names the authority of each of its own, and answers to its
    // name. The hosted Worker runs its own code, which reads no such variable
    // (ADR-0075 §18).
    environment: { [GATEWAY_BINDINGS.authorities]: JSON.stringify({ MACHE_MCP: "mache-bundle:1", NOTME: "notme:1" }), [GATEWAY_BINDINGS.names]: "cloister-router" },
  });
  assert.deepEqual(hostBindings(c, c.bundles.at(-1)), []);
  // A host whose one binding that leaves is a Worker's still declares the
  // command it starts workerd with: the address follows it.
  const bare = {
    bundles: [bundle("edge", { worker: "edge" }), bundle("mache"), hosted("tool", "edge", { env: [{ name: "MACHE", connection: "mache" }] })],
    connections: [connection("tool", "mache", "mache")],
  };
  assert.throws(() => assertWorkerHosts(bare), /bundle "edge" runs workerd, and binding "tool\.MACHE" leaves it, so every placement gives the address on workerd's command line/);
});

test("a hosted Worker whose host is not declared is refused, not skipped", () => {
  const c = cluster();
  c.bundles.push(hosted("tool", "nowhere", { env: [{ name: "PEER", connection: "peer" }] }));
  assert.throws(() => workerConnections(c), /bundle "tool" names host "nowhere", which is not a declared bundle \(ADR-0089 §3\)/);
});

test("a connection to a Worker of the same host and to another bundle is refused: the image's binding has one target", () => {
  const c = cluster();
  c.bundles[2] = hosted("notme-identity", "cloister-router", { worker: "notme" });
  c.connections[1] = connection("cloister-router", "notme", ["notme-identity", "mache"]);
  assert.throws(
    () => workerConnections(c),
    /reads connection "notme" as "NOTME", which targets "notme-identity", "mache"; "notme-identity" runs in the same workerd, "cloister-router"'s\. Its workerd config is one for every env, so its binding has one target: a connection inside a host targets that bundle alone \(ADR-0089 §4\)/,
  );
});

test("a row a service binding cannot carry is refused, by name", () => {
  const withRow = (row) => cluster({ bundles: [bundle("cloister-router", { worker: "cloister", env: [row] }), bundle("mache"), bundle("notme-identity")] });
  // The same rows on a host whose own Worker is not the gateway's.
  const onEdge = (row) => cluster({ bundles: [bundle("cloister-router", { worker: "edge", env: [row] }), bundle("mache"), bundle("notme-identity")] });
  // A Worker's name is its own only within its host, so a refusal names both.
  const where = /bundle "cloister-router" \(the Worker "edge" in "cloister-router"'s workerd\)/;

  assert.throws(
    () => workerConnections(onEdge({ name: "MODE", value: "dev" })),
    /declares env row "MODE" bound to no connection\. A Worker reads the bindings its workerd config declares, and the one a row writes there is a service binding to a connection\. Only the gateway's config takes a value from its host's environment, the one cloister renders, so nothing would read this row\. Bind it to a connection, or remove it \(ADR-0075 §14, ADR-0090 §5\)/,
  );
  assert.throws(() => workerConnections(onEdge({ name: "MODE", value: "dev" })), where);
  assert.throws(() => workerConnections(onEdge({ name: "KEY", secret: "key" })), where);
  assert.throws(() => workerConnections(withRow({ name: "X", connection: "nowhere" })), /reads connection "nowhere" as "X", and declares no connection of that name/);
  assert.throws(() => workerConnections(withRow({ name: "MACHE-MCP", connection: "mache-bundle" })), /character "-" at 5 is not a letter, digit or underscore/);
  assert.throws(() => workerConnections(withRow({ name: "9LIVES", connection: "mache-bundle" })), /a name starts with a letter or underscore/);
  assert.throws(() => workerConnections(withRow({ name: "MACHE_MCP", connection: "mache-bundle", secret: "mache-url" })), /with its address kept in secret "mache-url"/);
  assert.throws(() => workerConnections(withRow({ name: "MACHE_MCP", connection: "mache-bundle", path: "/mcp" })), /with path "\/mcp" appended/);
});

test("the gateway's host may declare a value of its configuration, which is no service binding (ADR-0090 §5)", () => {
  const c = cluster();
  c.bundles[0].kind.external.args = ["serve", "/etc/config.capnp"];
  c.bundles[0].kind.external.env = [...GATEWAY_ROWS, { name: "LEVEL", value: "debug" }, { name: "KEY", secret: "gateway-key" }];
  assertWorkerHosts(c);
  assert.deepEqual(workerConnections(c).map((r) => r.name), ["MACHE_MCP", "NOTME"]);
  // Its binding is read as env.<name>, so the name is an identifier.
  c.bundles[0].kind.external.env = [...GATEWAY_ROWS, { name: "LOG-LEVEL", value: "debug" }];
  assert.throws(() => assertWorkerHosts(c), /declares env row "LOG-LEVEL", a value of the gateway's configuration, read through a binding of its name as env\.<name>, and character "-" at 3 is not a letter, digit or underscore \(ADR-0090 §5\)/);
  // A Worker of the gateway's name inside another bundle's workerd does not
  // run the gateway: no config cloister renders is its.
  const inside = cluster();
  inside.bundles[0].kind.external.args = ["serve", "/etc/config.capnp"];
  inside.bundles.push(bundle("edge", { worker: "edge" }), hosted("second", "edge", { worker: "cloister", env: [{ name: "LEVEL", value: "debug" }] }));
  assert.throws(() => assertWorkerHosts(inside), /bundle "second" \(the Worker "cloister" in "edge"'s workerd\) declares env row "LEVEL" bound to no connection/);
});

test("only HTTP/1.1 protocols are carried", () => {
  assert.deepEqual([...BINDING_PROTOCOLS], ["art.http", "art.mcp-jsonrpc"]);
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
  c.bundles[0] = bundle("cloister-router", { worker: "cloister", env: [...GATEWAY_ROWS, { name: "NOTME", connection: "mache-bundle" }] });
  assert.throws(() => workerConnections(c), /reads connection "mache-bundle" as "NOTME", and bundle "cloister-router" reads "NOTME" on the same Worker: a binding has one name/);
});

test("a Worker's name is private to its host: two hosts each read a binding of one name on a Worker of one name", () => {
  const c = cluster();
  c.bundles.push(bundle("sidecar", { worker: "cloister", env: [{ name: "NOTME", connection: "notme" }] }));
  c.connections.push(connection("sidecar", "notme", "notme-identity"));
  const rows = workerConnections(c).filter((r) => r.name === "NOTME");
  // Each host's config is its own, so one external service name in each is no clash.
  assert.deepEqual(rows.map((r) => [r.host, r.worker, r.service, r.external]), [["cloister-router", "cloister", "cloister.NOTME", true], ["sidecar", "cloister", "cloister.NOTME", true]]);
});

// ── A host's bindings that leave its workerd, and the flags that address them (ADR-0075 §14) ──

test("a Worker whose binding leaves its workerd is named without \"=\": workerd's flag ends the service's name at the first one", () => {
  const c = cluster();
  c.bundles[0] = bundle("cloister-router", { worker: "cloister=1", env: GATEWAY_ROWS });
  assert.throws(
    () => workerConnections(c),
    /bundle "cloister-router" \(the Worker "cloister=1" in "cloister-router"'s workerd\) reads connection "mache-bundle" as "MACHE_MCP", which leaves its host, so a placement gives its address as --external-addr=<service>=<address>, and workerd reads that up to its first "="\. Name the Worker without one/,
  );
  // A binding inside its host is given no address on the command line.
  c.bundles[0] = bundle("cloister-router", { worker: "cloister=1", env: [{ name: "NOTME", connection: "notme" }] });
  c.bundles[2] = hosted("notme-identity", "cloister-router", { worker: "notme" });
  c.connections = [c.connections[1]];
  assert.deepEqual(workerConnections(c).map((r) => [r.name, r.service, r.external]), [["NOTME", "notme", false]]);
});

test("a binding's external service is named by no Worker of the same workerd: a config names each service once", () => {
  const c = cluster();
  c.bundles.push(hosted("odd", "cloister-router", { worker: "cloister.NOTME" }));
  assert.throws(
    () => workerConnections(c),
    /reads connection "notme" as "NOTME", which leaves its host, so its external service is named "cloister\.NOTME", and bundle "odd" is the Worker of that name in the same workerd\. A config names each service once/,
  );
  // A Worker of that name in another bundle's workerd is in another config.
  c.bundles[c.bundles.length - 1] = bundle("odd", { worker: "cloister.NOTME" });
  assert.equal(workerConnections(c).length, 2);
});

test("hostBindings: a host's bindings that leave its workerd; none for a Worker inside one or for a process", () => {
  const c = cluster();
  c.bundles[2] = hosted("notme-identity", "cloister-router", { worker: "notme" });
  const [router, mache, notme] = c.bundles;
  // NOTME stays inside the host, so it is no flag's.
  assert.deepEqual(hostBindings(c, router).map((r) => [r.name, r.service]), [["MACHE_MCP", "cloister.MACHE_MCP"]]);
  assert.deepEqual(hostBindings(c, mache), []);
  assert.deepEqual(hostBindings(c, notme), []);
  assert.deepEqual(hostBindings(c, undefined), []);
});

test("hostStart: one --external-addr per binding that leaves, in row order, and the gateway's host given the authority of each of its Worker's addresses, and its own name (ADR-0075 §18)", () => {
  const c = cluster();
  c.bundles[0].kind.external.args = ["serve", "/etc/config.capnp"];
  const addresses = { "mache-bundle": "Mache:80", notme: "unix:/run/notme.sock" };
  // The name is written as a URL writes it, as the gateway reads it.
  assert.deepEqual(hostStart(c, c.bundles[0], (r) => addresses[r.connection], "Cloister-Router"), {
    flags: ["--external-addr=cloister.MACHE_MCP=Mache:80", "--external-addr=cloister.NOTME=unix:/run/notme.sock"],
    environment: { [GATEWAY_BINDINGS.authorities]: JSON.stringify({ MACHE_MCP: "mache", NOTME: SOCKET_AUTHORITY }), [GATEWAY_BINDINGS.names]: "cloister-router" },
  });
  // A bundle with no binding out of a workerd is given none, args or not.
  assert.deepEqual(hostStart(c, c.bundles[1], () => assert.fail("no binding to address")), { flags: [], environment: {} });
  // The gateway's host with no binding that leaves it is given `{}`: the
  // gateway refuses to start without the variable. One whose placement gives
  // it no name is told so.
  const alone = { bundles: [bundle("cloister-router", { worker: "cloister" })], connections: [] };
  assert.deepEqual(hostStart(alone, alone.bundles[0], () => assert.fail("no binding to address"), ""), {
    flags: [], environment: { [GATEWAY_BINDINGS.authorities]: "{}", [GATEWAY_BINDINGS.names]: "" },
  });
  // A placement that says neither starts no gateway: its peers would be told it is not there.
  assert.throws(() => hostStart(alone, alone.bundles[0], () => assert.fail("no binding to address")), {
    name: "Error",
    message: `the placement that starts "cloister-router", the gateway's host, says no name for it: the one its network gives the host, or "" where it gives none (ADR-0075 §18)`,
  });
  // The host of another Worker is given no variable: its code reads none.
  c.bundles[0].workerdServiceName = "edge";
  assert.deepEqual(hostStart(c, c.bundles[0], (r) => addresses[r.connection]).environment, {});
});

test("authorityOf: a host and a port as a URL writes them, a unix socket's localhost, and any other address refused (ADR-0075 §18)", () => {
  assert.equal(authorityOf("127.0.0.1:7532"), "127.0.0.1:7532");
  assert.equal(authorityOf("notme-identity:8788"), "notme-identity:8788");
  // A Knative Service is dialled at HTTP's own port, which a URL leaves out,
  // and Knative's ingress routes by the name that remains.
  assert.equal(authorityOf("Notme.Notme.svc.cluster.local:80"), "notme.notme.svc.cluster.local");
  assert.equal(authorityOf("[::1]:9000"), "[::1]:9000");
  assert.equal(authorityOf("unix:/run/cloister-uds/rosary/rosary.sock"), SOCKET_AUTHORITY);
  for (const address of ["", "user@host:1", "host:1/mcp", "host:1?q", "host:1#f", "host:port", "host:99999", "http://host:1"]) {
    assert.throws(() => authorityOf(address), /is not a host and a port, or a unix socket, so no authority can name it \(ADR-0075 §18\)/, JSON.stringify(address));
  }
});

test("the gateway's host declares no env row of a name the render binds on its Worker, and another host may (ADR-0075 §18, ADR-0090 §2)", () => {
  const PLACED = {
    authorities: "the authority the host dials each binding at, which every placement sets from the addresses it gives (ADR-0075 §18)",
    names: "the name the host has on its placement's network, which every placement sets (ADR-0075 §18)",
  };
  for (const [key, name] of Object.entries(GATEWAY_BINDINGS)) {
    for (const row of [{ name, value: "x" }, { name, connection: "notme" }]) {
      const c = cluster();
      c.bundles[0].kind.external.env = [...GATEWAY_ROWS, row];
      const why = PLACED[key] ?? "the gateway's declaration or a digest of a template (ADR-0090 §2, §6)";
      assert.throws(() => workerConnections(c), {
        message: `bundle "cloister-router" (the Worker "cloister" in "cloister-router"'s workerd) declares env row "${name}", and the render writes a binding of that name onto the gateway's Worker: ${why}. Name the row otherwise`,
      });
    }
  }
  const c = cluster();
  c.bundles[0].workerdServiceName = "edge";
  c.bundles[0].kind.external.env = [{ name: GATEWAY_BINDINGS.authorities, connection: "notme" }];
  assert.deepEqual(workerConnections(c).map((r) => r.name), [GATEWAY_BINDINGS.authorities]);
});

test("a host with a binding that leaves its workerd and no args is refused: a placement's arguments replace the image's command", () => {
  const c = cluster();
  const refusal = /bundle "cloister-router" runs workerd, and bindings "cloister\.MACHE_MCP", "cloister\.NOTME" leave it, so every placement gives the address on workerd's command line, after the bundle's args\. A placement's arguments replace the image's command, so declare that command in args/;
  assert.throws(() => assertWorkerHosts(c), refusal);
  assert.throws(() => hostStart(c, c.bundles[0], () => "x:1"), refusal);
  c.bundles[0].kind.external.args = ["serve", "/etc/config.capnp"];
  assertWorkerHosts(c);
});

test("assertWorkerHosts holds every Worker's rows, a host's own as much as a hosted one's", () => {
  const c = cluster();
  c.bundles[0].workerdServiceName = "edge";
  c.bundles[0].kind.external.args = ["serve", "/etc/config.capnp"];
  c.bundles[0].kind.external.env = [...GATEWAY_ROWS, { name: "LEVEL", value: "debug" }];
  assert.throws(() => assertWorkerHosts(c), /bundle "cloister-router" \(the Worker "edge" in "cloister-router"'s workerd\) declares env row "LEVEL" bound to no connection/);
});
