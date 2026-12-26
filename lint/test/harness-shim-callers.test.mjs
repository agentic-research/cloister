// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The harness shim takes a request that a program sends it by a loopback name
// (`callerRefusal`, ADR-0040, amended twice 2026-12-26). It answers any other
// itself, 403, before it reads what is asked: one whose `Host` names something
// else, and one a browser says a web page asked for. The header lines a page's
// requests carry here are the ones Chromium 158 was seen to send a server on
// 127.0.0.1.
//
// node:test, NOT vitest: the shim is a host-side Node program, and the worker
// tests run inside workerd, where `node:http.createServer` throws.

import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";

import { callerRefusal, createShimServer } from "../../src/harness-shim/index.ts";
import { closed, listening, runIdentity } from "./fixtures/harness-shim.mjs";
import { pinOf, receiptKey, receiptingGateway } from "./fixtures/receipting-gateway.mjs";

const BOUND_MS = 15_000;

const NOT_LOOPBACK = { error: "shim_not_a_loopback_name", names: ["127.0.0.1", "localhost", "[::1]"] };
const BY_A_PAGE = { error: "shim_sent_by_a_page" };

/** What a request may ask of the shim: each surface, the registry's read and pushed to, and a path on none. */
const TARGETS = ["/mcp", "/vault/proxy/anthropic/v1/messages", "/v2/", "/v2/app/blobs/uploads/", "/"];

const ORIGIN = "https://page.example";

/**
 * What Chromium 158 sends a server on 127.0.0.1 for each request a page may
 * have it make, by the page: one of another site, one of the same site, and
 * one the server's own address served.
 *
 * @type {ReadonlyArray<readonly [string, string, Record<string, string>]>}
 */
const SENT_BY_A_PAGE = [
  ["a fetch", "POST", { origin: ORIGIN, "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors", "content-type": "text/plain;charset=UTF-8" }],
  ["a fetch that reads", "GET", { origin: ORIGIN, "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" }],
  ["a preflight", "OPTIONS", { origin: ORIGIN, "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors", "access-control-request-method": "POST", "access-control-request-headers": "content-type" }],
  ["a fetch that reads nothing", "GET", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" }],
  ["an image", "GET", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" }],
  ["a link", "GET", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }],
  ["a form", "POST", { origin: ORIGIN, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "content-type": "application/x-www-form-urlencoded" }],
  ["a WebSocket", "GET", { origin: ORIGIN, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" }],
  ["a page of the same site", "GET", { "sec-fetch-site": "same-site", "sec-fetch-mode": "no-cors" }],
  ["a page at the shim's own address", "GET", { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" }],
  ["a page whose origin is not said", "POST", { origin: "null" }],
];

/**
 * A stand-in for the gateway, which records each request that arrives, and a
 * shim in front of it, whose certificate source counts what it is asked.
 */
async function shimBeforeGateway(t) {
  const { identity } = await runIdentity();
  const key = await receiptKey();
  const { server: gateway, arrived } = receiptingGateway({ key, answer: () => new Response("ok") });
  const asked = { count: 0 };
  const shim = createShimServer({
    port: 0,
    cloisterBaseUrl: `http://127.0.0.1:${await listening(gateway)}`,
    surfaces: ["mcp", "vault", "oci"],
    preserveAuth: false,
    receipts: pinOf(key),
    receiptLog: null,
  }, () => {
    asked.count += 1;
    return identity;
  });
  const port = await listening(shim);
  t.after(async () => {
    await closed(shim);
    await closed(gateway);
  });
  return { port, arrived, asked };
}

/** Ask the server at `port`, naming it as `headers` does when they name a host. */
function ask(port, method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** Hold an answer to the shim's own refusal, which names no origin that may read it. */
function assertRefused(answer, refusal, what) {
  assert.equal(answer.status, 403, what);
  assert.deepEqual(JSON.parse(answer.body), refusal, what);
  assert.equal(answer.headers["content-type"], "application/json", what);
  assert.deepEqual(Object.keys(answer.headers).filter((name) => name.startsWith("access-control-")), [], what);
}

test("a loopback name is read as Host writes it, at any port, and any other name is refused", () => {
  for (const host of [
    "127.0.0.1:8799", "localhost:8799", "[::1]:8799",
    "127.0.0.1", "localhost", "[::1]",
    "LocalHost:8799", "localhost:", "localhost:9000",
  ]) {
    assert.equal(callerRefusal({ host }), null, host);
  }
  for (const host of [
    "page.example:8799", "page.example",
    // Names that hold a loopback one, and are names of their own.
    "localhost.page.example:8799", "127.0.0.1.page.example", "page.localhost", "notlocalhost", "localhost.",
    // Other addresses, one of them every address of this machine.
    "0.0.0.0:8799", "127.0.0.2:8799", "10.0.0.1", "[::]:8799", "[::ffff:127.0.0.1]:8799", "::1",
    // No `Host` a client writes.
    "page.example@localhost", "localhost/", "localhost:8799x", " localhost", "localhost, page.example", "",
  ]) {
    assert.deepEqual(callerRefusal({ host }), NOT_LOOPBACK, host);
  }
  assert.deepEqual(callerRefusal({}), NOT_LOOPBACK, "no Host");
});

test("a request that names the shim by another name is answered by the shim: nothing is signed or sent", { timeout: BOUND_MS }, async (t) => {
  const { port, arrived, asked } = await shimBeforeGateway(t);
  for (const path of TARGETS) {
    // As a page's requests are written once its own name resolves to this
    // machine: the browser takes the shim for the page's own server, so its
    // `GET` says nothing of a page.
    assertRefused(await ask(port, "GET", path, { host: `page.example:${port}` }), NOT_LOOPBACK, `GET ${path}`);
    assertRefused(
      await ask(port, "POST", path, { host: `page.example:${port}`, origin: `http://page.example:${port}`, "content-type": "application/json" }, "{}"),
      NOT_LOOPBACK, `POST ${path}`,
    );
  }
  assert.equal(arrived.length, 0, "nothing reached the gateway");
  assert.equal(asked.count, 0, "no certificate was asked for");
});

test("a browser says a page asked by Origin, whatever it holds, or by Sec-Fetch-Site, unless it is none", () => {
  const host = "localhost:8799";
  for (const origin of [ORIGIN, "null", "http://localhost:8799", ""]) {
    assert.deepEqual(callerRefusal({ host, origin }), BY_A_PAGE, `Origin: ${origin}`);
    assert.deepEqual(callerRefusal({ host, origin, "sec-fetch-site": "none" }), BY_A_PAGE, `Origin: ${origin}, of no site`);
  }
  for (const site of ["cross-site", "same-site", "same-origin", "", "none, cross-site"]) {
    assert.deepEqual(callerRefusal({ host, "sec-fetch-site": site }), BY_A_PAGE, `Sec-Fetch-Site: ${site}`);
  }
  assert.equal(callerRefusal({ host, "sec-fetch-site": "none", "sec-fetch-mode": "navigate" }), null);
  assert.equal(callerRefusal({ host, "sec-fetch-mode": "cors" }), null, "as Node's fetch writes one");
});

test("a request a web page asked for is answered by the shim: nothing is signed or sent", { timeout: BOUND_MS }, async (t) => {
  const { port, arrived, asked } = await shimBeforeGateway(t);
  for (const [what, method, headers] of SENT_BY_A_PAGE) {
    for (const path of TARGETS) {
      const answer = await ask(port, method, path, { host: `127.0.0.1:${port}`, ...headers }, method === "POST" ? "{}" : undefined);
      assertRefused(answer, BY_A_PAGE, `${what}: ${method} ${path}`);
    }
  }
  assert.equal(arrived.length, 0, "nothing reached the gateway");
  assert.equal(asked.count, 0, "no certificate was asked for");
});

test("a program's request is taken, by each loopback name, and so is an address a person typed", { timeout: BOUND_MS }, async (t) => {
  const { port, arrived, asked } = await shimBeforeGateway(t);
  let sent = 0;
  for (const [what, headers] of [
    ["Node's own client", {}],
    ["one that names localhost", { host: `localhost:${port}` }],
    ["one that names the IPv6 loopback address", { host: `[::1]:${port}` }],
    ["a browser, for a person", { "sec-fetch-site": "none", "sec-fetch-mode": "navigate" }],
  ]) {
    for (const path of ["/mcp", "/vault/proxy/anthropic/v1/messages", "/v2/app/blobs/uploads/"]) {
      const answer = await ask(port, "POST", path, headers, "{}");
      assert.equal(answer.status, 200, `${what}: ${path}`);
      assert.equal(answer.body, "ok", `${what}: ${path}`);
      sent += 1;
    }
  }
  // Node's `fetch`, which writes `Sec-Fetch-Mode` and nothing of a site.
  const answer = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
  assert.equal(answer.status, 200, "Node's fetch");
  assert.equal(await answer.text(), "ok");
  sent += 1;
  assert.equal(arrived.length, sent);
  assert.equal(asked.count, sent);
});
