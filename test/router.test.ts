/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { createExecutionContext } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import type { Claim } from "../src/manifest/route-claims.ts";
import { claimMatcher, Router, type EdgeRoute } from "../src/router.ts";
import type { Env } from "../src/types.ts";
import { NOT_FOUND, notAllowed, wholeAnswer } from "./helpers/whole-answer.ts";

// ── Helpers ────────────────────────────────────────────────────────────────
//
// Pure unit tests for Router. EdgeRoute matching/handling logic lives on the
// concrete route classes; Router only orchestrates first-match-wins, and the
// 405 or 404 a request no route takes is answered.

function req(url: string, init?: RequestInit): Request {
  return new Request(url, init);
}

function fakeEnv(): Env {
  return {} as Env;
}

const route = (overrides: Partial<EdgeRoute>): EdgeRoute => ({
  claims: [],
  match: () => true,
  handle: async () => new Response("default"),
  ...overrides,
});

/** A route that answers `claims` as the gateway's do, and records what it is handed. */
function claiming(...claims: Claim[]): { route: EdgeRoute; handled: string[] } {
  const handled: string[] = [];
  const handle = async (request: Request): Promise<Response> => {
    handled.push(`${request.method} ${new URL(request.url).pathname}`);
    return new Response("handled");
  };
  return { route: { claims, match: claimMatcher(claims.filter((claim) => claim.host === undefined)), handle }, handled };
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("Router", () => {
  it("answers the gateway's one 404 when no route matches", async () => {
    const router = new Router([route({ match: () => false })]);
    const res = await router.handle(req("http://localhost/missing"), fakeEnv(), createExecutionContext());
    expect(await wholeAnswer(res)).toEqual(NOT_FOUND);
  });

  it("answers the gateway's one 404 for an empty route table", async () => {
    const router = new Router([]);
    const res = await router.handle(req("http://localhost/anything"), fakeEnv(), createExecutionContext());
    expect(await wholeAnswer(res)).toEqual(NOT_FOUND);
  });

  it("dispatches to the only matching route", async () => {
    const router = new Router([
      route({ match: () => true, handle: async () => new Response("hit", { status: 200 }) }),
    ]);
    const res = await router.handle(req("http://localhost/"), fakeEnv(), createExecutionContext());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hit");
  });

  it("first match wins — earlier route shadows later identical match", async () => {
    const router = new Router([
      route({ match: () => true, handle: async () => new Response("first") }),
      route({ match: () => true, handle: async () => new Response("second") }),
    ]);
    const res = await router.handle(req("http://localhost/"), fakeEnv(), createExecutionContext());
    expect(await res.text()).toBe("first");
  });

  it("skips non-matching routes and uses next match", async () => {
    const router = new Router([
      route({ match: () => false, handle: async () => new Response("skipped") }),
      route({ match: () => true,  handle: async () => new Response("used") }),
    ]);
    const res = await router.handle(req("http://localhost/"), fakeEnv(), createExecutionContext());
    expect(await res.text()).toBe("used");
  });

  it("passes env through to the matching route", async () => {
    let seen: Env | null = null;
    const router = new Router([
      route({ handle: async (_r, env) => { seen = env; return new Response("ok"); } }),
    ]);
    const stub = { ROSARY_MCP_URL: "x", SIGNET_URL: "y" } as Env;
    await router.handle(req("http://localhost/"), stub, createExecutionContext());
    expect(seen).toBe(stub);
  });

  it("propagates the request unchanged to the route", async () => {
    let seen: Request | null = null;
    const router = new Router([
      route({ handle: async (r) => { seen = r; return new Response("ok"); } }),
    ]);
    const incoming = req("http://localhost/path?q=1", { method: "POST" });
    await router.handle(incoming, fakeEnv(), createExecutionContext());
    expect(seen).toBe(incoming);
  });
});

// RFC 9110 §15.5.6: a path the gateway serves, asked by a method it does not
// serve there, is told which it does (ADR-0002, amended 2026-12-25).
describe("Router, asked by a method no route takes at the path", () => {
  // Two routes that answer one path by a method in common, neither's in order.
  const write = claiming({ methods: ["PUT", "GET"], pathname: "/a/:name" }, { methods: ["POST"], pathname: "/b" });
  const page = claiming({ methods: ["HEAD", "GET"], pathname: "/a/:name" }, { methods: ["GET", "HEAD"], pathname: "/c/page" });
  const proxy = claiming({ methods: "any", pathname: "/c/*" });
  const router = new Router([write.route, page.route, proxy.route]);
  const ask = (method: string, path: string): Promise<Response> =>
    router.handle(req(`http://localhost${path}`, { method }), fakeEnv(), createExecutionContext());

  it.each([
    ["DELETE", "/a/b", ["GET", "HEAD", "PUT"]],
    ["OPTIONS", "/a/b", ["GET", "HEAD", "PUT"]],
    // A method is case-sensitive (RFC 9110 §9.1).
    ["patch", "/a/b", ["GET", "HEAD", "PUT"]],
    ["GET", "/b", ["POST"]],
  ])("answers %s %s 405, naming every method the routes take there, each once and in order: %s", async (method, path, methods) => {
    expect(await wholeAnswer(await ask(method, path))).toEqual(notAllowed(...methods));
  });

  it.each([["GET", "/a"], ["GET", "/a/b/c"], ["DELETE", "/d"]])(
    "answers %s %s 404: no route takes the path by any method",
    async (method, path) => {
      expect(await wholeAnswer(await ask(method, path))).toEqual(NOT_FOUND);
    },
  );

  it("hands no route a request it refuses, and a route each one it takes", async () => {
    for (const [method, path] of [["DELETE", "/a/b"], ["GET", "/b"], ["GET", "/d"]]) await ask(method, path);
    expect([write.handled, page.handled, proxy.handled]).toEqual([[], [], []]);

    // The proxy takes every method, so it is asked for the page's path by one the page does not take.
    for (const [method, path] of [["GET", "/a/b"], ["HEAD", "/a/b"], ["POST", "/b"], ["GET", "/c/page"], ["DELETE", "/c/page"]]) {
      expect(await (await ask(method, path)).text()).toBe("handled");
    }
    expect([write.handled, page.handled, proxy.handled]).toEqual([
      ["GET /a/b", "POST /b"], ["HEAD /a/b", "GET /c/page"], ["DELETE /c/page"],
    ]);
  });

  it("gives a route every request for a host its claim names, before any route that names none, and none of its others", async () => {
    const everywhere = claiming({ methods: "any", pathname: "/*" });
    const tenants = claiming({ methods: "any", host: "a.example", pathname: "/*" }, { methods: ["GET"], pathname: "/t/b" });
    const router = new Router([everywhere.route, tenants.route]);
    const send = (method: string, url: string) => router.handle(new Request(url, { method }), {} as Env, createExecutionContext());
    for (const [method, url] of [["GET", "https://a.example/"], ["DELETE", "https://A.example:8443/t/b?q"], ["GET", "https://localhost/t/b"]]) {
      expect(await (await send(method, url)).text()).toBe("handled");
    }
    expect([everywhere.handled, tenants.handled]).toEqual([["GET /t/b"], ["GET /", "DELETE /t/b"]]);
  });
});
