// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The names a gateway answers to (ADR-0002, amended 2026-12-26; threat model
// §6.7).
//
// First which names are the gateway's (`unnamedHost`): the ones every gateway
// has, its placement's and its operator's. Then a gateway with a route of
// every kind, at each path its routes claim, asked by a host that is none of
// them, by a `Host` that says more than one (`requestedHost`), and by a
// tenant's. What the built gateway does with each form of `Host` workerd hands
// on is tried on the wire, in gen/test/emit-workerd-code.test.mjs.

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { ownOrigin, unnamedHost } from "../../src/routes/gateway-names.ts";
import type { Env } from "../../src/types.ts";
import { CLAIMED, gatewayReaching } from "../helpers/every-kind.ts";
import { NOT_FOUND, wholeAnswer } from "../helpers/whole-answer.ts";

/** What is said of a request a client sends to `https://<host>/a` by a gateway with these settings. */
const said = (host: string, settings: Partial<Env> = {}) =>
  unnamedHost(new URL(new Request(`https://${host}/a`).url).hostname, settings as Env);

describe("the origin a gateway names itself by", () => {
  it.each([
    ["http://localhost:8787/.well-known/mcp-registry", "http://localhost:8787"],
    ["https://gateway.example/oauth/token?x=1",         "https://gateway.example"],
    ["http://[::1]:8787/",                             "http://[::1]:8787"],
  ])("is the one %s was asked at, its port with it", (url, origin) => {
    expect(ownOrigin(new Request(url))).toBe(origin);
  });
});

describe("the names a gateway answers to", () => {
  it.each([
    // An address, however the client writes one: a URL parser writes them all alike.
    "127.0.0.1", "127.0.0.1:8787", "10.1.2.3", "203.0.113.5", "127.1", "2130706433", "0x7f.0.0.1",
    "[::1]", "[::1]:8787", "[2001:db8::1]", "[::ffff:127.0.0.1]",
    "localhost", "localhost:8787", "LOCALHOST",
  ])("hold %s whatever the settings are", (host) => {
    for (const setting of [undefined, null, "", " , ", "app.example"]) {
      expect(said(host, { ALLOWED_HOSTS: setting, CLOISTER_NAMES: setting }), `${setting}`).toBeUndefined();
    }
  });

  it.each([
    "gateway.example", "x", "localhost.", "app.localhost", "localhost.example", "127.0.0.1.example",
  ])("do not hold %s, which the settings do not name", (host) => {
    for (const setting of [undefined, null, "", " , "]) {
      expect(said(host, { ALLOWED_HOSTS: setting, CLOISTER_NAMES: setting }), `${setting}`).toEqual({ host });
    }
  });

  it.each(["ALLOWED_HOSTS", "CLOISTER_NAMES"] as const)("hold each host %s names, at any port, and no other", (setting) => {
    const settings = { [setting]: " app.example ,, xn--bcher-kva.example,gateway" };
    for (const host of ["app.example", "app.example:8787", "APP.example", "b\u00fccher.example", "gateway"]) {
      expect(said(host, settings), host).toBeUndefined();
    }
    for (const host of ["example", "api.app.example", "app.example.org", "app.example."]) {
      expect(said(host, settings), host).toEqual({ host });
    }
  });

  it("hold what each of the two settings names when both name one", () => {
    const settings = { ALLOWED_HOSTS: "app.example", CLOISTER_NAMES: "cloister-router" };
    expect([said("app.example", settings), said("cloister-router", settings)]).toEqual([undefined, undefined]);
    expect(said("router", settings)).toEqual({ host: "router" });
  });

  it.each([
    "App.example", "app.example:8787", "https://app.example", "app.example/", "user@app.example", "app.example other.example",
    "*.app.example", ".app.example", "app..example", "b\u00fccher.example", "*:8787", "0x7f.0.0.1",
  ])("are named by no entry that is no host, as %j is, and the refusal says which it was", (entry) => {
    for (const setting of ["ALLOWED_HOSTS", "CLOISTER_NAMES"] as const) {
      const settings = { [setting]: `${entry},named.example` };
      for (const host of ["app.example", "api.app.example", "xn--bcher-kva.example"]) {
        expect(said(host, settings), host).toEqual({ host, not_hosts: [entry] });
      }
      expect(said("named.example", settings)).toBeUndefined();
    }
  });

  it("hold every host when ALLOWED_HOSTS is a * alone, and a * beside another entry, or in CLOISTER_NAMES, names none", () => {
    for (const host of ["gateway.example", "x", "app.localhost"]) {
      expect(said(host, { ALLOWED_HOSTS: " * " }), host).toBeUndefined();
      expect(said(host, { ALLOWED_HOSTS: "*,app.example" }), host).toEqual({ host, not_hosts: ["*"] });
      expect(said(host, { ALLOWED_HOSTS: "*,*" }), host).toEqual({ host, not_hosts: ["*", "*"] });
      expect(said(host, { CLOISTER_NAMES: "*" }), host).toEqual({ host, not_hosts: ["*"] });
    }
    // A URL parser takes a pattern for a name, so a request can be for one.
    expect(said("*.app.example", { ALLOWED_HOSTS: "*.app.example,named.example" })).toEqual({ host: "*.app.example", not_hosts: ["*.app.example"] });
  });
});

let warn: MockInstance;
/** The lines the gateway has logged as warnings since it was last asked for them. */
const warned = (): unknown[] => {
  const lines = warn.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown);
  warn.mockClear();
  return lines;
};

/** The request `asked` of a gateway, sent to `host` in place of the name it was asked by. */
const sentTo = (host: string, { method, url }: { readonly method: string; readonly url: string }): Request => {
  const elsewhere = new URL(url);
  elsewhere.hostname = host;
  return new Request(elsewhere, { method, body: method === "POST" ? "{}" : null });
};

describe("a request for a host that is none of the gateway's names", () => {
  beforeEach(() => { warn = vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("gets the gateway's one 404 at every path a route of any kind claims, by every method, and no route sees it", async () => {
    const relayed: string[] = [];
    const ask = gatewayReaching(async (request) => {
      relayed.push(request.url);
      return new Response("a peer's");
    });
    expect(CLAIMED.length).toBeGreaterThan(20);
    for (const claimed of CLAIMED) {
      const which = `${claimed.method} ${claimed.url}`;
      const request = sentTo("elsewhere.example", claimed);
      expect(await wholeAnswer(await ask(request)), which).toEqual(NOT_FOUND);
      expect(request.bodyUsed, which).toBe(false);
      expect(warned(), which).toEqual([{ target: "router", op: "name", outcome: "refused", host: "elsewhere.example" }]);
    }
    expect(relayed).toEqual([]);
  });

  it("is one whose URL cannot be read, too, whatever the settings name", async () => {
    // workerd makes a request's URL of the `Host` it was sent, a port no port can be included.
    for (const ALLOWED_HOSTS of ["", "*", "localhost"]) {
      const request = new Request("https://localhost/health");
      Object.defineProperty(request, "url", { value: "http://localhost:99999/health" });
      const ask = gatewayReaching(async () => new Response("a peer's"), undefined, { ALLOWED_HOSTS });
      expect(await wholeAnswer(await ask(request)), ALLOWED_HOSTS).toEqual(NOT_FOUND);
      expect(warned(), ALLOWED_HOSTS).toEqual([{ target: "router", op: "name", outcome: "refused", host: null }]);
    }
  });

  it.each([
    "localhost/health", "localhost/", "localhost?health", "localhost#health", "localhost\\health", "user@localhost", "@localhost", "local\thost",
    // Two of the field, as the runtime joins them.
    "localhost/, gateway.example", "gateway.example, user@localhost", "localhost, gateway.example",
    "alice.example/health", "user@alice.example",
  ])("is one whose Host says more than a host and a port, as %j does, by whichever name it holds", async (host) => {
    const relayed: string[] = [];
    const peer = async (request: Request) => {
      relayed.push(request.url);
      return new Response("a peer's");
    };
    const ask = gatewayReaching(peer, undefined, { ALLOWED_HOSTS: "*", T_ALICE: { fetch: peer } } as unknown as Partial<Env>);
    const request = new Request("https://localhost/health", { headers: { host } });
    // workerd writes the URL from the field's text, and reads none of it.
    Object.defineProperty(request, "url", { value: `http://${host}/health` });
    expect(await wholeAnswer(await ask(request))).toEqual(NOT_FOUND);
    expect(warned()).toEqual([{ target: "router", op: "name", outcome: "refused", host: null }]);
    expect(relayed).toEqual([]);
  });

  it("is not one whose Host is a name of the gateway's and a port", async () => {
    const ask = gatewayReaching(async () => new Response("a peer's"));
    for (const host of ["localhost", "LocalHost:8787", "127.0.0.1:80", "[::1]:8787"]) {
      expect((await ask(new Request(`http://${host}/health`, { headers: { host } }))).status, host).toBe(200);
    }
  });

  it("gets the 404 whether or not a path is there for another method, and an OPTIONS for one too", async () => {
    const ask = gatewayReaching(async () => new Response("a peer's"));
    for (const [method, path] of [["DELETE", "/health"], ["OPTIONS", "/mcp"], ["GET", "/no/such/path"]]) {
      expect(await wholeAnswer(await ask(new Request(`https://elsewhere.example${path}`, { method }))), path).toEqual(NOT_FOUND);
    }
    // By its own name, the first says which methods are served there.
    expect((await ask(new Request("https://gateway.example/health", { method: "DELETE" }))).status).toBe(405);
  });

  it("is logged with each entry of the settings that names nothing", async () => {
    const ask = gatewayReaching(async () => new Response("a peer's"), undefined, { ALLOWED_HOSTS: "https://gateway.example,*.example" });
    expect(await wholeAnswer(await ask(new Request("https://gateway.example/health")))).toEqual(NOT_FOUND);
    expect(warned()).toEqual([
      { target: "router", op: "name", outcome: "refused", host: "gateway.example", not_hosts: ["https://gateway.example", "*.example"] },
    ]);
  });
});

describe("a request for the host of a tenant's row", () => {
  beforeEach(() => { warn = vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  /** alice's row is the last route's, after a route of every other kind. */
  const forAlice = CLAIMED.map((claimed) => ({ which: `${claimed.method} ${claimed.url}`, request: () => sentTo("alice.example", claimed) }));

  it("is that tenant's at every path a route of any kind claims, by every method, and no other route sees it", async () => {
    const elsewhere: string[] = [];
    const alices: string[] = [];
    const ask = gatewayReaching(async (request) => {
      elsewhere.push(request.url);
      return new Response("another peer's");
    }, undefined, { T_ALICE: { fetch: async (request: Request) => {
      alices.push(`${request.method} ${new URL(request.url).pathname}`);
      return new Response(request.method === "HEAD" ? null : "alice's");
    } } } as unknown as Partial<Env>);
    for (const { which, request } of forAlice) {
      const asked = request();
      const answer = await ask(asked);
      expect([answer.status, await answer.text()], which).toEqual([200, asked.method === "HEAD" ? "" : "alice's"]);
      expect(alices.splice(0), which).toEqual([`${asked.method} ${new URL(asked.url).pathname}`]);
    }
    expect(elsewhere).toEqual([]);
    expect(warned()).toEqual([]);
  });

  it("is answered at each of those as one for a host no row names, when the row's binding is not wired", async () => {
    const ask = gatewayReaching(async () => new Response("a peer's"), undefined, { T_ALICE: undefined } as Partial<Env>);
    for (const { which, request } of forAlice) {
      expect(await wholeAnswer(await ask(request())), which).toEqual(NOT_FOUND);
    }
  });
});
