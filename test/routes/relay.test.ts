// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { CLAIMED, gatewayReaching } from "../helpers/every-kind.ts";
import { ROUTE_KINDS } from "../helpers/route-claims.ts";
import { shippedGateway } from "../helpers/shipped-gateway.ts";
import { wholeAnswer } from "../helpers/whole-answer.ts";

// The requests the gateway relays whole (src/routes/relay.ts; ADR-0002,
// amended 2026-12-25 and 2026-12-26): each goes to the peer its route declares
// and to no other place, that peer answers it, and where it gives no answer the
// gateway answers 502 (RFC 9110 §15.6.3). What a message says of the connection
// it came on goes no further, either way. gen/test/emit-workerd-code.test.mjs
// asks on the wire, of a peer that redirects, of ones that are not there, of
// ones that end the connection and of one that answers before its answer.

/** Each relay: where a client reaches it, the binding its request goes through, and where the peer there is. */
const RELAYS = [
  ["notme", "https://gateway.example/identity", "NOTME", "http://localhost"],
  ["an httpProxy's upstream", "https://gateway.example/proxy", "PROXIED", "https://upstream.example"],
  ["a tenant named by its host", "https://alice.example", "T_ALICE", "http://localhost"],
  ["a tenant named by a path", "https://gateway.example/t/bob", "T_BOB", "http://localhost"],
] as const;

let logged: unknown[];
beforeEach(() => {
  logged = [];
  vi.spyOn(console, "error").mockImplementation((line: string) => {
    logged.push(JSON.parse(line));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a request the gateway relays", () => {
  it.each(RELAYS)("to %s is handed on whole, and answered by the peer there", async (_what, at, _binding, peer) => {
    const answer = new Response("made", { status: 201 });
    const asked: unknown[] = [];
    const ask = gatewayReaching(async (request) => {
      asked.push([request.method, request.url, request.headers.get("x-from"), await request.text()]);
      return answer;
    });
    const request = new Request(`${at}/a/b?c=d`, { method: "POST", headers: { "x-from": "the client" }, body: "make" });
    expect(await ask(request)).toBe(answer);
    expect(asked).toEqual([["POST", `${peer}/a/b?c=d`, "the client", "make"]]);
    expect(logged).toEqual([]);
  });

  it.each(RELAYS)("to %s goes to that peer alone, whatever its path says", async (_what, at, _binding, peer) => {
    const asked: string[] = [];
    const ask = gatewayReaching(async (request) => {
      asked.push(request.url);
      return new Response("the peer's");
    });
    const paths = [
      "//other.example/a",
      "///other.example/a",
      "//user@other.example:8443/a?b=//other.example",
      "/https://other.example/a",
      "/@other.example/a",
      "/:8443/a",
      "/.other.example/a",
      "/..%2fother.example/a",
    ];
    for (const path of paths) expect(await (await ask(new Request(`${at}${path}`))).text(), path).toBe("the peer's");
    expect(asked).toEqual(paths.map((path) => `${peer}${path}`));
  });

  it.each(RELAYS)("to %s follows no redirect: the peer's is the answer", async (_what, at) => {
    const answer = new Response(null, { status: 307, headers: { location: "https://other.example/a" } });
    const asked: string[] = [];
    const ask = gatewayReaching(async (request) => {
      asked.push(request.redirect);
      return answer;
    });
    expect(await ask(new Request(`${at}/a`, { redirect: "follow" }))).toBe(answer);
    expect(asked).toEqual(["manual"]);
  });

  it.each([
    ["/identity", { serviceBindingProxy: { binding: "NOTME", stripPrefix: "" } }, "http://localhost/identity/a?b"],
    ["/proxy", { httpProxy: { urlBinding: "PROXIED", stripPrefix: "" } }, "https://upstream.example/proxy/a?b"],
  ])("by the proxy at %s keeps the path the route declares no prefix of", async (path, kind, reached) => {
    const asked: string[] = [];
    const ask = gatewayReaching(async (request) => {
      asked.push(request.url);
      return new Response(null, { status: 204 });
    }, { ...shippedGateway, routes: [{ path, kind }] });
    expect((await ask(new Request(`https://gateway.example${path}/a?b`))).status).toBe(204);
    expect(asked).toEqual([reached]);
  });

  it.each(RELAYS)("to %s carries every field but the client's connection's own", async (_what, at) => {
    const asked: unknown[] = [];
    const ask = gatewayReaching(async (request) => {
      asked.push([...request.headers], await request.text());
      return new Response("made");
    });
    await ask(new Request(`${at}/a`, {
      method: "POST",
      headers: [
        ["authorization", "Signet abc"],
        ["connection", "keep-alive, X-Hop, x-absent"],
        ["content-type", "text/plain"],
        ["expect", "100-continue"],
        ["keep-alive", "timeout=5"],
        ["proxy-authorization", "Basic eA=="],
        ["proxy-connection", "keep-alive"],
        ["te", "trailers"],
        ["upgrade", "h2c"],
        ["x-hop", "1"],
        ["x-kept", "2"],
      ],
      body: "make",
    }));
    expect(asked).toEqual([
      [["authorization", "Signet abc"], ["content-type", "text/plain"], ["x-kept", "2"]],
      "make",
    ]);
  });

  it.each(RELAYS)("to %s is answered with every field but the peer's connection's own", async (_what, at) => {
    const ask = gatewayReaching(async () => new Response("slow down", {
      status: 429,
      statusText: "As It Says",
      headers: [
        ["connection", "keep-alive, X-Hop"],
        ["content-type", "text/plain"],
        ["keep-alive", "timeout=5"],
        ["proxy-authenticate", "Basic"],
        ["set-cookie", "a=1"],
        ["set-cookie", "b=2"],
        ["x-hop", "1"],
        ["x-kept", "2"],
      ],
    }));
    const answer = await ask(new Request(`${at}/a`));
    expect([answer.status, answer.statusText, await answer.text()]).toEqual([429, "As It Says", "slow down"]);
    expect([...answer.headers]).toEqual([
      ["content-type", "text/plain"], ["set-cookie", "a=1"], ["set-cookie", "b=2"], ["x-kept", "2"],
    ]);
    expect(logged).toEqual([]);
  });

  it.each(RELAYS)("for a WebSocket, to %s, opens one from the client to the peer", async (_what, at) => {
    const asked: unknown[] = [];
    const ask = gatewayReaching(async (request) => {
      asked.push([...request.headers]);
      const { 0: gateways, 1: peers } = new WebSocketPair();
      peers.accept();
      peers.addEventListener("message", ({ data }) => peers.send(`heard ${data}`));
      return new Response(null, { status: 101, webSocket: gateways, headers: { connection: "Upgrade", "x-kept": "1" } });
    });
    const answer = await ask(new Request(`${at}/a`, {
      headers: { connection: "Upgrade, X-Hop", upgrade: "WebSocket", "x-hop": "1", "sec-websocket-protocol": "chat" },
    }));
    expect(asked).toEqual([[["sec-websocket-protocol", "chat"], ["upgrade", "websocket"]]]);
    expect([answer.status, [...answer.headers]]).toEqual([101, [["x-kept", "1"]]]);
    const client = answer.webSocket;
    assert(client, "the answer opens no WebSocket");
    client.accept();
    const heard = new Promise((message) => client.addEventListener("message", ({ data }) => message(data)));
    client.send("hello");
    expect(await heard).toBe("heard hello");
    client.close();
  });

  it.each(RELAYS)("to %s is answered 502 when all the peer gave is an interim response, and nothing of it returns", async (_what, at, binding) => {
    // One workerd's `fetch` gives, and no code can make: the constructor takes a status from 200.
    const ask = gatewayReaching(async () => Object.defineProperty(new Response("what follows it"), "status", { value: 103 }));
    expect(await wholeAnswer(await ask(new Request(`${at}/a`)))).toEqual({
      status: 502, headers: { "content-type": "text/plain;charset=UTF-8" }, content: "bad gateway",
    });
    expect(logged).toEqual([
      { target: "relay", op: "request", outcome: "unreached", binding, err_type: "InterimResponse" },
    ]);
  });

  it.each(RELAYS)("to %s is answered 502 when it fails, and the log names the binding and nothing of the request", async (_what, at, binding, peer) => {
    const ask = gatewayReaching(() => Promise.reject(new TypeError(`cannot load ${peer}/a/b?c=d`)));
    expect(await wholeAnswer(await ask(new Request(`${at}/a/b?c=d`)))).toEqual({
      status: 502, headers: { "content-type": "text/plain;charset=UTF-8" }, content: "bad gateway",
    });
    expect(logged).toEqual([
      { target: "relay", op: "request", outcome: "unreached", binding, err_type: "TypeError" },
    ]);
  });
});

describe("a request a route takes", () => {
  it("is one of every kind of route", () => {
    expect(new Set(CLAIMED.map(({ kind }) => kind))).toEqual(ROUTE_KINDS);
  });

  it("is answered, whatever its kind of route, when no peer the gateway relays to answers", async () => {
    const ask = gatewayReaching(() => Promise.reject(new Error("Network connection lost.")));
    for (const { method, url } of CLAIMED) {
      await expect(ask(new Request(url, { method })), `${method} ${url}`).resolves.toBeInstanceOf(Response);
    }
  });

  it("is answered, whatever its kind of route, with nothing a peer says of its connection, and no interim response", async () => {
    let asked = 0;
    const said = () => new Response("its own", { headers: { connection: "X-Hop", "proxy-authenticate": "Basic", "x-hop": "1" } });
    // One workerd's `fetch` gives, and no code can make: the constructor takes a status from 200.
    const interim = () => Object.defineProperty(new Response("what follows it"), "status", { value: 103 });
    for (const peers of [said, interim]) {
      const ask = gatewayReaching(async () => {
        asked += 1;
        return peers();
      });
      for (const { method, url } of CLAIMED) {
        const answer = await ask(new Request(url, { method }));
        const connections = ["connection", "proxy-authenticate", "x-hop"].filter((name) => answer.headers.has(name));
        expect([answer.status >= 200, connections], `${method} ${url}`).toEqual([true, []]);
      }
    }
    expect(asked).toBeGreaterThanOrEqual(2 * RELAYS.length);
  });
});
