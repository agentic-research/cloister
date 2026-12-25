// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { routeAnswerers } from "../../src/manifest/route-claims.ts";
import { instantiate } from "../../src/manifest/runtime.ts";
import type { Gateway } from "../../src/manifest/types.ts";
import { Router } from "../../src/router.ts";
import type { Env } from "../../src/types.ts";
import { claimedPath, ROUTE_KINDS } from "../helpers/route-claims.ts";
import { shippedGateway } from "../helpers/shipped-gateway.ts";
import { wholeAnswer } from "../helpers/whole-answer.ts";

// The requests the gateway relays whole (src/routes/relay.ts; ADR-0002,
// amended 2026-12-25): each goes to the peer its route declares and to
// no other place, that peer answers it, and where it gives no answer the
// gateway answers 502 (RFC 9110 §15.6.3). gen/test/
// emit-workerd-code.test.mjs asks on the wire, of a peer that redirects, of
// ones that are not there and of ones that end the connection.

/** This repository's gateway, with a route of each kind it does not declare: every kind there is. */
const EVERY_KIND: Gateway = {
  ...shippedGateway,
  routes: [
    ...shippedGateway.routes,
    { path: "/proxy", kind: { httpProxy: { urlBinding: "PROXIED", stripPrefix: "/proxy" } } },
    { path: "/", kind: { tenantDispatch: { tenants: [
      { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ALICE" },
      { name: "bob", mode: "path-prefix", matchValue: "/t/bob", binding: "T_BOB" },
    ] } } },
  ],
};

/** Each relay: where a client reaches it, the binding its request goes through, and where the peer there is. */
const RELAYS = [
  ["notme", "https://gateway.example/identity", "NOTME", "http://localhost"],
  ["an httpProxy's upstream", "https://gateway.example/proxy", "PROXIED", "https://upstream.example"],
  ["a tenant named by its host", "https://alice.example", "T_ALICE", "http://localhost"],
  ["a tenant named by a path", "https://gateway.example/t/bob", "T_BOB", "http://localhost"],
] as const;

type Peer = (request: Request) => Promise<Response>;

/** What the gateway of `declared` answers when `peer` is behind each binding it relays through. */
function gatewayReaching(peer: Peer, declared: Gateway = EVERY_KIND): Peer {
  // An httpProxy's peer is named by a URL, and reached by the Worker's own fetch.
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => peer(new Request(input, init)));
  const bound = Object.assign({}, env, {
    NOTME: { fetch: peer }, T_ALICE: { fetch: peer }, T_BOB: { fetch: peer }, PROXIED: "https://upstream.example",
  }) as Env;
  const router = new Router(instantiate(declared));
  return (request) => router.handle(request, bound, createExecutionContext());
}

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
  it("is answered, whatever its kind of route, when no peer the gateway relays to answers", async () => {
    expect(new Set(EVERY_KIND.routes.map(({ kind }) => Object.keys(kind)[0]))).toEqual(ROUTE_KINDS);
    const ask = gatewayReaching(() => Promise.reject(new Error("Network connection lost.")));
    for (const { methods, host, pathname } of EVERY_KIND.routes.flatMap(routeAnswerers).flatMap(({ claims }) => claims)) {
      for (const method of methods === "any" ? ["GET", "POST"] : methods) {
        const url = `https://${host ?? "gateway.example"}${claimedPath(pathname)}`;
        await expect(ask(new Request(url, { method })), `${method} ${url}`).resolves.toBeInstanceOf(Response);
      }
    }
  });
});
