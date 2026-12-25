// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpProxyRoute } from "../../src/routes/http-proxy.ts";
import type { Env } from "../../src/types.ts";
import { NOT_FOUND, wholeAnswer } from "../helpers/whole-answer.ts";

// Where an httpProxy route's request goes (src/routes/http-proxy.ts;
// ADR-0002, amended 2026-12-25): the URL its binding holds, with what is left
// of the client's path and query beneath it. test/routes/relay.test.ts holds
// what every relay does with the request and with its answer.

afterEach(() => {
  vi.restoreAllMocks();
});

/** What a route at `path` that strips `stripPrefix` answers a GET of `target`, and each URL it asks, when `upstream` is bound. */
async function proxied({ upstream, target, path = "/proxy", stripPrefix = "/proxy" }: {
  upstream: unknown; target: string; path?: string; stripPrefix?: string;
}): Promise<{ answer: Response; asked: string[] }> {
  const asked: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    asked.push(new Request(input, init).url);
    return new Response("the upstream's");
  });
  const bound = Object.assign({}, env, { UPSTREAM_URL: upstream }) as Env;
  const answer = await new HttpProxyRoute(path, "UPSTREAM_URL", stripPrefix)
    .handle(new Request(`https://gateway.example${target}`), bound);
  return { answer, asked };
}

describe("an httpProxy's request", () => {
  it.each([
    ["https://upstream.example", "/proxy", "https://upstream.example/"],
    ["https://upstream.example", "/proxy/", "https://upstream.example/"],
    ["https://upstream.example/", "/proxy/a/b?c=d", "https://upstream.example/a/b?c=d"],
    ["https://upstream.example/api", "/proxy", "https://upstream.example/api"],
    ["https://upstream.example/api", "/proxy/", "https://upstream.example/api/"],
    ["https://upstream.example/api", "/proxy/a/b?c=d", "https://upstream.example/api/a/b?c=d"],
    ["https://upstream.example/api/", "/proxy/a", "https://upstream.example/api/a"],
    ["https://upstream.example/api", "/proxy//other.example/a", "https://upstream.example/api//other.example/a"],
    ["http://localhost:3000", "/proxy/a", "http://localhost:3000/a"],
    // The binding's URL is read as a URL parser reads it.
    ["HTTPS://Upstream.Example:443/x/../api", "/proxy/a", "https://upstream.example/api/a"],
  ])("of %s for %s is made at %s", async (upstream, target, url) => {
    const { answer, asked } = await proxied({ upstream, target });
    expect(await answer.text()).toBe("the upstream's");
    expect(asked).toEqual([url]);
  });

  it.each([
    ["/proxy/v1", "/proxy", "/proxy/v1/a", "/v1/a"],
    ["/proxy/v1", "", "/proxy/v1/a", "/proxy/v1/a"],
    ["/proxy/v1", "/", "/proxy/v1/a", "/proxy/v1/a"],
    ["/", "", "/a", "/a"],
  ])("through a route at %s that strips %j, for %s, asks for %s", async (path, stripPrefix, target, reached) => {
    const { asked } = await proxied({ upstream: "https://upstream.example", path, stripPrefix, target });
    expect(asked).toEqual([`https://upstream.example${reached}`]);
  });

  it("is made of nothing outside the prefix the route strips", async () => {
    const { answer, asked } = await proxied({ upstream: "https://upstream.example", target: "/proxyx/a" });
    expect(await wholeAnswer(answer)).toEqual(NOT_FOUND);
    expect(asked).toEqual([]);
  });

  const NO_TEXT = "the binding holds no text";
  const NO_UPSTREAM = "its text is not an http or https URL with no username, password, query or fragment";
  it.each([
    [undefined, NO_TEXT],
    ["", NO_TEXT],
    [{ fetch: () => {} }, NO_TEXT],
    ["upstream.example", NO_UPSTREAM],
    ["//upstream.example", NO_UPSTREAM],
    ["ftp://upstream.example", NO_UPSTREAM],
    ["ws://upstream.example", NO_UPSTREAM],
    ["file:///upstream", NO_UPSTREAM],
    ["https://user@upstream.example", NO_UPSTREAM],
    ["https://:password@upstream.example", NO_UPSTREAM],
    ["https://upstream.example/?a=b", NO_UPSTREAM],
    ["https://upstream.example/?", NO_UPSTREAM],
    ["https://upstream.example/#a", NO_UPSTREAM],
    ["https://upstream.example/#", NO_UPSTREAM],
  ])("is not made when its binding holds %j, and the log says why without repeating it", async (upstream, reason) => {
    const logged: unknown[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => {
      logged.push(JSON.parse(line));
    });
    const { answer, asked } = await proxied({ upstream, target: "/proxy/a" });
    expect([answer.status, await answer.text()]).toEqual([503, "manifest: UPSTREAM_URL not configured"]);
    expect(asked).toEqual([]);
    expect(logged).toEqual([
      { target: "http_proxy", op: "read_upstream", outcome: "misconfigured", binding: "UPSTREAM_URL", reason },
    ]);
  });
});
