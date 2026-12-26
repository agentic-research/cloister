// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The harness shim relays each message as it is (ADR-0040, amended
// 2026-12-26): each line of its header section, its content in the coding it
// came in, and its length. What belongs to one connection stays on it
// (`relayedFields`, vault/src/relayed-fields.ts), and a line the shim writes
// itself is never the harness's.
//
// Each end's leaving reaches the other. A harness that leaves ends the request
// the shim made to the vault for it, and an answer that breaks off breaks off
// for the harness, and ends nothing else. On `/mcp`, whose receipt is the
// operator's record, the exchange is carried to its end.
//
// Both ends here are Node's own client and server, which give the lines a
// message came with (`rawHeaders`) and decode no content.
//
// node:test, NOT vitest: the shim is a host-side Node program, and the worker
// tests run inside workerd, where `node:http.createServer` throws.

import { test } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { connect } from "node:net";
import { buffer, text } from "node:stream/consumers";
import { setImmediate as turn, setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

import { createShimServer } from "../../src/harness-shim/index.ts";
import { testAuthority } from "../lib/x509.mjs";
import { closed, listening, runIdentity } from "./fixtures/harness-shim.mjs";
import { pinOf, receiptKey, receiptingGateway } from "./fixtures/receipting-gateway.mjs";

/** How long each test may take: one whose answer or whose close never comes fails by its name. */
const BOUND_MS = 15_000;

/** A path on the vault's surface, whose answers the shim relays as they arrive. */
const VAULT = "/vault/proxy/svc/v1/messages";

/**
 * Lines that say something of the connection a message is on: a name of each
 * that always does, and one more, which `Connection` names.
 *
 * @type {Array<[string, string]>}
 */
const CONNECTIONS_OWN = [
  ["Connection", "close, X-Hop"],
  ["X-Hop", "1"],
  ["Keep-Alive", "timeout=77"],
  ["Proxy-Connection", "keep-alive"],
  ["Proxy-Authenticate", "Basic"],
  ["Proxy-Authorization", "Basic not-a-secret"],
  ["TE", "trailers"],
  ["Trailer", "X-Sum"],
  ["Transfer-Encoding", "chunked"],
];

/**
 * The lines of a message's header section, in their order, by lowercase name.
 *
 * @param {import("node:http").IncomingMessage} message
 * @returns {Array<[string, string]>}
 */
function linesOf({ rawHeaders }) {
  return Array.from({ length: rawHeaders.length / 2 }, (_, at) => [rawHeaders[2 * at].toLowerCase(), rawHeaders[2 * at + 1]]);
}

/**
 * A server in the gateway's place, for the test.
 *
 * @param {import("node:test").TestContext} t
 * @param {import("node:http").RequestListener} answer
 * @param {import("node:http").ServerOptions} [options]
 */
async function gatewayAnswering(t, answer, options = {}) {
  const gateway = createServer(options, answer);
  const origin = `http://127.0.0.1:${await listening(gateway)}`;
  t.after(() => closed(gateway));
  return { gateway, origin };
}

/**
 * A shim before the gateway at `cloisterBaseUrl`, for the test, and each line
 * it says on stderr.
 *
 * @param {import("node:test").TestContext} t
 * @param {string} cloisterBaseUrl
 * @param {Partial<import("../../src/harness-shim/index.ts").ShimConfig>} [config]
 */
async function shimBefore(t, cloisterBaseUrl, config = {}) {
  const { identity } = await runIdentity();
  const shim = createShimServer(
    { port: 0, cloisterBaseUrl, preserveAuth: false, receipts: null, receiptLog: null, ...config },
    () => identity,
  );
  const port = await listening(shim);
  t.after(() => closed(shim));
  /** @type {string[]} */
  const said = [];
  t.mock.method(console, "error", (/** @type {string} */ line) => said.push(line));
  return { shim, port, said };
}

/**
 * A request of the harness's to the shim at `port`, sent as it is written
 * here, on a connection of its own.
 *
 * @param {number} port
 * @param {{ method?: string, path?: string, lines?: Array<[string, string]>, content?: string }} [message]
 */
function asking(port, { method = "POST", path = VAULT, lines = [], content = "" } = {}) {
  return request({
    host: "127.0.0.1",
    port,
    method,
    path,
    headers: [["Host", `127.0.0.1:${port}`], ...lines].flat(),
    agent: false,
  }).end(content);
}

/**
 * The answer to `req`, once its head has arrived.
 *
 * @param {import("node:http").ClientRequest} req
 * @returns {Promise<import("node:http").IncomingMessage>}
 */
async function answerTo(req) {
  const [answer] = await once(req, "response");
  return answer;
}

/** Resolves once the shim has done, and said, what it does of a connection that has just ended. */
async function settled() {
  for (let turns = 0; turns < 5; turns += 1) await turn();
}

// ── what goes on ─────────────────────────────────────────────────────────

test("a request goes on with each line the harness sent, but its connection's and the ones the shim writes", { timeout: BOUND_MS }, async (t) => {
  for (const [mode, preserveAuth, harnessAuthorization] of /** @type {const} */ ([
    ["custody", false, []],
    ["audit", true, [["x-harness-authorization", "Bearer the harness's"]]],
  ])) {
    await t.test(mode, async (t) => {
      /** @type {Array<{ lines: Array<[string, string]>, content: string }>} */
      const arrived = [];
      const { origin } = await gatewayAnswering(t, async (req, res) => {
        arrived.push({ lines: linesOf(req), content: await text(req) });
        res.end();
      });
      const { port, said } = await shimBefore(t, origin, { preserveAuth });
      const lines = [
        ["Host", `127.0.0.1:${port}`],
        ["Content-Type", "application/json"],
        ["X-Two", "a"],
        ["X-Two", "b"],
        ["X-Latin", "caf\xe9"],
        ...CONNECTIONS_OWN,
        // Lines the shim writes: the harness has none left out by calling them its connection's.
        ["Connection", "Authorization, X-Signet-Sig"],
        ["Upgrade", "h2c"],
        ["Expect", "100-continue"],
        ["Authorization", "Bearer the harness's"],
        ["X-Harness-Authorization", "Bearer another"],
        ["X-Signet-Sig", "the harness's"],
        ["X-Signet-Ts", "the harness's"],
        ["X-Signet-Nonce", "the harness's"],
      ].map(([name, value]) => `${name}: ${value}`);
      // The request as it is on the wire, its content in one chunk, and the trailer it announces.
      const harness = connect(port, "127.0.0.1");
      harness.write([`POST ${VAULT} HTTP/1.1`, ...lines, "", "2", "{}", "0", "X-Sum: 1", "", ""].join("\r\n"), "latin1");
      const answer = await text(harness);
      // The shim itself tells a harness that waits to be told to go on.
      assert.ok(answer.startsWith("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\n"), answer);
      assert.deepEqual(said, []);
      const [request] = arrived;
      assert.equal(request.content, "{}");
      assert.deepEqual(
        request.lines.map(([name, value]) => [name, name.startsWith("x-signet-") && value !== "the harness's" ? "the lease's" : value]),
        [
          ["host", new URL(origin).host],
          ["content-type", "application/json"],
          ["x-two", "a"],
          ["x-two", "b"],
          ["x-latin", "caf\xe9"],
          ["authorization", "Signet Y2VydA"],
          ["x-signet-sig", "the lease's"],
          ["x-signet-ts", "the lease's"],
          ["x-signet-nonce", "the lease's"],
          ["content-length", "2"],
          ...harnessAuthorization,
          // The shim's own connection, which it keeps.
          ["connection", "keep-alive"],
        ],
      );
    });
  }
});

test("an answer goes back with each line the gateway sent, but its connection's, and its content in the coding it came in", { timeout: BOUND_MS }, async (t) => {
  // Bytes no decoder of zstd reads.
  const CONTENT = Buffer.from([0x00, 0xff, 0x28, 0xb5]);
  const { origin } = await gatewayAnswering(t, (_req, res) => {
    // An interim answer, which is this connection's news and goes no further.
    res.writeEarlyHints({ link: "</a.css>; rel=preload" });
    res.writeHead(201, [
      ["Content-Type", "text/plain"],
      ["Set-Cookie", "a=1"],
      ["Set-Cookie", "b=2"],
      ["X-Latin", "caf\xe9"],
      ["Date", "Thu, 01 Jan 2026 00:00:00 GMT"],
      ["Content-Encoding", "zstd"],
      ...CONNECTIONS_OWN,
    ].flat());
    res.end(CONTENT);
  });
  const { port, said } = await shimBefore(t, origin);
  const req = asking(port);
  let informed = 0;
  req.on("information", () => { informed += 1; });
  const answer = await answerTo(req);
  assert.equal(answer.statusCode, 201);
  assert.deepEqual(linesOf(answer), [
    ["content-type", "text/plain"],
    ["set-cookie", "a=1"],
    ["set-cookie", "b=2"],
    ["x-latin", "caf\xe9"],
    ["date", "Thu, 01 Jan 2026 00:00:00 GMT"],
    ["content-encoding", "zstd"],
    // The shim's own connection to the harness, which asked for one alone.
    ["connection", "close"],
    ["transfer-encoding", "chunked"],
  ]);
  assert.deepEqual(await buffer(answer), CONTENT);
  assert.equal(informed, 0);
  assert.deepEqual(said, []);
});

test("a message goes on with its length: a request with the length of its content, an answer with the one it states", { timeout: BOUND_MS }, async (t) => {
  /** @type {Array<{ method: string | undefined, length: string | undefined, content: string }>} */
  const arrived = [];
  const { origin } = await gatewayAnswering(t, async (req, res) => {
    arrived.push({ method: req.method, length: req.headers["content-length"], content: await text(req) });
    if (req.method === "DELETE") res.writeHead(204).end();
    else res.writeHead(200, { "content-length": "5" }).end("hello");
  });
  const { port } = await shimBefore(t, origin);
  /** @type {Array<[string, string | undefined, string]>} each method, and its answer's length and content */
  const answered = [];
  for (const method of ["POST", "GET", "HEAD", "DELETE"]) {
    const answer = await answerTo(asking(port, { method, lines: [["Content-Length", "2"]], content: "{}" }));
    answered.push([method, answer.headers["content-length"], await text(answer)]);
  }
  assert.deepEqual(arrived, [
    { method: "POST", length: "2", content: "{}" },
    // A lease signs a GET's body, and a HEAD's, as empty (interlace-spec 0.1.0 §3.2), so none is sent.
    { method: "GET", length: undefined, content: "" },
    { method: "HEAD", length: undefined, content: "" },
    { method: "DELETE", length: "2", content: "{}" },
  ]);
  assert.deepEqual(answered, [
    ["POST", "5", "hello"],
    ["GET", "5", "hello"],
    ["HEAD", "5", ""],
    ["DELETE", undefined, ""],
  ]);
});

test("an answer's head goes back before its content does, and each part of that as it comes", { timeout: BOUND_MS }, async (t) => {
  /** @type {import("node:http").ServerResponse[]} */
  const answering = [];
  const { origin } = await gatewayAnswering(t, (_req, res) => {
    answering.push(res);
    res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
  });
  const { port } = await shimBefore(t, origin);
  const answer = await answerTo(asking(port));
  assert.equal(answer.headers["content-type"], "text/event-stream");
  const [res] = answering;
  const parts = answer.setEncoding("utf8")[Symbol.asyncIterator]();
  res.write("data: 1\n\n");
  assert.deepEqual(await parts.next(), { done: false, value: "data: 1\n\n" });
  res.end("data: 2\n\n");
  assert.deepEqual(await parts.next(), { done: false, value: "data: 2\n\n" });
  assert.equal((await parts.next()).done, true);
});

// ── a harness that leaves ────────────────────────────────────────────────

test("a harness that leaves ends the request the shim made to the vault for it, which is no failure", { timeout: BOUND_MS }, async (t) => {
  await t.test("before the gateway answers", async (t) => {
    const { gateway, origin } = await gatewayAnswering(t, () => {});
    const { port, said } = await shimBefore(t, origin);
    const arrival = once(gateway, "request");
    const req = asking(port).on("error", () => {});
    const [, res] = await arrival;
    req.destroy();
    await once(res, "close");
    await settled();
    assert.deepEqual(said, []);
  });

  await t.test("while the gateway answers", async (t) => {
    const { gateway, origin } = await gatewayAnswering(t, (_req, res) => { res.write("one"); });
    const { port, said } = await shimBefore(t, origin);
    const arrival = once(gateway, "request");
    const answer = await answerTo(asking(port));
    const [, res] = await arrival;
    answer.on("error", () => {}).destroy();
    await once(res, "close");
    await settled();
    assert.deepEqual(said, []);
  });

  await t.test("before its own request is whole, when nothing is sent to the gateway", async (t) => {
    let arrived = 0;
    const { origin } = await gatewayAnswering(t, (_req, res) => { arrived += 1; res.end(); });
    const { shim, port, said } = await shimBefore(t, origin);
    const arrival = once(shim, "request");
    const req = request({ host: "127.0.0.1", port, method: "POST", path: VAULT, headers: { "content-length": "2" }, agent: false });
    req.on("error", () => {}).write("{");
    const [, res] = await arrival;
    req.destroy();
    await once(res, "close");
    await settled();
    assert.deepEqual({ arrived, said }, { arrived: 0, said: [] });
  });
});

test("an exchange on /mcp is carried to its end when the harness leaves: the receipt is kept", { timeout: BOUND_MS }, async (t) => {
  const key = await receiptKey();
  /** @type {PromiseWithResolvers<void>} */
  const left = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const signed = Promise.withResolvers();
  const { server: gateway } = receiptingGateway({
    key,
    answer: () => new Response("{}", { headers: { "content-type": "application/json" } }),
    // The answer waits until the harness has gone.
    sent: async (answer) => {
      signed.resolve();
      await left.promise;
      return answer;
    },
  });
  const origin = `http://127.0.0.1:${await listening(gateway)}`;
  t.after(() => closed(gateway));
  /** @type {PromiseWithResolvers<import("../../src/harness-shim/receipt-log.ts").KeptReceipt>} */
  const kept = Promise.withResolvers();
  const { shim, port, said } = await shimBefore(t, origin, {
    receipts: pinOf(key),
    receiptLog: { keep: async (record) => kept.resolve(record), close: async () => {} },
  });
  const arrival = once(shim, "request");
  const req = asking(port, { path: "/mcp", content: "{}" }).on("error", () => {});
  const [, res] = await arrival;
  await signed.promise;
  req.destroy();
  await once(res, "close");
  left.resolve();
  const { status, body } = await kept.promise;
  assert.deepEqual({ status, body }, { status: 200, body: Buffer.from("{}").toString("base64") });
  // The answer is written to a harness that is not there, which is no failure either.
  await settled();
  assert.deepEqual(said, []);
});

// ── a gateway that breaks off, or is not there ───────────────────────────

test("an answer that breaks off breaks off for the harness, and the shim serves the next request", { timeout: BOUND_MS }, async (t) => {
  let asked = 0;
  const { origin } = await gatewayAnswering(t, (_req, res) => {
    asked += 1;
    if (asked > 1) return res.end("whole");
    res.writeHead(200, { "content-type": "text/event-stream" });
    return res.write("data: 1\n\n", () => res.destroy());
  });
  const { port, said } = await shimBefore(t, origin);
  const answer = await answerTo(asking(port));
  assert.equal(answer.statusCode, 200);
  let came = "";
  await assert.rejects(async () => {
    for await (const part of answer.setEncoding("utf8")) came += part;
  }, { code: "ECONNRESET" });
  assert.equal(came, "data: 1\n\n");
  assert.deepEqual(said, ["harness-shim: the gateway's 200 answer broke off: aborted"]);
  assert.equal(await text(await answerTo(asking(port))), "whole");
});

test("an answer on /mcp that breaks off is no answer: the harness gets 502 and no byte of it", { timeout: BOUND_MS }, async (t) => {
  const { origin } = await gatewayAnswering(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write("{", () => res.destroy());
  });
  const { port, said } = await shimBefore(t, origin, { receipts: pinOf(await receiptKey()) });
  const answer = await answerTo(asking(port, { path: "/mcp", content: "{}" }));
  assert.equal(answer.statusCode, 502);
  assert.equal(await text(answer), '{"error":"shim_failure"}');
  assert.deepEqual(said, ["harness-shim request failed: the gateway's 200 answer broke off: aborted"]);
});

test("a gateway that cannot be reached is a 502, and the shim says why", { timeout: BOUND_MS }, async (t) => {
  await t.test("at one address", async (t) => {
    const { port, said } = await shimBefore(t, "http://127.0.0.1:9");
    const answer = await answerTo(asking(port));
    assert.equal(answer.statusCode, 502);
    assert.equal(await text(answer), '{"error":"shim_failure"}');
    assert.deepEqual(said, ["harness-shim request failed: connect ECONNREFUSED 127.0.0.1:9"]);
  });

  await t.test("at none of a name's addresses, where Node's error has a code and no message", async (t) => {
    const { port, said } = await shimBefore(t, "http://gateway.test:9");
    // The two addresses `localhost` has where a machine has both families.
    t.mock.method(dns, "lookup", (/** @type {string} */ _name, /** @type {object} */ _options, /** @type {Function} */ found) =>
      found(null, [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]));
    const answer = await answerTo(asking(port));
    assert.equal(answer.statusCode, 502);
    assert.deepEqual(said, ["harness-shim request failed: ECONNREFUSED"]);
  });
});

test("a gateway at an https origin is asked over TLS, once its certificate verifies", { timeout: BOUND_MS }, async (t) => {
  const authority = testAuthority("shim-relay");
  const { key, certificate } = authority.issue(["127.0.0.1"]);
  const gateway = createTlsServer({ key, cert: certificate }, (_req, res) => res.end("over TLS"));
  const origin = `https://127.0.0.1:${await listening(gateway)}`;
  t.after(() => closed(gateway));
  const { port, said } = await shimBefore(t, origin);

  const refused = await answerTo(asking(port));
  assert.equal(refused.statusCode, 502);
  assert.deepEqual(said, ["harness-shim request failed: unable to verify the first certificate"]);

  const trusted = getCACertificates("default");
  setDefaultCACertificates([...trusted, authority.certificate]);
  t.after(() => setDefaultCACertificates(trusted));
  const answer = await answerTo(asking(port));
  assert.equal(answer.statusCode, 200);
  assert.equal(await text(answer), "over TLS");
});

// ── the shim's connections ───────────────────────────────────────────────

test("the shim asks again on the connection it has, lets one go before workerd would, and waits out an answer that pauses for longer", { timeout: BOUND_MS }, async (t) => {
  /** @type {import("node:net").Socket[]} */
  const connections = [];
  // As workerd's, the gateway's connections say nothing of how long they are kept.
  const { gateway, origin } = await gatewayAnswering(t, async (req, res) => {
    if (req.url !== `${VAULT}/pausing`) return res.end("at once");
    res.write("one, ");
    await delay(4_500);
    return res.end("two");
  }, { keepAliveTimeout: 0 });
  gateway.on("connection", (socket) => connections.push(socket));
  const { port } = await shimBefore(t, origin);

  const pausing = text(await answerTo(asking(port, { path: `${VAULT}/pausing` })));
  assert.equal(await text(await answerTo(asking(port))), "at once");
  assert.equal(await text(await answerTo(asking(port))), "at once");
  assert.equal(connections.length, 2, "the pausing answer's connection, and one for the other two");

  const letGo = once(connections[1], "close").then(() => "the shim");
  // workerd closes a connection that has been idle for 5 s. What the shim did
  // before then is given the time to arrive, on a machine that stalls.
  const workerds = delay(5_000, undefined, { ref: false }).then(settled).then(() => "workerd");
  assert.equal(await Promise.race([letGo, workerds]), "the shim");
  assert.equal(await pausing, "one, two");
});
