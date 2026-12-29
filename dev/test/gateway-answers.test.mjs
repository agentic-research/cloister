// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/gateway-answers.mjs asks a gateway at the routes its declaration gives
// it, and names each answer that is not the expected one. That a gateway gives
// the expected ones is held where one runs (gen/test/emit-workerd-code.test.mjs,
// and dev/compose-serves.mjs on the images).
//
// Run with:
//   node --test dev/test/gateway-answers.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createServer } from "node:http";

import { answersWithNoLease } from "../gateway-answers.mjs";

/** A declaration of `routes`, each a path and its kind. */
const declaring = (...routes) => ({ routes: routes.map(([path, kind]) => ({ path, kind })) });

const HEALTH = { health: null };
const REGISTRY = { wellKnownMcpRegistry: null };
const proxied = (binding) => ({ serviceBindingProxy: { binding, stripPrefix: "" } });
const TOOLS = {
  mcp: { backends: [{ name: "beads", kind: { durableObject: {} } }, { name: "code", kind: { mcpProxy: {} } }, { name: "far", kind: { leylineNet: {} } }] },
};

/** A server on loopback whose answer to a request is what `answer` gives of it, a status and a text. */
async function serving(t, answer) {
  const server = createServer((req, res) => {
    const [status, text] = answer(req);
    res.writeHead(status).end(text);
  });
  await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
  t.after(() => new Promise((closed) => server.close(closed)));
  return `http://127.0.0.1:${server.address().port}`;
}

/** What is said of an answer, up to what was expected in its place. */
const found = (answers) => answers.map(({ ok, line }) => [ok, line.split(", not ")[0]]);

test("an answer is named when its status, what it says or its form is not the expected one, and the rest are asked for", async (t) => {
  const answers = {
    "/health": [503, '{"status":"ok"}'],
    "/registry/v0.1/servers": [200, '{"servers":[{"server":{"name":"art.agentic-research/cloister/code"}}]}'],
    "/identity/health": [200, "ok"],
    "/mcp": [503, "CA bundle unavailable"],
    "/more": [503, '{"error":{"code":-32001,"message":"CA bundle unavailable"}}'],
  };
  const address = await serving(t, ({ url }) => answers[url]);
  const declaration = declaring(["/health", HEALTH], ["/registry", REGISTRY], ["/identity", proxied("NOTME")], ["/mcp", TOOLS], ["/more", { mcp: { backends: [] } }]);
  assert.deepEqual(found(await answersWithNoLease(address, declaration)), [
    [false, 'with no lease, GET /health is answered 503 "{\\"status\\":\\"ok\\"}"'],
    [false, 'with no lease, GET /registry/v0.1/servers is answered 200 "{\\"servers\\":[{\\"server\\":{\\"name\\":\\"art.agentic-research/cloister/code\\"}}]}"'],
    [true, "with no lease, GET /identity/health is answered 200"],
    [false, 'with no lease, POST /mcp is answered 503 "CA bundle unavailable"'],
    [false, 'with no lease, POST /more is answered 503 "{\\"error\\":{\\"code\\":-32001,\\"message\\":\\"CA bundle unavailable\\"}}"'],
  ]);
});

test("the answers a gateway should give are each taken, and only a route whose answer is known is asked", async (t) => {
  const refusal = { jsonrpc: "2.0", id: null, error: { code: -32005, message: "CA bundle unavailable" } };
  const answers = {
    "GET /up": [200, '{"status":"ok"}'],
    "GET /registry/v0.1/servers": [200, JSON.stringify({ servers: ["code", "far"].map((name) => ({ server: { name: `art.agentic-research/cloister/${name}` } })) })],
    "GET /who/health": [200, "ok"],
    "POST /tools": [503, JSON.stringify(refusal)],
  };
  const asked = [];
  const address = await serving(t, ({ method, url }) => {
    asked.push(`${method} ${url}`);
    return answers[`${method} ${url}`] ?? [404, ""];
  });
  const declaration = declaring(["/up", HEALTH], ["/peers", { disclosure: null }], ["/registry", REGISTRY], ["/other", proxied("OTHER")], ["/who", proxied("NOTME")], ["/tools", TOOLS]);
  assert.deepEqual(await answersWithNoLease(address, declaration), [
    { ok: true, line: "with no lease, GET /up is answered 200" },
    { ok: true, line: "with no lease, GET /registry/v0.1/servers is answered 200" },
    { ok: true, line: "with no lease, GET /who/health is answered 200" },
    { ok: true, line: "with no lease, POST /tools is answered 503" },
  ]);
  assert.deepEqual(asked, Object.keys(answers));
});

test("a request nothing answers is named with why", async () => {
  assert.deepEqual(await answersWithNoLease("unix:/nowhere/gateway.sock", declaring(["/health", HEALTH], ["/mcp", TOOLS])), [
    { ok: false, line: "with no lease, GET /health is not answered: ENOENT" },
    { ok: false, line: "with no lease, POST /mcp is not answered: ENOENT" },
  ]);
});
