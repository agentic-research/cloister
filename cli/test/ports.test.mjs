// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Whether a port is held (cli/lib/ports.mjs), against listeners of the test's
// own, at ports of its own, which no other test's server holds at another
// address, and against a stand-in for what one machine's kernel answers and
// another's does not.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { connect, createServer } from "node:net";

import { addressInUse } from "../lib/ports.mjs";
import { freePort } from "./cluster/free-ports.mjs";

/** Listens at `host`'s `port`, or answers with the error. */
const listening = (server, host, port) => new Promise((resolve) => {
  server.once("error", resolve);
  server.listen({ host, port }, () => resolve(null));
});

/** What a client of `host`'s `port` reads before the server ends it. */
const read = (host, port) => new Promise((resolve, reject) => {
  let text = "";
  const client = connect({ host, port });
  client.setEncoding("utf8");
  client.on("data", (chunk) => { text += chunk; });
  client.once("error", reject);
  client.once("end", () => resolve(text));
});

test("a port nothing holds is free, and is let go", async (t) => {
  const port = await freePort();
  assert.equal(await addressInUse(port), null);
  // Bound at each address asked about, and at none of them now.
  const server = createServer();
  t.after(() => server.close());
  assert.equal(await listening(server, "0.0.0.0", port), null, "a server binds it");
});

// 127.0.0.2 is a loopback address of Linux, and stands for any address of the
// machine's that is not asked about by name.
for (const [host, at] of [
  ["127.0.0.1", ["127.0.0.1"]],
  ["0.0.0.0", ["127.0.0.1", "0.0.0.0"]],
  ["127.0.0.2", ["0.0.0.0"]],
  ["::1", ["[::1]"]],
  ["::", ["127.0.0.1", "0.0.0.0", "[::1]", "[::]"]],
]) {
  test(`a port a server listens on at ${host} is held, and the server keeps it`, async (t) => {
    const port = await freePort();
    const holder = createServer((client) => client.end("held"));
    const refused = await listening(holder, host, port);
    if (refused !== null) {
      t.skip(`this machine cannot bind ${host}: ${refused.code}`);
      return;
    }
    t.after(() => holder.close());
    const said = await addressInUse(port);
    assert.ok(at.map((address) => `${address}:${port}`).includes(said), `held at ${said}, not at one of ${at.join(", ")}`);
    const reach = { "0.0.0.0": "127.0.0.1", "::": "::1" }[host] ?? host;
    assert.equal(await read(reach, port), "held");
  });
}

test("a connection that outlives its listener holds no port", async (t) => {
  const port = await freePort();
  const server = createServer();
  assert.equal(await listening(server, "127.0.0.1", port), null);
  const accepted = new Promise((resolve) => server.once("connection", resolve));
  const client = connect({ host: "127.0.0.1", port });
  const connection = await accepted;
  t.after(() => { client.destroy(); connection.destroy(); });
  server.close();
  assert.equal(await addressInUse(port), null, "a server may listen there again");
  assert.equal(connection.destroyed, false, "the connection is still open");
});

/**
 * A `createServer` of a machine that answers a bind of `host` with the code
 * `answers` gives it, and binds any other. `clients` connect to each address
 * while it is bound.
 */
const machine = (answers, { clients = [] } = {}) => (onConnection) => {
  const server = new EventEmitter();
  const open = [];
  let closed = null;
  const settle = () => { if (closed !== null && open.every((client) => client.destroyed)) closed(); };
  server.listen = ({ host, port }, bound) => {
    queueMicrotask(() => {
      const code = answers[host];
      if (code !== undefined) {
        server.emit("error", Object.assign(new Error(`listen ${code}: ${host}:${port}`), { code }));
        return;
      }
      for (const client of clients) {
        const connection = { client, destroyed: false, destroy() { this.destroyed = true; settle(); } };
        open.push(connection);
        onConnection?.(connection);
      }
      bound();
    });
  };
  server.close = (done) => { closed = done; settle(); };
  return server;
};

test("each address is asked: a machine that refuses one of them alone, as macOS does, answers with it", async () => {
  for (const [host, at] of [["127.0.0.1", "127.0.0.1:8787"], ["0.0.0.0", "0.0.0.0:8787"], ["::1", "[::1]:8787"], ["::", "[::]:8787"]]) {
    assert.equal(await addressInUse(8787, { createServer: machine({ [host]: "EADDRINUSE" }) }), at);
  }
  assert.equal(await addressInUse(8787, { createServer: machine({}) }), null);
});

test("a machine with no IPv6 holds no port at an IPv6 address", async () => {
  for (const code of ["EADDRNOTAVAIL", "EAFNOSUPPORT"]) {
    assert.equal(await addressInUse(8787, { createServer: machine({ "::1": code, "::": code }) }), null, code);
  }
});

test("a bind refused for another reason is reported, never read as a free port", async () => {
  for (const [host, code] of [["127.0.0.1", "EACCES"], ["0.0.0.0", "EADDRNOTAVAIL"], ["127.0.0.1", "EAFNOSUPPORT"], ["::", "EACCES"]]) {
    await assert.rejects(
      addressInUse(80, { createServer: machine({ [host]: code }) }),
      { name: "Error", message: `could not tell whether port 80 is free: listen ${code}: ${host}:80` },
    );
  }
});

test("a client that connects while a port is asked about does not keep it", async () => {
  assert.equal(await addressInUse(8787, { createServer: machine({}, { clients: ["one", "another"] }) }), null);
});
