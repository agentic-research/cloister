// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The harness shim reads HARNESS_SHIM_PORT as a run writes it: the decimal text
// of a TCP port from 1 to 65535 with no leading zero (`tcpPortValue`,
// src/wire/decimal.ts), and 8799 when it is unset or empty. Number.parseInt
// read "8799abc" as 8799 and "1e3" as 1, so the shim listened where the
// setting did not say, and a text with no digits as NaN, which `listen`
// refused without naming the setting.
//
// node:test, as the shim's other tests are: the shim is a Node program, and
// the worker tests run in workerd, which serves no `node:http` listener.

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Server } from "node:http";
import { startShim } from "../../src/harness-shim/index.ts";
import { freePort } from "../../cli/test/cluster/free-ports.mjs";

/** @param {Record<string, string | undefined>} settings  the shim's environment, and nothing else */
const envOf = (settings) => (/** @type {string} */ key) => settings[key];

test("a port the shim reads is passed, to the next setting it needs", () => {
  // Each stops at CLOISTER_BASE_URL, the setting read after the port, so the
  // port was read and accepted.
  for (const port of [undefined, "", "1", "8799", "65535"]) {
    assert.throws(
      () => startShim(envOf({ HARNESS_SHIM_PORT: port })),
      /^Error: harness-shim: missing required env CLOISTER_BASE_URL$/,
      JSON.stringify(port),
    );
  }
});

test("any other text stops the shim, by the setting's name and not its value", () => {
  for (const port of ["0", "65536", "08799", "+8799", "8799.0", " 8799", "8799abc", "1e3", "-1", "abc"]) {
    assert.throws(
      () => startShim(envOf({ HARNESS_SHIM_PORT: port, CLOISTER_BASE_URL: "http://127.0.0.1:9" })),
      (/** @type {unknown} */ error) =>
        error instanceof Error &&
        error.message.startsWith("harness-shim: HARNESS_SHIM_PORT is not a TCP port") &&
        !error.message.includes(port),
      JSON.stringify(port),
    );
  }
});

/** Every setting the shim needs but the port. */
const STARTS = {
  CLOISTER_BASE_URL: "http://127.0.0.1:9",
  // A certificate's DER in base64url, as the shim reads one: a byte, since no
  // request is made of it.
  HARNESS_SHIM_CERT_B64: "AA",
  HARNESS_SHIM_PRIV_SEED_B64: "seed",
  HARNESS_SHIM_PUBKEY_B64: "pub",
};

test("unset or empty, the shim listens on 8799, on loopback", (t) => {
  // Where it is asked to listen, read without binding a port a test does not own.
  /** @type {unknown[][]} */
  const asked = [];
  t.mock.method(Server.prototype, "listen", function (/** @type {unknown[]} */ ...args) {
    asked.push(args.slice(0, 2));
    return this;
  });
  for (const port of [undefined, ""]) startShim(envOf({ ...STARTS, HARNESS_SHIM_PORT: port }));
  assert.deepEqual(asked, [[8799, "127.0.0.1"], [8799, "127.0.0.1"]]);
});

test("the shim listens on loopback, at the port HARNESS_SHIM_PORT names", async (t) => {
  const port = await freePort();
  /** @type {unknown[]} */
  const lines = [];
  t.mock.method(console, "log", (/** @type {unknown} */ line) => lines.push(line));
  const server = startShim(envOf({ ...STARTS, HARNESS_SHIM_PORT: String(port) }));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  assert.deepEqual(server.address(), { address: "127.0.0.1", family: "IPv4", port });
  assert.deepEqual(lines, [`harness-shim listening on http://127.0.0.1:${port} → http://127.0.0.1:9`]);
});
