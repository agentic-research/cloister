/// <reference types="@cloudflare/vitest-pool-workers/types" />
/**
 * Tests for McpProxyToolBackend's dynamic tools/list path (ADR-0006).
 *
 * Scope:
 *   - Static behavior unchanged when dynamicTools is falsy
 *   - Derived catalog populated from upstream tools/list, names re-prefixed
 *   - TTL cache: second call within window does not re-fetch
 *   - Concurrent first-fetches share an in-flight Promise (no thundering
 *     herd), which the runtime is handed to see through, and an upstream that
 *     does not answer is given up on
 *   - A listing that comes in pages is read whole, or not taken
 *   - Asserted overrides Derived on name collision
 *   - stripPrefix removes prefix from tool name on tools/call forward
 *   - Upstream failure leaves Asserted catalog as fallback, and is recorded
 *     with why; so is a roots notification or a reverse-RPC answer the
 *     upstream was not given; a body the proxy does not read is let go of
 *   - An answer is read by its media type, as Streamable HTTP writes it: one
 *     JSON-RPC response, or an event stream read as HTML reads one, to the
 *     request's id; any other is refused by name
 *   - Runtime validation rejects dynamicTools + empty handlesPrefix
 *   - Each listed entry is read by MCP's Tool, and listed with the members
 *     the gateway writes; one the definition refuses, or whose name two
 *     entries give, is left out and recorded with why
 */
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { LISTED_TOOL_MEMBERS, McpProxyToolBackend } from "../../src/manifest/backends/mcp-proxy.ts";
import { instantiate } from "../../src/manifest/runtime.ts";
import type { Env } from "../../src/types.ts";
import type { HttpForwardBackend } from "../../src/manifest/types.ts";
import {
  JsonRpcInvocationError, boundedQuote, clientMessageDefinition, definitionRefusal, upstreamRpcRefusal,
} from "../../src/backends.ts";
import mcpSchema from "../../src/generated/mcp/protocol.2026-07-28.json";
import { ANONYMOUS_PEER, resetRootsStateForTests, setRoots } from "../../src/routes/roots-state.ts";
import { ANONYMOUS_REQUEST, heldToTheEnd, requestOf } from "../helpers/after-answer.ts";
import { declared, declaredProxy, type Part } from "../helpers/declared.ts";

// ── Helpers ────────────────────────────────────────────────────────────────

function envWith(url: string): Env {
  return { MACHE_MCP_URL: url } as unknown as Env;
}

const TOOLS_LIST_RESULT = {
  tools: [
    {
      name:        "get_overview",
      description: "structural overview",
      inputSchema: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] },
    },
    {
      name:        "find_callers",
      description: "find symbol callers",
      inputSchema: { type: "object", properties: { symbol: { type: "string" } }, required: ["symbol"] },
    },
  ],
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 0, result: body }), {
    status:  200,
    headers: { "Content-Type": "application/json" },
  });
}

interface MockFetcher {
  fetcher: typeof fetch;
  calls:   Array<{ url: string; method: string; body: unknown }>;
}

/** The records the proxy wrote, each read as the JSON line `logEvent` writes. */
const recorded = (spy: MockInstance<typeof console.warn>) =>
  spy.mock.calls.map((args) => JSON.parse(String(args[0]))).filter((e) => e.target === "mcp_proxy");

/** What names the test backend's upstream in a record (`McpProxyToolBackend.upstreamFields`). */
const UPSTREAM_FIELDS = { prefix: "mache_", serviceBinding: "", urlBinding: "MACHE_MCP_URL" };

/**
 * A body that never ends, which records that it was cancelled: a proxy that
 * read it whole would wait on it for ever.
 */
function endlessBody(cancelled: { value: boolean }): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(controller) { controller.enqueue(new TextEncoder().encode("x")); },
    cancel() { cancelled.value = true; },
  });
}

function mockFetch(respond: (method: string, body: unknown) => Response | Promise<Response>): MockFetcher {
  const calls: MockFetcher["calls"] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method, body });
    return await respond(method, body);
  };
  return { fetcher, calls };
}

// ── Static behavior unchanged ─────────────────────────────────────────────

describe("McpProxyToolBackend — static (dynamicTools=false)", () => {
  it("does not fetch tools/list and returns only the Asserted catalog", async () => {
    const spec = declaredProxy({
      protocolMode: "current",
      urlBinding: "MACHE_MCP_URL",
      tools: [
        { name: "lsp_hover", description: "h", inputSchemaJson: '{"type":"object"}' },
      ],
    });
    const { fetcher, calls } = mockFetch(() => jsonResponse(TOOLS_LIST_RESULT));
    const b = new McpProxyToolBackend(spec, "lsp_", fetcher);

    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST); // should be a no-op
    expect(calls.length).toBe(0);

    const tools = b.tools();
    expect(tools.map(t => t.name)).toEqual(["lsp_hover"]);
  });
});

// ── Derived catalog ───────────────────────────────────────────────────────

describe("McpProxyToolBackend — dynamic (dynamicTools=true)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("fetches tools/list and re-prefixes names with handlesPrefix", async () => {
    const spec = declaredProxy({
      protocolMode: "current",
      urlBinding: "MACHE_MCP_URL",
      tools: [],
      dynamicTools: true,
      stripPrefix:  "mache_",
    });
    const { fetcher, calls } = mockFetch(() => jsonResponse(TOOLS_LIST_RESULT));
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);

    expect(b.tools()).toEqual([]); // empty before refresh

    await b.refreshTools(envWith("http://mache.stub/mcp"), ANONYMOUS_REQUEST);
    expect(calls.length).toBe(1);
    expect(calls[0]!.method).toBe("POST");
    expect((calls[0]!.body as { method: string }).method).toBe("tools/list");

    const tools = b.tools();
    expect(tools.map(t => t.name).sort()).toEqual(["mache_find_callers", "mache_get_overview"]);
    const overview = tools.find(t => t.name === "mache_get_overview")!;
    expect(overview.description).toBe("structural overview");
    expect(overview.inputSchema.required).toEqual(["repo"]);
  });

  it("caches the result for the TTL window — second call does not refetch", async () => {
    let callCount = 0;
    const spec = declaredProxy({
      protocolMode: "current",
      urlBinding: "MACHE_MCP_URL", tools: [], dynamicTools: true, stripPrefix: "mache_",
    });
    const fetcher: typeof fetch = async () => {
      callCount++;
      return jsonResponse(TOOLS_LIST_RESULT);
    };
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);

    await b.refreshTools(envWith("http://mache.stub/"), ANONYMOUS_REQUEST);
    await b.refreshTools(envWith("http://mache.stub/"), ANONYMOUS_REQUEST);
    await b.refreshTools(envWith("http://mache.stub/"), ANONYMOUS_REQUEST);

    expect(callCount).toBe(1);
  });

  it("concurrent first-fetches share an in-flight Promise (no thundering herd)", async () => {
    let callCount = 0;
    let resolveResp: ((r: Response) => void) | null = null;
    const respPromise = new Promise<Response>(r => { resolveResp = r; });

    const spec = declaredProxy({
      protocolMode: "current",
      urlBinding: "MACHE_MCP_URL", tools: [], dynamicTools: true, stripPrefix: "mache_",
    });
    const fetcher: typeof fetch = async () => {
      callCount++;
      return await respPromise;
    };
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);

    // Kick off three concurrent refreshes before the first one resolves.
    const r1 = b.refreshTools(envWith("http://x/"), ANONYMOUS_REQUEST);
    const r2 = b.refreshTools(envWith("http://x/"), ANONYMOUS_REQUEST);
    const r3 = b.refreshTools(envWith("http://x/"), ANONYMOUS_REQUEST);

    // Resolve the underlying fetch.
    resolveResp!(jsonResponse(TOOLS_LIST_RESULT));
    await Promise.all([r1, r2, r3]);

    expect(callCount).toBe(1);
    expect(b.tools().length).toBe(2);
  });

  it("Asserted overrides Derived on name collision", async () => {
    const spec = declaredProxy({
      protocolMode: "current",
      urlBinding: "MACHE_MCP_URL",
      tools: [
        // Asserted entry shadowing what upstream would return as get_overview.
        {
          name:            "mache_get_overview",
          description:     "asserted override",
          inputSchemaJson: '{"type":"object","properties":{"pinned":{"type":"boolean"}}}',
        },
      ],
      dynamicTools: true,
      stripPrefix:  "mache_",
    });
    const { fetcher } = mockFetch(() => jsonResponse(TOOLS_LIST_RESULT));
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);

    await b.refreshTools(envWith("http://x/"), ANONYMOUS_REQUEST);
    const overview = b.tools().find(t => t.name === "mache_get_overview")!;
    // Asserted description should win over the Derived "structural overview".
    expect(overview.description).toBe("asserted override");
    expect((overview.inputSchema.properties as Record<string, unknown>).pinned).toBeDefined();
  });

  it("upstream failure leaves Asserted catalog as fallback (no exception thrown)", async () => {
    const spec = declaredProxy({
      protocolMode: "current",
      urlBinding: "MACHE_MCP_URL",
      tools: [
        { name: "mache_pinned", description: "asserted-only", inputSchemaJson: '{"type":"object"}' },
      ],
      dynamicTools: true,
      stripPrefix:  "mache_",
    });
    const fetcher: typeof fetch = async () => new Response("bad gateway", { status: 502 });
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Should not throw; cache stays empty, Asserted fallback wins.
    await expect(b.refreshTools(envWith("http://x/"), ANONYMOUS_REQUEST)).resolves.toBeUndefined();
    expect(b.tools().map(t => t.name)).toEqual(["mache_pinned"]);
    // The listing that failed is recorded, with the upstream's refusal.
    expect(recorded(warn)).toEqual([{
      target: "mcp_proxy", op: "list_tools", outcome: "failed", ...UPSTREAM_FIELDS,
      err: { type: "JsonRpcInvocationError", message: "upstream tools/list returned HTTP 502: bad gateway" },
    }]);
  });

  it("strips the configured prefix before forwarding tools/call", async () => {
    const spec = declaredProxy({
      protocolMode: "current",
      urlBinding: "MACHE_MCP_URL", tools: [], dynamicTools: true, stripPrefix: "mache_",
    });
    const { fetcher, calls } = mockFetch((_method, body) => {
      const req = body as { method: string };
      if (req.method === "tools/list") return jsonResponse(TOOLS_LIST_RESULT);
      // tools/call: assert the wire name is bare and respond with a stub result.
      const params = (body as { params: { name: string; arguments: unknown } }).params;
      return jsonResponse({
        content: [{ type: "text", text: JSON.stringify({ wireName: params.name, args: params.arguments }) }],
      });
    });
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);

    const result = await b.invoke("mache_get_overview", { repo: "x" }, envWith("http://stub/"), ANONYMOUS_REQUEST);
    const callBody = calls.find(c => (c.body as { method: string }).method === "tools/call")!;
    expect(((callBody.body as { params: { name: string } }).params.name)).toBe("get_overview");
    expect(result).toEqual({
      content: [{ type: "text", text: JSON.stringify({ wireName: "get_overview", args: { repo: "x" } }) }],
    });
  });

  // An upstream's own sentence is usually the remedy. mache answers a client
  // that declared no roots with "start mache with an explicit --path". MCP has
  // the model read a tool's own failure so it can correct itself, so it is the
  // tool's result, `isError` set, every block as the upstream wrote it: not a
  // protocol error, and not cut.
  const failingWith = (content: unknown, extra: Record<string, unknown> = {}) => {
    const spec = declaredProxy({ protocolMode: "current", urlBinding: "MACHE_MCP_URL", tools: [], dynamicTools: true, stripPrefix: "mache_" });
    const { fetcher } = mockFetch((_method, body) => {
      if ((body as { method: string }).method === "tools/list") return jsonResponse(TOOLS_LIST_RESULT);
      return jsonResponse({ content, ...extra });
    });
    return new McpProxyToolBackend(spec, "mache_", fetcher).invoke("mache_get_overview", {}, envWith("http://stub/"), ANONYMOUS_REQUEST);
  };

  it("a tool's own failure is its result, as the upstream wrote it", async () => {
    const said = "workspace root unavailable (the MCP client returned no roots). Start mache with an explicit --path";
    for (const content of [
      [{ type: "text", text: said }],
      [{ type: "text", text: JSON.stringify({ error: "db is empty" }) }],
      [{ type: "text", text: "" }],
      [{ type: "text", text: "x".repeat(5000) }, { type: "image", data: "AQID", mimeType: "image/png" }],
    ]) {
      await expect(failingWith(content, { isError: true })).resolves.toEqual({ content, isError: true });
    }
  });

  it("handles() returns true for prefixed names even before refreshTools runs", () => {
    const spec = declaredProxy({
      protocolMode: "current",
      urlBinding: "MACHE_MCP_URL", tools: [], dynamicTools: true, stripPrefix: "mache_",
    });
    const b = new McpProxyToolBackend(spec, "mache_", (() => { throw new Error("nope"); }) as unknown as typeof fetch);
    expect(b.handles("mache_get_overview")).toBe(true);
    expect(b.handles("rsry_status")).toBe(false);
  });
});

// ── MCP Streamable HTTP session-id handshake ─────────────────────────────

describe("McpProxyToolBackend — requiresSession", () => {
  function sessionResponseWithId(id: string, body: unknown): Response {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 0, result: body }), {
      status:  200,
      headers: {
        "Content-Type":   "application/json",
        "Mcp-Session-Id": id,
      },
    });
  }

  it("performs initialize handshake on first contact and sends Mcp-Session-Id afterward", async () => {
    const SID = "mcp-session-test-abc";
    const calls: Array<{ method: string; sessionHeader: string | null }> = [];
    const fetcher: typeof fetch = async (_input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      const sessionHeader = (init?.headers as Record<string, string> | undefined)?.["Mcp-Session-Id"] ?? null;
      const method = body?.method ?? "?";
      calls.push({ method, sessionHeader });

      if (method === "initialize") {
        return sessionResponseWithId(SID, { protocolVersion: "2024-11-05", capabilities: {} });
      }
      if (method === "tools/list") return jsonResponse(TOOLS_LIST_RESULT);
      return jsonResponse({ content: [{ type: "text", text: "{}" }] });
    };

    const spec = declaredProxy({
      protocolMode:    "current",
      urlBinding:      "MACHE_MCP_URL",
      tools:           [],
      dynamicTools:    true,
      stripPrefix:     "mache_",
      requiresSession: true,
    });
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);

    await b.refreshTools(envWith("http://stub/mcp"), ANONYMOUS_REQUEST);

    // initialize first (no session header), then tools/list (with session header).
    const initCall = calls.find(c => c.method === "initialize");
    const listCall = calls.find(c => c.method === "tools/list");
    expect(initCall?.sessionHeader).toBeNull();
    expect(listCall?.sessionHeader).toBe(SID);

    // Subsequent invoke should reuse the same session, no second initialize.
    const beforeCount = calls.filter(c => c.method === "initialize").length;
    await b.invoke("mache_get_overview", { repo: "x" }, envWith("http://stub/mcp"), ANONYMOUS_REQUEST);
    const afterCount = calls.filter(c => c.method === "initialize").length;
    expect(afterCount).toBe(beforeCount);

    const callCall = calls.find(c => c.method === "tools/call");
    expect(callCall?.sessionHeader).toBe(SID);
  });

  it("resets session and retries once on 4xx invalid-session response", async () => {
    let initializeCount = 0;
    let toolsCallCount  = 0;
    const SID_OLD = "mcp-session-old";
    const SID_NEW = "mcp-session-new";
    const fetcher: typeof fetch = async (_input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      const method = body?.method ?? "?";
      const sessionHeader = (init?.headers as Record<string, string> | undefined)?.["Mcp-Session-Id"] ?? null;

      if (method === "initialize") {
        initializeCount++;
        return sessionResponseWithId(initializeCount === 1 ? SID_OLD : SID_NEW, { protocolVersion: "2024-11-05", capabilities: {} });
      }
      if (method === "tools/call") {
        toolsCallCount++;
        // First call (with old session) ⇒ 400 invalid; second (with new) ⇒ ok.
        if (sessionHeader === SID_OLD) {
          return new Response("invalid session", { status: 400 });
        }
        return jsonResponse({ content: [{ type: "text", text: '{"ok":true}' }] });
      }
      return jsonResponse({});
    };

    const spec = declaredProxy({
      protocolMode:    "current",
      urlBinding:      "MACHE_MCP_URL",
      tools:           [],
      dynamicTools:    false,
      stripPrefix:     "",
      requiresSession: true,
    });
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);

    const result = await b.invoke("mache_x", {}, envWith("http://stub/mcp"), ANONYMOUS_REQUEST);
    expect(result).toEqual({ content: [{ type: "text", text: '{"ok":true}' }] });
    expect(initializeCount).toBe(2);  // old session + reset → new session
    expect(toolsCallCount).toBe(2);   // failed call + retry
  });

  it("requiresSession=false performs no initialize and sends no session header", async () => {
    const calls: Array<{ method: string; hasSessionHeader: boolean }> = [];
    const fetcher: typeof fetch = async (_input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      const headers = (init?.headers as Record<string, string> | undefined) ?? {};
      calls.push({
        method:           body?.method ?? "?",
        hasSessionHeader: "Mcp-Session-Id" in headers,
      });
      return jsonResponse(TOOLS_LIST_RESULT);
    };

    const spec = declaredProxy({
      protocolMode:    "current",
      urlBinding:      "MACHE_MCP_URL",
      tools:           [],
      dynamicTools:    true,
      stripPrefix:     "mache_",
      requiresSession: false,
    });
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);

    await b.refreshTools(envWith("http://stub/mcp"), ANONYMOUS_REQUEST);
    expect(calls.find(c => c.method === "initialize")).toBeUndefined();
    expect(calls.every(c => !c.hasSessionHeader)).toBe(true);
  });

  it("concurrent first-calls share one initialize round-trip", async () => {
    const SID = "mcp-session-shared";
    let initializeCount = 0;
    let resolveInit: ((r: Response) => void) | null = null;
    const initPromise = new Promise<Response>(r => { resolveInit = r; });

    const fetcher: typeof fetch = async (_input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      const method = body?.method ?? "?";
      if (method === "initialize") {
        initializeCount++;
        return await initPromise;
      }
      return jsonResponse(TOOLS_LIST_RESULT);
    };

    const spec = declaredProxy({
      protocolMode:    "current",
      urlBinding:      "MACHE_MCP_URL",
      tools:           [],
      dynamicTools:    true,
      stripPrefix:     "mache_",
      requiresSession: true,
    });
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);

    const r1 = b.refreshTools(envWith("http://stub/mcp"), ANONYMOUS_REQUEST);
    const r2 = b.refreshTools(envWith("http://stub/mcp"), ANONYMOUS_REQUEST);

    resolveInit!(sessionResponseWithId(SID, {}));
    await Promise.all([r1, r2]);

    expect(initializeCount).toBe(1);
  });

  /** An upstream whose answers wait for the test: `answers` gives those of the messages it has once they are of `methods`, and `has` says which it has. */
  function answeredByTheTest() {
    const asked: { method: string; answer: () => void }[] = [];
    const has = () => asked.map(({ method }) => method);
    const fetcher: typeof fetch = async (_input, init) => {
      const { method } = JSON.parse(String(init?.body)) as { method: string };
      await new Promise<void>((answer) => { asked.push({ method, answer }); });
      return method === "initialize"
        ? sessionResponseWithId("a-session", { protocolVersion: "2024-11-05", capabilities: {} })
        : jsonResponse(method === "tools/list" ? TOOLS_LIST_RESULT : { content: [] });
    };
    const answers = async (...methods: string[]) => {
      await vi.waitFor(() => expect(has()).toEqual(methods));
      for (const { answer } of asked.splice(0)) answer();
    };
    const spec = declaredProxy({ urlBinding: "MACHE_MCP_URL", tools: [], dynamicTools: true, stripPrefix: "mache_", requiresSession: true });
    return { has, answers, env: envWith("http://stub/mcp"), backend: () => new McpProxyToolBackend(spec, "mache_", fetcher) };
  }

  it("the runtime is to see through what a client's request asks for every client, a listing and a session, and not its call of a tool", async () => {
    const { has, answers, env, backend } = answeredByTheTest();

    const calling = heldToTheEnd();
    const call = backend().invoke("mache_x", {}, env, { peerFp: ANONYMOUS_PEER, ctx: calling.afterAnswer });
    expect(calling.held).toHaveLength(1);
    await answers("initialize");
    await answers("notifications/initialized");
    // The session is open, and all the runtime was given has ended with it.
    await Promise.all(calling.held);
    await vi.waitFor(() => expect(has()).toEqual(["tools/call"]));
    expect(calling.held).toHaveLength(1);
    await answers("tools/call");
    expect(await call).toEqual({ content: [] });

    const listing = heldToTheEnd();
    const listed = backend();
    const refreshed = listed.refreshTools(env, { peerFp: ANONYMOUS_PEER, ctx: listing.afterAnswer });
    expect(listing.held).toHaveLength(2);
    for (const method of ["initialize", "notifications/initialized", "tools/list"]) await answers(method);
    // Were its client gone, the runtime would wait for it alone, and the next client be listed the tools.
    await Promise.all(listing.held);
    expect(listed.tools()).toHaveLength(2);
    await refreshed;
  });

  it("a call that comes while a session is being opened is sent once the upstream has taken the whole handshake", async () => {
    const { has, answers, env, backend } = answeredByTheTest();
    const called = backend();
    const first = called.invoke("mache_x", {}, env, ANONYMOUS_REQUEST);
    await answers("initialize");
    await vi.waitFor(() => expect(has()).toEqual(["notifications/initialized"]));

    const second = called.invoke("mache_x", {}, env, ANONYMOUS_REQUEST);
    await new Promise((done) => setTimeout(done, 0));
    expect(has()).toEqual(["notifications/initialized"]);
    await answers("notifications/initialized");
    await answers("tools/call", "tools/call");
    expect(await Promise.all([first, second])).toEqual([{ content: [] }, { content: [] }]);
  });

  /**
   * A backend of an upstream that keeps sessions, and each message the upstream
   * got with the session it came in. `answer` answers each but the notice that
   * ends a handshake, which is accepted.
   */
  function inSessions(answer: (method: string, session: string | null) => Response | Promise<Response>) {
    const got: Array<[method: string, session: string | null]> = [];
    const fetcher: typeof fetch = async (_input, init) => {
      const { method = "an answer" } = JSON.parse(String(init?.body)) as { method?: string };
      const session = (init?.headers as Record<string, string>)["Mcp-Session-Id"] ?? null;
      got.push([method, session]);
      return method === "notifications/initialized" ? new Response(null, { status: 202 }) : await answer(method, session);
    };
    const spec = declaredProxy({ urlBinding: "MACHE_MCP_URL", tools: [], dynamicTools: true, stripPrefix: "mache_", requiresSession: true });
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);
    return { got, b, call: () => b.invoke("mache_x", {}, envWith("http://stub/mcp"), ANONYMOUS_REQUEST) };
  }
  const VERSION = { protocolVersion: "2024-11-05", capabilities: {} };

  it("an upstream that gives no session is greeted once, and once more when it refuses a call", async () => {
    let refuses = false;
    const { got, call } = inSessions((method) => {
      if (method === "initialize") return jsonResponse(VERSION);
      if (!refuses) return jsonResponse({ content: [] });
      refuses = false;
      return new Response("not now", { status: 503 });
    });
    const greeting = [["initialize", null], ["notifications/initialized", null]];
    await call();
    await call();
    expect(got).toEqual([...greeting, ["tools/call", null], ["tools/call", null]]);
    got.length = 0;
    refuses = true;
    expect(await call()).toEqual({ content: [] });
    expect(got).toEqual([["tools/call", null], ...greeting, ["tools/call", null]]);
  });

  it("a call refused in a session has another opened, and the others go on in the one held until it is, or where it cannot be", async () => {
    for (const opens of [true, false]) {
      let answer: (() => void) | undefined;
      let refuses = false;
      const { got, call } = inSessions(async (method) => {
        if (method === "initialize") {
          if (got.length === 1) return sessionResponseWithId("session-1", VERSION);
          await new Promise<void>((answered) => { answer = answered; });
          return opens ? sessionResponseWithId("session-2", VERSION) : new Response("down", { status: 503 });
        }
        if (!refuses) return jsonResponse({ content: [] });
        refuses = false;
        return new Response("no such session", { status: 404 });
      });
      await call();
      got.length = 0;
      refuses = true;
      const refused = call().then(() => "answered", (error: Error) => error.message);
      await vi.waitFor(() => expect(answer).toBeDefined());
      const another = call();
      await vi.waitFor(() => expect(got).toHaveLength(3));
      answer!();
      await another;
      expect(await refused).toBe(opens ? "answered" : "upstream unreachable: upstream initialize returned HTTP 503: down");
      await call();
      expect(got).toEqual([
        ["tools/call", "session-1"], ["initialize", null], ["tools/call", "session-1"],
        ...(opens ? [["notifications/initialized", "session-2"], ["tools/call", "session-2"], ["tools/call", "session-2"]] : [["tools/call", "session-1"]]),
      ]);
    }
  });

  it("a call refused in a session that another call's has replaced is made again in that one", async () => {
    let opened = 0;
    let late: (() => void) | undefined;
    const { got, call } = inSessions(async (method, session) => {
      if (method === "initialize") return sessionResponseWithId(`session-${++opened}`, VERSION);
      if (session !== "session-1") return jsonResponse({ content: [] });
      if (opened === 1 && late === undefined) await new Promise<void>((answer) => { late = answer; });
      return new Response("no such session", { status: 404 });
    });
    const first = call();
    await vi.waitFor(() => expect(late).toBeDefined());
    await call();
    late!();
    await first;
    expect(got).toEqual([
      ["initialize", null], ["notifications/initialized", "session-1"], ["tools/call", "session-1"],
      ["tools/call", "session-1"], ["initialize", null], ["notifications/initialized", "session-2"], ["tools/call", "session-2"],
      ["tools/call", "session-2"],
    ]);
  });
});

// ── Runtime validation ────────────────────────────────────────────────────

describe("manifest runtime: dynamicTools validation", () => {
  it("rejects dynamicTools=true with empty handlesPrefix", () => {
    const m = declared({
      routes: [
        { path: "/mcp", kind: { mcp: { backends: [
          { name: "x", handlesPrefix: "", kind: { mcpProxy: {
            protocolMode: "current",
            urlBinding: "U", tools: [], dynamicTools: true, stripPrefix: "",
          } } },
        ]}}},
      ],
    });
    expect(() => instantiate(m)).toThrow(/dynamicTools=true.*empty handlesPrefix|ADR-0006/);
  });

  it("accepts dynamicTools=true with non-empty prefix and empty Asserted tools", () => {
    const m = declared({
      routes: [
        { path: "/mcp", kind: { mcp: { backends: [
          { name: "mache", handlesPrefix: "mache_", kind: { mcpProxy: {
            protocolMode: "current",
            urlBinding: "MACHE_MCP_URL", tools: [], dynamicTools: true, stripPrefix: "mache_",
          } } },
        ]}}},
      ],
    });
    expect(() => instantiate(m)).not.toThrow();
  });
});

// ── Sessionless client path (ADR-0015 Phase 2 / SEP-2575) ─────────────────
//
// These complement the fixture-based compliance tests in test/spec/. The
// fixture asserts violations in aggregate; these tests pin specific wire-
// level properties of the sessionless client (header presence, _meta
// shape, no initialize, server/discover precedes tools/list).

describe("McpProxyToolBackend — protocolMode: 'next' (sessionless)", () => {
  it("sends MCP-Protocol-Version header on every request and inline _meta", async () => {
    // Each request is one MCP's 2026-07-28 schema defines, `_meta` included,
    // and its `_meta` names no member MCP's RequestMetaObject does not: the
    // object is open, so a key written wrong would pass the schema unread.
    const recorded: Array<{ method: string; headers: Record<string, string>; body: { params?: { _meta?: Record<string, unknown> } } }> = [];
    const fetcher: typeof fetch = async (_input, init) => {
      const headers: Record<string, string> = {};
      const raw = init?.headers ?? {};
      if (raw instanceof Headers) raw.forEach((v, k) => { headers[k.toLowerCase()] = v; });
      else if (Array.isArray(raw)) for (const [k, v] of raw) headers[k.toLowerCase()] = String(v);
      else for (const [k, v] of Object.entries(raw)) headers[k.toLowerCase()] = String(v);

      const body = init?.body ? JSON.parse(String(init.body)) : { method: "?" };
      recorded.push({ method: body.method, headers, body });

      if (body.method === "server/discover") return jsonResponse({ protocolVersion: "2026-07-28", capabilities: {} });
      if (body.method === "tools/list")      return jsonResponse(TOOLS_LIST_RESULT);
      return jsonResponse({ content: [{ type: "text", text: "{}" }] });
    };

    const spec = declaredProxy({
      urlBinding:      "MACHE_MCP_URL",
      tools:           [],
      dynamicTools:    true,
      stripPrefix:     "mache_",
      requiresSession: false,
      protocolMode:    "next",
    });
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);
    await b.refreshTools(envWith("http://stub/mcp"), ANONYMOUS_REQUEST);
    await b.invoke("mache_get_overview", { repo: "x" }, envWith("http://stub/mcp"), ANONYMOUS_REQUEST);
    expect(recorded.map((call) => call.method)).toEqual(["server/discover", "tools/list", "tools/call"]);

    const metaMembers = Object.keys(mcpSchema.$defs.RequestMetaObject.properties);
    const refusal = (body: unknown, method: string): string | undefined => {
      const definition = clientMessageDefinition("ClientRequest", method);
      return definition === undefined ? `MCP defines no request for ${method}` : definitionRefusal(definition, body, "message");
    };
    for (const call of recorded) {
      expect(call.headers["mcp-protocol-version"]).toBe("2026-07-28");
      expect(call.headers["mcp-session-id"]).toBeUndefined();
      expect(refusal(call.body, call.method), call.method).toBeUndefined();
      const meta = call.body.params?._meta ?? {};
      expect(Object.keys(meta).filter((member) => !metaMembers.includes(member)), call.method).toEqual([]);
      expect(meta["io.modelcontextprotocol/protocolVersion"]).toBe("2026-07-28");
      expect(meta["io.modelcontextprotocol/clientInfo"]).toEqual({ name: "cloister", version: "0.1.0" });
      // The proxy answers no input request on this revision, so it declares
      // no optional capability.
      expect(meta["io.modelcontextprotocol/clientCapabilities"]).toEqual({});
    }
  });

  it("calls server/discover instead of initialize, in that order", async () => {
    const seenMethods: string[] = [];
    const fetcher: typeof fetch = async (_input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : { method: "?" };
      seenMethods.push(body.method);
      if (body.method === "server/discover") return jsonResponse({ protocolVersion: "2026-07-28", capabilities: {} });
      if (body.method === "tools/list")      return jsonResponse(TOOLS_LIST_RESULT);
      return jsonResponse({});
    };

    const spec = declaredProxy({
      urlBinding:      "MACHE_MCP_URL",
      tools:           [],
      dynamicTools:    true,
      stripPrefix:     "mache_",
      requiresSession: false,
      protocolMode:    "next",
    });
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);
    await b.refreshTools(envWith("http://stub/mcp"), ANONYMOUS_REQUEST);

    expect(seenMethods).toContain("server/discover");
    expect(seenMethods).not.toContain("initialize");
    // server/discover must arrive before tools/list.
    const discoverIdx = seenMethods.indexOf("server/discover");
    const listIdx     = seenMethods.indexOf("tools/list");
    expect(discoverIdx).toBeLessThan(listIdx);
  });

  it("invoke() forwards _meta on tools/call and never sends a session header", async () => {
    let callBody: { params?: { _meta?: Record<string, unknown> } } | null = null;
    let callHeaders: Record<string, string> = {};
    const fetcher: typeof fetch = async (_input, init) => {
      const headers: Record<string, string> = {};
      const raw = init?.headers ?? {};
      if (raw instanceof Headers) raw.forEach((v, k) => { headers[k.toLowerCase()] = v; });
      else if (Array.isArray(raw)) for (const [k, v] of raw) headers[k.toLowerCase()] = String(v);
      else for (const [k, v] of Object.entries(raw)) headers[k.toLowerCase()] = String(v);

      const body = init?.body ? JSON.parse(String(init.body)) : { method: "?" };
      if (body.method === "server/discover") return jsonResponse({ protocolVersion: "2026-07-28", capabilities: {} });
      if (body.method === "tools/list")      return jsonResponse(TOOLS_LIST_RESULT);
      if (body.method === "tools/call") {
        callBody = body;
        callHeaders = headers;
        return jsonResponse({ content: [{ type: "text", text: '{"ok":true}' }] });
      }
      return jsonResponse({});
    };

    const spec = declaredProxy({
      urlBinding:      "MACHE_MCP_URL",
      tools:           [],
      dynamicTools:    true,
      stripPrefix:     "mache_",
      requiresSession: false,
      protocolMode:    "next",
    });
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);
    await b.refreshTools(envWith("http://stub/mcp"), ANONYMOUS_REQUEST);
    await b.invoke("mache_get_overview", { repo: "x" }, envWith("http://stub/mcp"), ANONYMOUS_REQUEST);

    expect(callBody).not.toBeNull();
    expect(callBody!.params?._meta).toBeDefined();
    expect(callHeaders["mcp-protocol-version"]).toBe("2026-07-28");
    expect(callHeaders["mcp-session-id"]).toBeUndefined();
  });
});

// ── claims-aware filtering (cloister-8ede3f) ─────────────────────────────
//
// HttpForwardBackend.claims @7 lets a backend declare which upstream tool
// names it owns. When non-empty, the derived `tools/list` set is filtered
// to that explicit list — the foundation for a single MCP upstream (LLO)
// being split across N backends in the same manifest (one per group).
//
// Each tool is listed under the backend's stripPrefix then its upstream
// name (ADR-0006, amended 2026-12-23). The four cases:
//   1. LSP-shape: claims set, no stripPrefix, upstream names already lsp_* —
//      listed as the upstream names them, no double-prefix.
//   2. Mache-shape: claims empty, stripPrefix = prefix — each upstream tool
//      under the prefix, listed with the stripPrefix added.
//   3. Prefix-less + claims: prefix empty, claims set — only the named
//      tools surface, as the upstream names them.
//   4. Empty everything: prefix empty + claims empty — every upstream
//      tool; a shape the declaration's check refuses, pinned so a change
//      to it is seen.

describe("McpProxyToolBackend — claims filter (cloister-8ede3f)", () => {
  const LLO_TOOLS_LIST_RESULT = {
    tools: [
      { name: "lsp_hover",          description: "hover",          inputSchema: { type: "object", properties: {}, required: [] } },
      { name: "lsp_defs",           description: "defs",           inputSchema: { type: "object", properties: {}, required: [] } },
      { name: "lsp_refs",           description: "refs",           inputSchema: { type: "object", properties: {}, required: [] } },
      { name: "lsp_symbols",        description: "symbols",        inputSchema: { type: "object", properties: {}, required: [] } },
      { name: "lsp_diagnostics",    description: "diagnostics",    inputSchema: { type: "object", properties: {}, required: [] } },
      { name: "status",             description: "lifecycle status",inputSchema: { type: "object", properties: {}, required: [] } },
      { name: "enrich",             description: "enrich pass",    inputSchema: { type: "object", properties: {}, required: [] } },
      { name: "reparse",            description: "reparse tree",   inputSchema: { type: "object", properties: {}, required: [] } },
      { name: "sheaf_set_topology", description: "set topology",   inputSchema: { type: "object", properties: {}, required: [] } },
    ],
  };

  it("LSP-shape: claims set + prefix matches upstream — verbatim names, no double-prefix", async () => {
    const spec = declaredProxy({
      protocolMode: "current",
      urlBinding:   "LLO_MCP_URL",
      tools:        [],
      dynamicTools: true,
      stripPrefix:  "",   // upstream already uses lsp_ prefix; do not strip
      claims:       ["lsp_hover", "lsp_defs", "lsp_refs", "lsp_symbols", "lsp_diagnostics"],
    });
    const { fetcher } = mockFetch(() => jsonResponse(LLO_TOOLS_LIST_RESULT));
    const b = new McpProxyToolBackend(spec, "lsp_", fetcher);

    await b.refreshTools({ LLO_MCP_URL: "http://llo.stub/mcp" } as unknown as Env, ANONYMOUS_REQUEST);

    const names = b.tools().map(t => t.name).sort();
    expect(names).toEqual([
      "lsp_defs", "lsp_diagnostics", "lsp_hover", "lsp_refs", "lsp_symbols",
    ]);
    // No `lsp_lsp_*` double-prefix surfaces.
    expect(names.some(n => n.startsWith("lsp_lsp_"))).toBe(false);

    expect(b.handles("lsp_hover")).toBe(true);
    expect(b.handles("lsp_defs")).toBe(true);
    expect(b.handles("status")).toBe(false);
    expect(b.handles("sheaf_set_topology")).toBe(false);
  });

  it("Mache-shape: claims empty + prefix non-empty — legacy add-prefix preserved", async () => {
    const spec = declaredProxy({
      protocolMode: "current",
      urlBinding:   "MACHE_MCP_URL",
      tools:        [],
      dynamicTools: true,
      stripPrefix:  "mache_",
      claims:       [],
    });
    const upstream = {
      tools: [
        { name: "get_overview",  description: "overview", inputSchema: { type: "object", properties: {}, required: [] } },
        { name: "find_callers", description: "callers",  inputSchema: { type: "object", properties: {}, required: [] } },
      ],
    };
    const { fetcher } = mockFetch(() => jsonResponse(upstream));
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);

    await b.refreshTools(envWith("http://mache.stub/mcp"), ANONYMOUS_REQUEST);

    expect(b.tools().map(t => t.name).sort()).toEqual(["mache_find_callers", "mache_get_overview"]);
    expect(b.handles("mache_get_overview")).toBe(true);
    expect(b.handles("get_overview")).toBe(false);
  });

  it("cloister-2d987e Bug 3: resolver-generated mache shape — non-empty claims + non-empty prefix + derived stripPrefix", async () => {
    // The P3 resolver shape for a group like mache's "callgraph"
    // (advertisedPrefix="mache_", upstreamNames=["find_callers", ...] —
    // BARE, not already prefixed). Before cloister-2d987e's stripPrefix
    // derivation fix, deriveGeneratedBackends never set stripPrefix, so
    // handles("mache_find_callers") returned false: claims held the bare
    // "find_callers", the advertised/incoming name was "mache_find_callers",
    // and there was no stripPrefix to reconcile the two. mache's tools
    // were tools/list-visible but NOT tools/call-dispatchable.
    const spec = declaredProxy({
      protocolMode: "current",
      urlBinding:   "MACHE_MCP_URL",
      tools:        [],
      dynamicTools: true,
      stripPrefix:  "mache_", // derived by resolve-inputs.mjs:deriveStripPrefix
      claims:       ["find_callers", "find_callees"],
    });
    const upstream = {
      tools: [
        { name: "find_callers", description: "callers", inputSchema: { type: "object", properties: {}, required: [] } },
        { name: "find_callees", description: "callees", inputSchema: { type: "object", properties: {}, required: [] } },
        { name: "get_overview", description: "overview", inputSchema: { type: "object", properties: {}, required: [] } }, // belongs to a sibling group, not this backend's claims
      ],
    };
    const { fetcher } = mockFetch(() => jsonResponse(upstream));
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);

    await b.refreshTools(envWith("http://mache.stub/mcp"), ANONYMOUS_REQUEST);

    // tools() advertises the bare upstream names under the prefix.
    expect(b.tools().map(t => t.name).sort()).toEqual(["mache_find_callees", "mache_find_callers"]);

    // The exact failure this bug produced, now fixed: the EXTERNALLY
    // advertised/called name must dispatch to this backend.
    expect(b.handles("mache_find_callers")).toBe(true);
    expect(b.handles("mache_find_callees")).toBe(true);
    // A sibling group's tool (same prefix, different claims) must NOT
    // be claimed by this backend, in either the advertised or bare form.
    expect(b.handles("mache_get_overview")).toBe(false);
    expect(b.handles("get_overview")).toBe(false);
    // The bare upstream name is not a name this backend lists, and another
    // backend may list a tool under it: LLO's query group lists its own
    // find_callers as it is (ADR-0006, amended 2026-12-23).
    expect(b.handles("find_callers")).toBe(false);
  });

  it("cloister-2d987e Bug 3 regression: llo's already-prefixed shape is unaffected by stripPrefix derivation", async () => {
    // llo's groups declare upstreamNames that ALREADY carry
    // advertisedPrefix (e.g. "lsp_hover" under advertisedPrefix "lsp_").
    // deriveStripPrefix must leave stripPrefix="" for this shape — this
    // pins that the Bug 3 fix doesn't regress the working already-
    // prefixed case (llo is the only real-world producer of it today).
    const spec = declaredProxy({
      protocolMode: "current",
      urlBinding:   "LLO_MCP_URL",
      tools:        [],
      dynamicTools: true,
      stripPrefix:  "", // still empty — llo's upstreamNames are already prefixed
      claims:       ["lsp_hover", "lsp_defs"],
    });
    const { fetcher } = mockFetch(() => jsonResponse(LLO_TOOLS_LIST_RESULT));
    const b = new McpProxyToolBackend(spec, "lsp_", fetcher);

    await b.refreshTools({ LLO_MCP_URL: "http://llo.stub/mcp" } as unknown as Env, ANONYMOUS_REQUEST);

    expect(b.tools().map(t => t.name).sort()).toEqual(["lsp_defs", "lsp_hover"]);
    expect(b.handles("lsp_hover")).toBe(true);
    expect(b.handles("lsp_defs")).toBe(true);
    expect(b.handles("lsp_refs")).toBe(false); // claimed by a sibling group, not this one
  });

  it("prefix-less + claims: empty handlesPrefix, claims drives selection — verbatim", async () => {
    const spec = declaredProxy({
      protocolMode: "current",
      urlBinding:   "LLO_MCP_URL",
      tools:        [],
      dynamicTools: true,
      stripPrefix:  "",
      claims:       ["status", "enrich", "reparse"],
    });
    const { fetcher } = mockFetch(() => jsonResponse(LLO_TOOLS_LIST_RESULT));
    const b = new McpProxyToolBackend(spec, "", fetcher);

    await b.refreshTools({ LLO_MCP_URL: "http://llo.stub/mcp" } as unknown as Env, ANONYMOUS_REQUEST);

    expect(b.tools().map(t => t.name).sort()).toEqual(["enrich", "reparse", "status"]);
    expect(b.handles("status")).toBe(true);
    expect(b.handles("enrich")).toBe(true);
    expect(b.handles("reparse")).toBe(true);
    expect(b.handles("lsp_hover")).toBe(false);
    expect(b.handles("sheaf_set_topology")).toBe(false);
  });

  it("empty everything: prefix='' + claims=[] — legacy claim-all behavior pinned", async () => {
    // This is the over-claim guard: when both prefix and claims are empty,
    // the backend claims every upstream tool. Single-backend-per-upstream
    // shape; pinned so a future regression surfaces.
    const spec = declaredProxy({
      protocolMode: "current",
      urlBinding:   "LLO_MCP_URL",
      tools:        [],
      dynamicTools: true,
      stripPrefix:  "",
      claims:       [],
    });
    const { fetcher } = mockFetch(() => jsonResponse(LLO_TOOLS_LIST_RESULT));
    const b = new McpProxyToolBackend(spec, "", fetcher);

    await b.refreshTools({ LLO_MCP_URL: "http://llo.stub/mcp" } as unknown as Env, ANONYMOUS_REQUEST);

    expect(b.tools().map(t => t.name).sort()).toEqual([
      "enrich",
      "lsp_defs",
      "lsp_diagnostics",
      "lsp_hover",
      "lsp_refs",
      "lsp_symbols",
      "reparse",
      "sheaf_set_topology",
      "status",
    ]);
    expect(b.handles("status")).toBe(true);
    expect(b.handles("lsp_hover")).toBe(true);
  });
});

// ── Listed names (ADR-0006, amended 2026-12-23) ───────────────────────────
//
// A call is sent upstream with the backend's stripPrefix removed, so each
// upstream tool is listed under the stripPrefix then its upstream name: the
// name a call of it is sent back by, whatever the upstream's name holds, and
// the only names a call reaches the backend by.

describe("McpProxyToolBackend — a listed tool's name is the one a call of it is sent back by", () => {
  /** A backend over an upstream that lists `names`, and the names its calls reached the upstream by. */
  const over = (spec: Part<HttpForwardBackend>, prefix: string, names: readonly string[]) => {
    const sent: string[] = [];
    const { fetcher } = mockFetch((_method, body) => {
      const message = body as { method: string; params?: { name?: string } };
      if (message.method === "tools/list") {
        return jsonResponse({ tools: names.map((name) => ({ name, inputSchema: { type: "object" } })) });
      }
      sent.push(String(message.params?.name));
      return jsonResponse({ content: [{ type: "text", text: "ok" }] });
    });
    const proxied = declaredProxy({ protocolMode: "current", urlBinding: "MACHE_MCP_URL", ...spec });
    return { backend: new McpProxyToolBackend(proxied, prefix, fetcher), sent };
  };
  const env = envWith("http://mache.stub/mcp");

  it("lists a tool whose upstream name starts with the stripPrefix with it added, and a call of each reaches it", async () => {
    const { backend, sent } = over({ dynamicTools: true, stripPrefix: "mache_" }, "mache_", ["mache_x", "x"]);
    await backend.refreshTools(env, ANONYMOUS_REQUEST);
    expect(backend.tools().map((t) => t.name).sort()).toEqual(["mache_mache_x", "mache_x"]);
    await backend.invoke("mache_mache_x", {}, env, ANONYMOUS_REQUEST);
    await backend.invoke("mache_x", {}, env, ANONYMOUS_REQUEST);
    expect(sent).toEqual(["mache_x", "x"]);
  });

  it("handles the names it lists and no other, before it has asked its upstream for its tools", () => {
    const { backend } = over({ dynamicTools: true, stripPrefix: "mache_", claims: ["find_callers"] }, "mache_", []);
    const names = ["mache_find_callers", "find_callers", "mache_find_callees", "mache_mache_find_callers"];
    expect(names.filter((n) => backend.handles(n))).toEqual(["mache_find_callers"]);
  });

  it("a static backend handles the tools it declares, not every name under its prefix", () => {
    const { backend } = over({ tools: [{ name: "lsp_hover", description: "h", inputSchemaJson: '{"type":"object"}' }] }, "lsp_", []);
    expect(["lsp_hover", "lsp_defs"].filter((n) => backend.handles(n))).toEqual(["lsp_hover"]);
  });

  it("with no claims, lists and handles the names under both its prefix and its stripPrefix", async () => {
    // The prefix is the longer: of the upstream's tools, the backend lists
    // the one it lists under mache_lsp_.
    const { backend, sent } = over({ dynamicTools: true, stripPrefix: "mache_" }, "mache_lsp_", ["lsp_hover", "get_overview"]);
    expect(["mache_lsp_hover", "mache_get_overview", "lsp_hover"].filter((n) => backend.handles(n))).toEqual(["mache_lsp_hover"]);
    await backend.refreshTools(env, ANONYMOUS_REQUEST);
    expect(backend.tools().map((t) => t.name)).toEqual(["mache_lsp_hover"]);
    await backend.invoke("mache_lsp_hover", {}, env, ANONYMOUS_REQUEST);
    expect(sent).toEqual(["lsp_hover"]);
  });
});

describe("McpProxyToolBackend — protocolMode: 'auto' downgrade", () => {
  it("downgrades to current-spec when upstream rejects sessionless on server/discover", async () => {
    let discoverCount = 0;
    let initializeCount = 0;
    const fetcher: typeof fetch = async (_input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : { method: "?" };
      if (body.method === "server/discover") {
        discoverCount++;
        return new Response("not supported", { status: 400 });
      }
      if (body.method === "initialize") {
        initializeCount++;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { protocolVersion: "2024-11-05" } }), {
          status:  200,
          headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sid-1" },
        });
      }
      if (body.method === "tools/list") return jsonResponse(TOOLS_LIST_RESULT);
      return jsonResponse({});
    };

    const spec = declaredProxy({
      urlBinding:      "MACHE_MCP_URL",
      tools:           [],
      dynamicTools:    true,
      stripPrefix:     "mache_",
      requiresSession: true,
      protocolMode:    "auto",
    });
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);
    await b.refreshTools(envWith("http://stub/mcp"), ANONYMOUS_REQUEST);

    expect(discoverCount).toBe(1);
    expect(initializeCount).toBe(1);
    // Derived catalog populated via the legacy path.
    expect(b.tools().map(t => t.name).sort()).toEqual(["mache_find_callers", "mache_get_overview"]);
  });
});

// What an upstream's refusal of a call means under "auto" (ADR-0015, amended
// 2026-12-26): one that only a server of the sessionless revision gives says
// nothing of an older one.
describe("McpProxyToolBackend — protocolMode: 'auto' on a call an upstream refuses", () => {
  const SPEC = declaredProxy({
    protocolMode: "auto", urlBinding: "MACHE_MCP_URL", stripPrefix: "mache_", requiresSession: true,
    tools: [{ name: "mache_x", description: "x", inputSchemaJson: '{"type":"object"}' }],
  });
  const env = envWith("http://stub/mcp");
  const CLIENT = { ...requestOf("sha256:a"), input: { capabilities: { roots: {} } } };
  const ANSWERING = { ...requestOf("sha256:a"), input: { capabilities: { roots: {} }, inputResponses: { w: { roots: [] } }, requestState: "s" } };
  const DONE = { content: [{ type: "text", text: "done" }] };
  const isSessionless = (body: SentCall) => body.params?._meta !== undefined;

  interface SentCall { method: string; params?: Record<string, unknown> }

  /** An upstream that answers a sessionless call with `refusal`, and serves the legacy lifecycle. */
  function refusing(refusal: () => Response | Promise<Response>) {
    const { fetcher, calls } = mockFetch((_, sent) => {
      const body = sent as SentCall;
      if (isSessionless(body)) return refusal();
      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { protocolVersion: "2024-11-05" } }), {
          headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sid" },
        });
      }
      return body.method === "tools/call" ? jsonResponse(DONE) : new Response(null, { status: 202 });
    });
    const sent = () => calls.map(({ body }) => body as SentCall);
    return { backend: new McpProxyToolBackend(SPEC, "mache_", fetcher), sent };
  }
  const needs = (requiredCapabilities: Record<string, unknown>) => Response.json(
    { jsonrpc: "2.0", id: 1, error: { code: -32021, message: "asks", data: { requiredCapabilities } } }, { status: 400 },
  );

  it("makes the call once more on the legacy revision, which says nothing of the client, when the refusal is any server's", async () => {
    const { backend, sent } = refusing(() => new Response("what is this", { status: 400 }));
    expect(await backend.invoke("mache_x", { a: 1 }, env, CLIENT)).toEqual(DONE);
    expect(sent().map(({ method }) => method)).toEqual(["tools/call", "initialize", "notifications/initialized", "tools/call"]);
    expect(sent()[0]!.params).toMatchObject({ name: "x", arguments: { a: 1 }, _meta: { "io.modelcontextprotocol/clientCapabilities": { roots: {} } } });
    expect(sent()[3]!.params).toEqual({ name: "x", arguments: { a: 1 } });
  });

  it("stays on the sessionless revision when the refusal is the one that revision defines, naming a capability", async () => {
    const { backend, sent } = refusing(() => needs({ elicitation: {} }));
    for (let call = 1; call <= 2; call++) {
      await expect(backend.invoke("mache_x", {}, env, CLIENT)).rejects.toMatchObject({ code: -32021, data: { requiredCapabilities: { elicitation: {} } } });
      expect(sent().map(isSessionless)).toEqual(Array(call).fill(true));
    }
  });

  it("stays on the sessionless revision when the call refused brings what the upstream asked for, and says the refusal", async () => {
    const { backend, sent } = refusing(() => new Response("that state is too old", { status: 400 }));
    await expect(backend.invoke("mache_x", {}, env, ANSWERING)).rejects.toThrow(
      new JsonRpcInvocationError(-32603, "upstream returned HTTP 400: that state is too old"),
    );
    expect(sent().map(({ params }) => params)).toEqual([{
      name: "x", arguments: {}, inputResponses: { w: { roots: [] } }, requestState: "s", _meta: expect.anything(),
    }]);
    // The upstream still speaks the revision it asked in, so the next call is on it.
    await backend.invoke("mache_x", {}, env, ANSWERING).catch(() => undefined);
    expect(sent().map(isSessionless)).toEqual([true, true]);
  });

  it("carries no answer to an upstream it has found to be on the legacy revision, and asks it nothing", async () => {
    const { backend, sent } = refusing(() => new Response("what is this", { status: 400 }));
    await backend.invoke("mache_x", {}, env, CLIENT);
    const before = sent().length;
    await expect(backend.invoke("mache_x", {}, env, ANSWERING)).rejects.toThrow(new JsonRpcInvocationError(
      -32602, "upstream is spoken to on the legacy revision of MCP, where no call answers a request for input",
    ));
    expect(sent()).toHaveLength(before);
  });

  it("answers two calls that arrive together, each refused on the sessionless revision, on the legacy one", async () => {
    let arrived = 0;
    let release = (): void => {};
    const both = new Promise<void>((resolve) => { release = resolve; });
    const { backend, sent } = refusing(async () => {
      if (++arrived === 2) release();
      await both;
      return new Response("what is this", { status: 400 });
    });
    const answers = await Promise.all([1, 2].map(() => backend.invoke("mache_x", {}, env, CLIENT)));
    expect(answers).toEqual([DONE, DONE]);
    expect(sent().filter(isSessionless)).toHaveLength(2);
    expect(sent().filter((body) => body.method === "initialize")).toHaveLength(1);
  });

  it("answers a call on the legacy revision whose refusal comes once another has found the upstream to be on it", async () => {
    let arrived = 0;
    let release = (): void => {};
    const ended = new Promise<void>((resolve) => { release = resolve; });
    const { backend, sent } = refusing(async () => {
      if (++arrived === 2) await ended;
      return new Response("what is this", { status: 400 });
    });
    const [first, second] = [1, 2].map(() => backend.invoke("mache_x", {}, env, CLIENT));
    expect(await first).toEqual(DONE);
    release();
    expect(await second).toEqual(DONE);
    expect(sent().filter(isSessionless)).toHaveLength(2);
  });

  it("passes on no request for input that an upstream on the legacy revision answers with", async () => {
    const { fetcher } = mockFetch((_, sent) => {
      const body = sent as SentCall;
      return isSessionless(body)
        ? new Response("what is this", { status: 400 })
        : jsonResponse(body.method === "tools/call" ? { resultType: "input_required", inputRequests: { w: { method: "roots/list" } } } : {});
    });
    const backend = new McpProxyToolBackend({ ...SPEC, requiresSession: false }, "mache_", fetcher);
    await expect(backend.invoke("mache_x", {}, env, CLIENT)).rejects.toThrow(new JsonRpcInvocationError(
      -32603, 'upstream answered tools/call with resultType "input_required", and this call can end in a complete result only',
    ));
  });

  it("falls back at nothing when the declaration names the revision", async () => {
    const { fetcher, calls } = mockFetch(() => new Response("what is this", { status: 400 }));
    const backend = new McpProxyToolBackend({ ...SPEC, protocolMode: "next" }, "mache_", fetcher);
    await expect(backend.invoke("mache_x", {}, env, CLIENT)).rejects.toThrow(
      new JsonRpcInvocationError(-32603, "upstream returned HTTP 400: what is this"),
    );
    expect(calls).toHaveLength(1);
  });
});

describe("McpProxyToolBackend — where a call goes (threat model §21.2)", () => {
  const TOOLS = [{ name: "mache_x", description: "x", inputSchemaJson: '{"type":"object"}' }];
  /** Arguments that each name a place, some as a declaration names one. */
  const NAMING_ANOTHER_PLACE = {
    url:            "http://other.example/mcp",
    host:           "other.example",
    serviceBinding: "OTHER_MCP",
    urlBinding:     "OTHER_MCP_URL",
  };

  it("a call whose arguments name another place goes to the upstream the declaration names, by its URL or its binding", async () => {
    const asked: string[] = [];
    const upstream = (via: string) => async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      asked.push(`${via} ${request.url}`);
      const { params } = await request.json() as { params: { arguments: unknown } };
      return jsonResponse({ content: [{ type: "text", text: JSON.stringify(params.arguments) }] });
    };
    const env = {
      MACHE_MCP:     { fetch: upstream("the binding") },
      MACHE_MCP_URL: "http://mache.stub/mcp",
      OTHER_MCP:     { fetch: upstream("another binding") },
      OTHER_MCP_URL: "http://other.example/mcp",
    } as unknown as Env;
    for (const spec of [
      declaredProxy({ protocolMode: "current", urlBinding: "MACHE_MCP_URL", tools: TOOLS }),
      declaredProxy({ protocolMode: "current", serviceBinding: "MACHE_MCP", tools: TOOLS }),
    ]) {
      const backend = new McpProxyToolBackend(spec, "mache_", upstream("the network"));
      const result = await backend.invoke("mache_x", NAMING_ANOTHER_PLACE, env, ANONYMOUS_REQUEST);
      // The arguments reached the tool, so the call was the one asked for.
      expect(result).toMatchObject({ content: [{ type: "text", text: JSON.stringify(NAMING_ANOTHER_PLACE) }] });
    }
    expect(asked).toEqual(["the network http://mache.stub/mcp", "the binding http://localhost/mcp"]);
  });

  it("a call to an upstream whose declared names nothing binds is refused by those names, and asks nothing", async () => {
    const { fetcher, calls } = mockFetch(() => jsonResponse({ content: [] }));
    const spec = declaredProxy({
      protocolMode: "current", serviceBinding: "MACHE_MCP", urlBinding: "MACHE_MCP_URL", tools: TOOLS,
    });
    const backend = new McpProxyToolBackend(spec, "mache_", fetcher);
    const env = { OTHER_MCP_URL: "http://other.example/mcp" } as unknown as Env;
    await expect(backend.invoke("mache_x", NAMING_ANOTHER_PLACE, env, ANONYMOUS_REQUEST)).rejects.toThrow(new JsonRpcInvocationError(
      -32603,
      'manifest: neither service binding "MACHE_MCP" nor URL var "MACHE_MCP_URL" configured — cannot route mache_* calls',
    ));
    expect(calls).toEqual([]);
  });
});

describe("McpProxyToolBackend — the origins of what its upstream answers (threat model §21.1)", () => {
  const proxy = (spec: Part<HttpForwardBackend>) =>
    new McpProxyToolBackend(declaredProxy({ protocolMode: "current", ...spec }), "mache_");
  const UNNAMED = { uri: "interlace:unnamed-origin", vouchedBy: "" };
  const asked = (uri: string) => ({ uri, vouchedBy: "cloister/lease-gate" });

  it("are the binding a call goes through, else the URL it goes to, and with either an origin nobody vouches for", () => {
    const env = {
      MACHE_MCP:     { fetch: async () => jsonResponse({}) },
      MACHE_MCP_URL: "http://mache.stub/mcp",
      // Where one placement reaches the binding, which is not what the peer is.
      CLOISTER_AUTHORITIES: JSON.stringify({ MACHE_MCP: "mache:8384" }),
    } as unknown as Env;
    const binding = asked("cloister:service-binding/MACHE_MCP");
    expect(proxy({ serviceBinding: "MACHE_MCP" }).contentOrigin(env)).toEqual([binding, UNNAMED]);
    expect(proxy({ serviceBinding: "MACHE_MCP", urlBinding: "MACHE_MCP_URL" }).contentOrigin(env)).toEqual([binding, UNNAMED]);
    expect(proxy({ urlBinding: "MACHE_MCP_URL" }).contentOrigin(env)).toEqual([asked("http://mache.stub/mcp"), UNNAMED]);
  });

  it("are none where nothing binds the names it declares, since no upstream is asked", () => {
    expect(proxy({ serviceBinding: "MACHE_MCP", urlBinding: "MACHE_MCP_URL" }).contentOrigin({} as Env)).toEqual([]);
  });
});

describe("McpProxyToolBackend — a mode the schema does not declare", () => {
  // The declaration reader holds a mode to the schema's ProtocolMode, and the
  // type to the same modes (ADR-0015, amended 2026-12-23), so only a value
  // that bypassed both reaches the proxy. It is refused, not read as
  // "current", which the proxy once did with every mode but "next" and "auto".
  it("is refused when the proxy reads it, and the upstream is asked nothing", async () => {
    const declaredOne = declaredProxy({ urlBinding: "MACHE_MCP_URL", dynamicTools: true });
    const spec = { ...declaredOne, protocolMode: "nxt" } as unknown as HttpForwardBackend;
    const asked: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      asked.push(String(input));
      return jsonResponse(TOOLS_LIST_RESULT);
    };
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);
    const error = await b.notifyRootsChanged(envWith("http://stub/mcp"), ANONYMOUS_REQUEST).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as TypeError).message).toBe('mcpProxy: "nxt" is no protocol mode the schema declares');
    expect(asked).toEqual([]);
  });
});

// ── A failure the client's answer does not carry is recorded ─────────────
//
// A listing that fails leaves the tools as they were, and the client's
// tools/list is answered all the same; a roots notification and a reverse-RPC
// answer are best-effort. So each failure is recorded, with why, or nothing
// says it happened. A body the proxy does not read is cancelled, never read
// whole, so the connection is freed.
describe("McpProxyToolBackend — a failure the client is not told of is recorded", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const DYNAMIC = declaredProxy({
    protocolMode: "current",
    urlBinding: "MACHE_MCP_URL", tools: [], dynamicTools: true, stripPrefix: "mache_",
  });

  function listingRecord(err: { type: string; message: string }) {
    return { target: "mcp_proxy", op: "list_tools", outcome: "failed", ...UPSTREAM_FIELDS, err };
  }

  it("a listing with no upstream bound is recorded, naming the binding", async () => {
    const { fetcher, calls } = mockFetch(() => jsonResponse(TOOLS_LIST_RESULT));
    const b = new McpProxyToolBackend(DYNAMIC, "mache_", fetcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await b.refreshTools({} as unknown as Env, ANONYMOUS_REQUEST);
    expect(calls).toHaveLength(0);
    expect(recorded(warn)).toEqual([listingRecord({
      type: "JsonRpcInvocationError",
      message: 'manifest: no URL var "MACHE_MCP_URL" configured — cannot list mache_* tools',
    })]);
  });

  it("a listing the upstream refuses with a JSON-RPC error is recorded as its refusal", async () => {
    const fetcher: typeof fetch = async () => new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 0, error: { code: -32603, message: "index not built" } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
    const b = new McpProxyToolBackend(DYNAMIC, "mache_", fetcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(b.tools()).toEqual([]);
    expect(recorded(warn)).toEqual([listingRecord({
      type: "JsonRpcInvocationError", message: "upstream tools/list refused the call: index not built",
    })]);
  });

  it("a listing answered with a body that is not JSON is recorded with the parser's reason", async () => {
    const fetcher: typeof fetch = async () => new Response("<html>", {
      status: 200, headers: { "Content-Type": "application/json" },
    });
    const b = new McpProxyToolBackend(DYNAMIC, "mache_", fetcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const reason = await new Response("<html>").json().then(
      () => { throw new Error("the body parsed as JSON"); },
      (error: unknown) => (error as Error).message,
    );

    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(recorded(warn)).toEqual([listingRecord({
      type: "JsonRpcInvocationError",
      message: `upstream tools/list answered with a body that cannot be read as JSON: ${reason}`,
    })]);
  });

  it("a listing answered with JSON that is not a JSON-RPC response is recorded", async () => {
    const fetcher: typeof fetch = async () => new Response("[1, 2]", {
      status: 200, headers: { "Content-Type": "application/json" },
    });
    const b = new McpProxyToolBackend(DYNAMIC, "mache_", fetcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(recorded(warn)).toEqual([listingRecord({
      type: "JsonRpcInvocationError", message: "upstream tools/list answered with JSON that is not a JSON-RPC response",
    })]);
  });

  it("a listing whose result lists no tools is recorded, and the tools listed before stay", async () => {
    let listings = 0;
    const fetcher: typeof fetch = async () => {
      listings++;
      return listings === 1 ? jsonResponse(TOOLS_LIST_RESULT) : jsonResponse({ tools: "none" });
    };
    const b = new McpProxyToolBackend(DYNAMIC, "mache_", fetcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);

    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    const listed = b.tools().map(t => t.name).sort();
    expect(listed).toEqual(["mache_find_callers", "mache_get_overview"]);

    // Past the cache's minute, the next refresh lists again.
    now.mockReturnValue(start + 60_001);
    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(listings).toBe(2);
    expect(b.tools().map(t => t.name).sort()).toEqual(listed);
    expect(recorded(warn)).toEqual([listingRecord({
      type: "JsonRpcInvocationError", message: "upstream tools/list answered with a result that lists no tools",
    })]);
  });

  it("a server/discover that gets no answer is a failed listing, not a protocol downgrade", async () => {
    const seen: string[] = [];
    const fetcher: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      seen.push(body.method);
      if (body.method === "server/discover") throw new TypeError("connection refused");
      return jsonResponse(TOOLS_LIST_RESULT);
    };
    const b = new McpProxyToolBackend({ ...DYNAMIC, requiresSession: true, protocolMode: "auto" }, "mache_", fetcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    // Each refresh asks server/discover again, and none falls back to initialize.
    expect(seen).toEqual(["server/discover", "server/discover"]);
    expect(recorded(warn)).toEqual([
      listingRecord({ type: "TypeError", message: "connection refused" }),
      listingRecord({ type: "TypeError", message: "connection refused" }),
    ]);
  });

  it("in next mode a server/discover the upstream refuses is recorded, and tools/list is not asked", async () => {
    const seen: string[] = [];
    const fetcher: typeof fetch = async (_input, init) => {
      seen.push((JSON.parse(String(init?.body)) as { method: string }).method);
      return new Response("not supported", { status: 400 });
    };
    const b = new McpProxyToolBackend({ ...DYNAMIC, protocolMode: "next" }, "mache_", fetcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(seen).toEqual(["server/discover"]);
    expect(recorded(warn)).toEqual([listingRecord({
      type: "JsonRpcInvocationError", message: "upstream server/discover returned HTTP 400: not supported",
    })]);
  });

  it("lets go of a server/discover answer unread", async () => {
    const cancelled = { value: false };
    const fetcher: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === "server/discover") {
        return new Response(endlessBody(cancelled), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return jsonResponse(TOOLS_LIST_RESULT);
    };
    const b = new McpProxyToolBackend({ ...DYNAMIC, protocolMode: "next" }, "mache_", fetcher);

    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(cancelled.value).toBe(true);
    expect(b.tools().map(t => t.name).sort()).toEqual(["mache_find_callers", "mache_get_overview"]);
  });

  it("a notifications/initialized the upstream refuses fails the session with its refusal", async () => {
    const seen: string[] = [];
    const fetcher: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      seen.push(body.method);
      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { protocolVersion: "2024-11-05" } }), {
          status: 200, headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sid-1" },
        });
      }
      if (body.method === "notifications/initialized") return new Response("unknown session", { status: 400 });
      return jsonResponse(TOOLS_LIST_RESULT);
    };
    const b = new McpProxyToolBackend({ ...DYNAMIC, requiresSession: true }, "mache_", fetcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const refused = listingRecord({
      type: "JsonRpcInvocationError", message: "upstream notifications/initialized returned HTTP 400: unknown session",
    });
    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(seen).toEqual(["initialize", "notifications/initialized"]);
    expect(recorded(warn)).toEqual([refused]);

    // No session was opened, so the next listing begins with a handshake too.
    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(seen).toEqual(["initialize", "notifications/initialized", "initialize", "notifications/initialized"]);
    expect(recorded(warn)).toEqual([refused, refused]);
  });

  it("an upstream that does not answer is given up on after 30 seconds: a listing goes out without its tools, and a call is told that it opened no session", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const silent = (requiresSession: boolean) => new McpProxyToolBackend({ ...DYNAMIC, requiresSession }, "mache_", () => new Promise(() => {}));
    let settled = 0;
    const waiting = Promise.allSettled([
      silent(false).refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST).finally(() => { settled += 1; }),
      silent(true).invoke("mache_x", {}, envWith("http://stub/"), ANONYMOUS_REQUEST).finally(() => { settled += 1; }),
    ]);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toEqual([
      { status: "fulfilled", value: undefined },
      { status: "rejected", reason: new JsonRpcInvocationError(-32603, "upstream unreachable: the upstream opened no session in 30 s") },
    ]);
    expect(recorded(warn)).toEqual([listingRecord({ type: "Error", message: "the upstream listed no tools in 30 s" })]);
  });

  it("lets go of an accepted notifications/initialized answer unread", async () => {
    const cancelled = { value: false };
    const fetcher: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { protocolVersion: "2024-11-05" } }), {
          status: 200, headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sid-1" },
        });
      }
      if (body.method === "notifications/initialized") return new Response(endlessBody(cancelled), { status: 202 });
      return jsonResponse(TOOLS_LIST_RESULT);
    };
    const b = new McpProxyToolBackend({ ...DYNAMIC, requiresSession: true }, "mache_", fetcher);

    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(cancelled.value).toBe(true);
    expect(b.tools().map(t => t.name).sort()).toEqual(["mache_find_callers", "mache_get_overview"]);
  });

  it("a roots notification with no upstream bound, or one the upstream refuses, is recorded", async () => {
    const fetcher: typeof fetch = async () => new Response("no such session", { status: 404 });
    const b = new McpProxyToolBackend(DYNAMIC, "mache_", fetcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await b.notifyRootsChanged({} as unknown as Env, ANONYMOUS_REQUEST);
    await b.notifyRootsChanged(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(recorded(warn)).toEqual([
      {
        target: "mcp_proxy", op: "notify_roots_changed", outcome: "failed", ...UPSTREAM_FIELDS,
        err: {
          type: "JsonRpcInvocationError",
          message: 'manifest: no URL var "MACHE_MCP_URL" configured — cannot tell the upstream of mache_* tools that the roots changed',
        },
      },
      {
        target: "mcp_proxy", op: "notify_roots_changed", outcome: "refused", ...UPSTREAM_FIELDS,
        err: { type: "JsonRpcInvocationError", message: "upstream returned HTTP 404: no such session" },
      },
    ]);
  });

  it("a reverse-RPC answer the upstream refuses is recorded, and the call it came in goes on", async () => {
    const answers: unknown[] = [];
    const fetcher: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { method?: string; id?: unknown };
      if (body.method === "tools/call") {
        const events = [
          { jsonrpc: "2.0", id: 7, method: "roots/list" },
          { jsonrpc: "2.0", id: 0, result: { content: [{ type: "text", text: "done" }] } },
        ].map((message) => `data: ${JSON.stringify(message)}\n\n`).join("");
        return new Response(events, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      answers.push(body);
      return new Response("no waiter", { status: 400 });
    };
    const b = new McpProxyToolBackend(DYNAMIC, "mache_", fetcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await b.invoke("mache_get_overview", { repo: "x" }, envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(result).toEqual({ content: [{ type: "text", text: "done" }] });
    expect(answers).toEqual([{ jsonrpc: "2.0", id: 7, result: { roots: [] } }]);
    expect(recorded(warn)).toEqual([{
      target: "mcp_proxy", op: "answer_reverse_rpc", outcome: "refused", ...UPSTREAM_FIELDS, method: "roots/list",
      err: { type: "JsonRpcInvocationError", message: "upstream returned HTTP 400: no waiter" },
    }]);
  });
});

// ── A listed tool is MCP's Tool (ADR-0006, amended 2026-12-23) ────────────
//
// Each entry of an upstream's listing is read by MCP's Tool, from the
// vendored schema, and listed with the members the gateway writes, as the
// upstream lists them. A client reads a listing whole, so an entry the
// definition refuses is left out alone, and recorded with why.
describe("McpProxyToolBackend — a listed tool is MCP's Tool", () => {
  afterEach(() => vi.restoreAllMocks());

  const DYNAMIC = declaredProxy({
    protocolMode: "current",
    urlBinding: "MACHE_MCP_URL", tools: [], dynamicTools: true, stripPrefix: "mache_",
  });

  /** A backend that has listed `tools`, as its upstream answered them. */
  async function listed(tools: unknown[]): Promise<McpProxyToolBackend> {
    const { fetcher } = mockFetch(() => jsonResponse({ tools }));
    const b = new McpProxyToolBackend(DYNAMIC, "mache_", fetcher);
    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    return b;
  }

  it("each member MCP's Tool defines is written or withheld", () => {
    expect(Object.keys(LISTED_TOOL_MEMBERS).sort()).toEqual(Object.keys(mcpSchema.$defs.Tool.properties).sort());
  });

  it("a tool is listed with the members the gateway writes, as its upstream lists them, and no other", async () => {
    const inputSchema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { repo: { type: "string" } },
      required: ["repo"],
    };
    const outputSchema = { type: "array", items: { type: "string" } };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const b = await listed([{
      name: "get_overview", title: "Overview", description: "structural overview", inputSchema, outputSchema,
      annotations: { readOnlyHint: true }, icons: [{ src: "https://icons.example/overview.png" }],
      _meta: { "com.example/build": "7" }, notAMember: true,
    }]);
    expect(b.tools()).toStrictEqual([{
      name: "mache_get_overview", title: "Overview", description: "structural overview", inputSchema, outputSchema,
    }]);
    expect(recorded(warn)).toEqual([]);
  });

  it("a tool that lists no title, description or output schema is listed with none", async () => {
    const b = await listed([{ name: "find_callers", inputSchema: { type: "object" } }]);
    expect(b.tools()).toStrictEqual([{ name: "mache_find_callers", inputSchema: { type: "object" } }]);
  });

  it("a member the gateway withholds is not read, so one MCP's Tool would refuse leaves no tool out", async () => {
    const b = await listed([{ name: "find_callers", inputSchema: { type: "object" }, annotations: "read-only", icons: 1, _meta: [] }]);
    expect(b.tools()).toStrictEqual([{ name: "mache_find_callers", inputSchema: { type: "object" } }]);
  });

  it("an entry MCP's Tool refuses is left out, recorded with why, each problem once, and the others are listed", async () => {
    const valid = { name: "get_overview", inputSchema: { type: "object" } };
    const entries: unknown[] = [
      valid,
      { name: "no_schema" },
      { name: "array_args", inputSchema: { type: "array" } },
      { name: 7, inputSchema: { type: "object" } },
      "find_callers",
      { name: "", inputSchema: { type: "object" } },
      { name: "titled", title: 3, inputSchema: { type: "object" } },
      { name: "twice", inputSchema: { type: "object" } },
      { name: "twice", description: "listed again", inputSchema: { type: "object" } },
      "get_overview",
    ];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const b = await listed(entries);
    expect(b.tools()).toStrictEqual([{ ...valid, name: "mache_get_overview" }]);
    const refusal = (entry: unknown) => definitionRefusal("Tool", entry, "tool");
    expect(recorded(warn)).toEqual([{
      target: "mcp_proxy", op: "list_tools", outcome: "left_out", ...UPSTREAM_FIELDS,
      problems: [
        { problem: refusal(entries[1]), entries: [{ index: 1, name: "no_schema" }] },
        { problem: refusal(entries[2]), entries: [{ index: 2, name: "array_args" }] },
        { problem: refusal(entries[3]), entries: [{ index: 3 }] },
        { problem: refusal(entries[4]), entries: [{ index: 4 }, { index: 9 }] },
        { problem: "name: is empty", entries: [{ index: 5, name: "" }] },
        { problem: refusal(entries[6]), entries: [{ index: 6, name: "titled" }] },
        { problem: "name: is listed more than once", entries: [{ index: 7, name: "twice" }, { index: 8, name: "twice" }] },
      ],
    }]);
  });

  it("a name the record quotes is bounded, as a refusal's quotes are", async () => {
    const name = "n".repeat(5000);
    expect(boundedQuote(name)).not.toBe(name);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await listed([{ name }]);
    expect(recorded(warn)).toEqual([{
      target: "mcp_proxy", op: "list_tools", outcome: "left_out", ...UPSTREAM_FIELDS,
      problems: [{ problem: definitionRefusal("Tool", { name }, "tool"), entries: [{ index: 0, name: boundedQuote(name) }] }],
    }]);
  });

  it("an entry whose name the backend does not claim is another backend's, and not recorded", async () => {
    const { fetcher } = mockFetch(() => jsonResponse({ tools: [
      { name: "lsp_hover", inputSchema: { type: "object" } },
      { name: "other_tool" },
    ] }));
    const b = new McpProxyToolBackend({ ...DYNAMIC, stripPrefix: "", claims: ["lsp_hover"] }, "lsp_", fetcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(b.tools()).toStrictEqual([{ name: "lsp_hover", inputSchema: { type: "object" } }]);
    expect(recorded(warn)).toEqual([]);
  });
});

// ── A listing in pages (ADR-0006, amended 2026-12-31) ───────────────────────

describe("McpProxyToolBackend — a listing that comes in pages is read whole", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const SPEC = declaredProxy({ protocolMode: "current", urlBinding: "MACHE_MCP_URL", tools: [], dynamicTools: true, stripPrefix: "mache_" });
  const ENV = envWith("http://stub/");
  const tool = (name: string) => ({ name, inputSchema: { type: "object" } });
  /** A page that lists a tool of each of `names`, and gives what `more` holds besides. */
  const page = (names: string[], more: object = {}) => ({ tools: names.map(tool), ...more });
  const names = (b: McpProxyToolBackend) => b.tools().map((listed) => listed.name);
  const failed = (message: string, type = "JsonRpcInvocationError") =>
    ({ target: "mcp_proxy", op: "list_tools", outcome: "failed", ...UPSTREAM_FIELDS, err: { type, message } });

  /**
   * An upstream that answers each `tools/list` as `answer` says of the cursor
   * it is asked by, and anything else with an empty result; with each request
   * it was sent. It answers `most` of a listing's pages and no more, so a test
   * of a proxy that never stops asking ends.
   */
  function upstream(answer: (cursor: string | undefined) => object | Promise<object>, most = 10) {
    const got: Array<{ method: string; params?: { cursor?: string; _meta?: unknown } }> = [];
    let left = most;
    const { fetcher } = mockFetch(async (_method, body) => {
      const message = body as (typeof got)[number];
      got.push(message);
      if (message.method !== "tools/list") return jsonResponse({});
      left = message.params?.cursor === undefined ? most - 1 : left - 1;
      if (left < 0) throw new Error(`asked for more than ${most} pages`);
      const says = await answer(message.params?.cursor);
      return says instanceof Response ? says : jsonResponse(says);
    });
    return { fetcher, got, cursors: () => got.filter(({ method }) => method === "tools/list").map(({ params }) => params?.cursor) };
  }

  it("asks for each page by the cursor the one before it gave, on either revision, and lists the tools of all", async () => {
    // A cursor is the upstream's own text, sent back as it came.
    const [second, third] = ["{\"at\": 2} é ", "null"];
    const pages: Record<string, object> = {
      "": page(["one", "two"], { nextCursor: second }),
      [second]: page([], { nextCursor: third }),
      [third]: page(["three"]),
    };
    for (const protocolMode of ["current", "next"] as const) {
      const { fetcher, got } = upstream((cursor) => pages[cursor ?? ""]!);
      const b = new McpProxyToolBackend({ ...SPEC, protocolMode }, "mache_", fetcher);
      await b.refreshTools(ENV, ANONYMOUS_REQUEST);
      expect(names(b)).toEqual(["mache_one", "mache_two", "mache_three"]);

      const listings = got.filter(({ method }) => method === "tools/list");
      if (protocolMode === "current") {
        expect(listings.map(({ params }) => params)).toEqual([undefined, { cursor: second }, { cursor: third }]);
      } else {
        const { _meta } = listings[0]!.params!;
        expect(listings.map(({ params }) => params)).toEqual([{ _meta }, { _meta, cursor: second }, { _meta, cursor: third }]);
        for (const message of listings) expect(definitionRefusal("ListToolsRequest", message, "message")).toBeUndefined();
      }
      // Kept for its minute whole.
      await b.refreshTools(ENV, ANONYMOUS_REQUEST);
      expect(got.filter(({ method }) => method === "tools/list")).toHaveLength(3);
    }
  });

  it("a page whose nextCursor is absent, null or empty is the last", async () => {
    for (const more of [{}, { nextCursor: null }, { nextCursor: "" }]) {
      const { fetcher, cursors } = upstream((cursor) => (cursor === undefined ? page(["one"], { nextCursor: "2" }) : page(["two"], more)));
      const b = new McpProxyToolBackend(SPEC, "mache_", fetcher);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await b.refreshTools(ENV, ANONYMOUS_REQUEST);
      expect(names(b), JSON.stringify(more)).toEqual(["mache_one", "mache_two"]);
      expect(cursors(), JSON.stringify(more)).toEqual([undefined, "2"]);
      expect(recorded(warn)).toEqual([]);
    }
  });

  it("a page that cannot be had fails the listing: the tools listed before stay, and the next listing begins at the first page", async () => {
    const refusal = (error: unknown) => Response.json({ jsonrpc: "2.0", id: 0, error });
    let second: () => object = () => page(["two"]);
    const { fetcher, cursors } = upstream((cursor) => (cursor === undefined ? page(["one"], { nextCursor: "2" }) : second()));
    const b = new McpProxyToolBackend(SPEC, "mache_", fetcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    await b.refreshTools(ENV, ANONYMOUS_REQUEST);
    now.mockReturnValue(1_800_000_060_001);

    const NOT_TEXT = "upstream tools/list answered with a nextCursor that is not text";
    const cases: Array<[() => object, ReturnType<typeof failed>]> = [
      [() => new Response("no", { status: 503 }), failed("upstream tools/list returned HTTP 503: no")],
      [() => refusal({ code: -32602, message: "no such cursor" }), failed("upstream tools/list refused the call: no such cursor")],
      [() => ({ nextCursor: "3" }), failed("upstream tools/list answered with a result that lists no tools")],
      [() => { throw new Error("the connection was reset"); }, failed("the connection was reset", "Error")],
      ...[7, 0, true, false, ["3"], { at: 3 }].map((nextCursor): [() => object, ReturnType<typeof failed>] =>
        [() => page(["three"], { nextCursor }), failed(NOT_TEXT)]),
    ];
    for (const [answer, record] of cases) {
      second = answer;
      const [asked, said] = [cursors().length, recorded(warn).length];
      await b.refreshTools(ENV, ANONYMOUS_REQUEST);
      expect(recorded(warn).slice(said)).toEqual([record]);
      expect(cursors().slice(asked)).toEqual([undefined, "2"]);
      expect(names(b)).toEqual(["mache_one", "mache_two"]);
    }

    second = () => page(["other"]);
    await b.refreshTools(ENV, ANONYMOUS_REQUEST);
    expect(names(b)).toEqual(["mache_one", "mache_other"]);
  });

  it("a cursor the upstream gives twice in a listing ends it as one with no end", async () => {
    // Each cursor's page gives the cursor after it, and the last one named an earlier one.
    for (const [given, cursors] of [
      [{ "": "a", a: "a" }, [undefined, "a"]],
      [{ "": "a", a: "b", b: "c", c: "a" }, [undefined, "a", "b", "c"]],
    ] as Array<[Record<string, string>, Array<string | undefined>]>) {
      const asked = upstream((cursor) => page([`at_${cursor ?? "first"}`], { nextCursor: given[cursor ?? ""] }));
      const b = new McpProxyToolBackend(SPEC, "mache_", asked.fetcher);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await b.refreshTools(ENV, ANONYMOUS_REQUEST);
      expect(asked.cursors()).toEqual(cursors);
      expect(names(b)).toEqual([]);
      expect(recorded(warn)).toEqual([failed("upstream tools/list answered with a nextCursor it had given before, so its pages do not end")]);
      warn.mockRestore();
    }
  });

  it("an upstream whose pages do not end is asked for none that nobody waits for", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Each answer takes 9 seconds, `server/discover`'s among them where the
    // listing begins with it. So the last page asked for is asked for after 27.
    for (const [protocolMode, asked] of [["current", [undefined, "1", "2", "3"]], ["next", [undefined, "1", "2"]]] as const) {
      const { fetcher, cursors } = upstream((cursor) => {
        const at = Number(cursor ?? 0) + 1;
        return page([`tool_${at}`], { nextCursor: String(at) });
      });
      const slow: typeof fetch = async (input, init) => {
        vi.setSystemTime(Date.now() + 9_000);
        return fetcher(input, init);
      };
      const b = new McpProxyToolBackend({ ...SPEC, protocolMode }, "mache_", slow);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await b.refreshTools(ENV, ANONYMOUS_REQUEST);
      expect(cursors()).toEqual(asked);
      expect(names(b)).toEqual([]);
      expect(recorded(warn)).toEqual([failed("upstream tools/list had not given its last page in 30 s")]);
      warn.mockRestore();
    }
  });

  it("asks for each page on the revision the listing began on, whatever a call finds out meanwhile", async () => {
    let first: (listed: object) => void = () => {};
    const { fetcher, got } = upstream((cursor) => (cursor === undefined ? new Promise<object>((given) => { first = given; }) : page(["two"])));
    // It refuses a call on the sessionless revision, so the backend goes over to the legacy one.
    const refusesCalls: typeof fetch = async (input, init) => {
      const { method, params } = JSON.parse(String(init?.body)) as { method: string; params?: { _meta?: unknown } };
      if (method !== "tools/call") return fetcher(input, init);
      return params?._meta === undefined ? jsonResponse({ content: [{ type: "text", text: "ok" }] }) : new Response("what is this", { status: 400 });
    };
    const b = new McpProxyToolBackend({ ...SPEC, protocolMode: "auto" }, "mache_", refusesCalls);
    const listing = b.refreshTools(ENV, ANONYMOUS_REQUEST);
    await vi.waitFor(() => expect(got.map(({ method }) => method)).toEqual(["server/discover", "tools/list"]));
    await b.invoke("mache_one", {}, ENV, ANONYMOUS_REQUEST);
    first(page(["one"], { nextCursor: "2" }));
    await listing;
    expect(names(b)).toEqual(["mache_one", "mache_two"]);
    const listings = got.filter(({ method }) => method === "tools/list");
    expect(listings.map(({ params }) => [params?.cursor, params?._meta])).toEqual([[undefined, listings[0]!.params!._meta], ["2", listings[0]!.params!._meta]]);
    expect(listings[0]!.params!._meta).toBeTypeOf("object");
  });

  it("asks for each page in the session held, and again in another where the upstream has let that one go", async () => {
    const sent: Array<[method: string, session: string | undefined, cursor: string | undefined]> = [];
    let opened = 0;
    const fetcher: typeof fetch = async (_input, init) => {
      const { method, params } = JSON.parse(String(init?.body)) as { method: string; params?: { cursor?: string } };
      const session = (init?.headers as Record<string, string>)["Mcp-Session-Id"];
      sent.push([method, session, params?.cursor]);
      if (method === "initialize") {
        opened += 1;
        const answer = jsonResponse({ protocolVersion: "2024-11-05", capabilities: {} });
        answer.headers.set("Mcp-Session-Id", `session-${opened}`);
        return answer;
      }
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (params?.cursor === undefined) return jsonResponse(page(["one"], { nextCursor: "2" }));
      return session === "session-1" ? new Response("no such session", { status: 404 }) : jsonResponse(page(["two"]));
    };
    const b = new McpProxyToolBackend({ ...SPEC, requiresSession: true }, "mache_", fetcher);
    await b.refreshTools(ENV, ANONYMOUS_REQUEST);
    expect(names(b)).toEqual(["mache_one", "mache_two"]);
    const opens = (session: string) => [["initialize", undefined, undefined], ["notifications/initialized", session, undefined]];
    expect(sent).toEqual([
      ...opens("session-1"), ["tools/list", "session-1", undefined], ["tools/list", "session-1", "2"],
      ...opens("session-2"), ["tools/list", "session-2", "2"],
    ]);
  });

  it("reads the entries of all its pages together: a name two of them give names neither, and each backend lists what it claims", async () => {
    const { fetcher } = upstream((cursor) => (cursor === undefined
      ? page(["hover", "twice"], { nextCursor: "2" })
      : { tools: [tool("callers"), tool("twice"), { name: "no_schema" }] }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const b = new McpProxyToolBackend(SPEC, "mache_", fetcher);
    await b.refreshTools(ENV, ANONYMOUS_REQUEST);
    expect(names(b)).toEqual(["mache_hover", "mache_callers"]);
    expect(recorded(warn)).toEqual([{
      target: "mcp_proxy", op: "list_tools", outcome: "left_out", ...UPSTREAM_FIELDS,
      problems: [
        { problem: "name: is listed more than once", entries: [{ index: 1, name: "twice" }, { index: 3, name: "twice" }] },
        { problem: definitionRefusal("Tool", { name: "no_schema" }, "tool"), entries: [{ index: 4, name: "no_schema" }] },
      ],
    }]);

    const claims = new McpProxyToolBackend({ ...SPEC, stripPrefix: "", claims: ["callers"] }, "", fetcher);
    await claims.refreshTools(ENV, ANONYMOUS_REQUEST);
    expect(names(claims)).toEqual(["callers"]);
  });
});

// ── Outbound Mcp-Method / Mcp-Name derivation (SEP-2243 / cloister-da49a6) ─
//
// Cloister's edge rejects requests whose routing headers disagree with the
// body. The proxy leg must therefore DERIVE its outbound headers from the body
// it sends — emitting anything else would make cloister the lying
// intermediary its own edge rejects.
describe("McpProxyToolBackend — outbound header derivation", () => {
  function headerCapturingFetch(respond: (method: string, body: unknown) => Response) {
    const seen: Array<{ headers: Record<string, string>; body: { method?: string; params?: { name?: string } } }> = [];
    const fetcher: typeof fetch = async (_input, init) => {
      const h: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => { h[k.toLowerCase()] = v; });
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      seen.push({ headers: h, body });
      return respond(body?.method ?? "", body);
    };
    return { fetcher, seen };
  }

  const spec = declaredProxy({
    urlBinding: "MACHE_MCP_URL",
    tools: [],
    dynamicTools: true,
    protocolMode: "next",   // sessionless: no initialize leg to special-case
  });

  it("every outbound POST carries Mcp-Method equal to its body method", async () => {
    const { fetcher, seen } = headerCapturingFetch(() => jsonResponse(TOOLS_LIST_RESULT));
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);
    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) {
      expect(call.headers["mcp-method"]).toBe(call.body.method);
    }
  });

  it("tools/call carries Mcp-Name equal to params.name; tools/list carries none", async () => {
    const { fetcher, seen } = headerCapturingFetch((method) =>
      method === "tools/call"
        ? jsonResponse({ content: [{ type: "text", text: "ok" }] })
        : jsonResponse(TOOLS_LIST_RESULT));
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);
    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    await b.invoke("mache_search", { q: "x" }, envWith("http://stub/"), ANONYMOUS_REQUEST);

    const listCalls = seen.filter(c => c.body?.method === "tools/list");
    const toolCalls = seen.filter(c => c.body?.method === "tools/call");
    expect(toolCalls.length).toBe(1);
    expect(toolCalls[0].headers["mcp-name"]).toBe(toolCalls[0].body.params?.name);
    for (const c of listCalls) expect(c.headers["mcp-name"]).toBeUndefined();
  });

  it("in a session, initialize and each notification name their method as a request does", async () => {
    const { fetcher, seen } = headerCapturingFetch((method) => {
      if (method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { protocolVersion: "2024-11-05", capabilities: {} } }), {
          status: 200, headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sid-1" },
        });
      }
      if (method.startsWith("notifications/")) return new Response(null, { status: 202 });
      return jsonResponse(TOOLS_LIST_RESULT);
    });
    const b = new McpProxyToolBackend({ ...spec, protocolMode: "current", requiresSession: true }, "mache_", fetcher);
    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    await b.notifyRootsChanged(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(seen.map((c) => [c.body.method, c.headers["mcp-method"], c.headers["mcp-session-id"]])).toEqual([
      ["initialize", "initialize", undefined],
      ["notifications/initialized", "notifications/initialized", "sid-1"],
      ["tools/list", "tools/list", "sid-1"],
      ["notifications/roots/list_changed", "notifications/roots/list_changed", "sid-1"],
    ]);

    // A roots notification that comes first opens the session it goes in.
    seen.length = 0;
    const untold = new McpProxyToolBackend({ ...spec, protocolMode: "current", requiresSession: true }, "mache_", fetcher);
    await untold.notifyRootsChanged(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(seen.map((c) => [c.body.method, c.headers["mcp-session-id"]])).toEqual([
      ["initialize", undefined], ["notifications/initialized", "sid-1"], ["notifications/roots/list_changed", "sid-1"],
    ]);
  });
});


// ── How long an upstream's listing is fresh (SEP-2549 / cloister-db6ac8) ───
describe("McpProxyToolBackend — how long its upstream's listing is fresh", () => {
  afterEach(() => vi.useRealTimers());

  const spec = declaredProxy({ protocolMode: "current", urlBinding: "MACHE_MCP_URL", tools: [], dynamicTools: true });

  /** A backend whose upstream gives `pages`, one after another, a second after the one before; and what it says as the last came. */
  async function listed(...pages: object[]): Promise<McpProxyToolBackend> {
    vi.useFakeTimers({ toFake: ["Date"] });
    const rest = pages.map((given, at) => ({ ...TOOLS_LIST_RESULT, tools: [], ...given, ...(at + 1 < pages.length ? { nextCursor: String(at) } : {}) }));
    const { fetcher } = mockFetch(() => {
      vi.setSystemTime(Date.now() + 1_000);
      return jsonResponse(rest.shift());
    });
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);
    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(rest).toEqual([]);
    return b;
  }

  it("says what is left of the time the upstream gave, and nothing where it gave none", async () => {
    const b = await listed({ ttlMs: 30_000 });
    for (const [after, left] of [[0, 30_000], [29_999, 1], [1, 0], [30_000, 0]] as const) {
      vi.setSystemTime(Date.now() + after);
      expect(b.listingTtlMs()).toBe(left);
    }
    expect((await listed({ ttlMs: 0 })).listingTtlMs()).toBe(0);
    expect((await listed({})).listingTtlMs()).toBeUndefined();
  });

  it("says nothing of a listing whose upstream gave it no time, though it gave the one before a time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const listings: object[] = [{ ...TOOLS_LIST_RESULT, ttlMs: 90_000 }, TOOLS_LIST_RESULT];
    const { fetcher } = mockFetch(() => jsonResponse(listings.shift()));
    const b = new McpProxyToolBackend(spec, "mache_", fetcher);
    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    vi.setSystemTime(Date.now() + 60_000);
    expect(b.listingTtlMs()).toBe(30_000);
    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(b.listingTtlMs()).toBeUndefined();
  });

  it("of several pages, the one that is fresh for the shortest time says, each from when it came", async () => {
    expect((await listed({ ttlMs: 10_000 }, {}, { ttlMs: 9_000 })).listingTtlMs()).toBe(8_000);
    expect((await listed({ ttlMs: 60_000 }, { ttlMs: 5_000 }, {})).listingTtlMs()).toBe(4_000);
    expect((await listed({}, {})).listingTtlMs()).toBeUndefined();
  });

  it("a ttlMs that is not MCP's, whole milliseconds and never negative, says nothing", async () => {
    for (const ttlMs of [-1, 1.5, "30000", null, true, 2 ** 60]) {
      expect((await listed({ ttlMs })).listingTtlMs(), JSON.stringify(ttlMs)).toBeUndefined();
    }
  });
});

describe("McpProxyToolBackend — an upstream's answer, read as Streamable HTTP writes it", () => {
  afterEach(() => vi.restoreAllMocks());

  const STATIC = declaredProxy({ protocolMode: "current", urlBinding: "MACHE_MCP_URL", tools: [], dynamicTools: false, stripPrefix: "mache_" });
  const DYNAMIC: HttpForwardBackend = { ...STATIC, dynamicTools: true };
  const SESSION: HttpForwardBackend = { ...STATIC, requiresSession: true };
  const CALL_RESULT = { content: [{ type: "text", text: "ok" }] };
  const ANSWERS = "where MCP's Streamable HTTP has a server answer a request with application/json or text/event-stream";

  /** A JSON-RPC response to request `id`, with `result`. */
  const response = (result: unknown, id: unknown = 0) => ({ jsonrpc: "2.0", id, result });
  /** One event of a stream, whose data is `message` as JSON, with an event ID if one is given. */
  const sse = (message: unknown, id?: string) => `${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(message)}\n\n`;

  /**
   * An answer whose Content-Type is `type` (none when undefined) and whose
   * body is `chunks`, then its end: closed, failed with an error, or held
   * open, so a reader that waited for it would wait for ever. `cancelled`
   * records whether the proxy let go of it.
   */
  function answerOf(
    type: string | undefined,
    chunks: string[],
    end: "close" | "open" | Error,
    cancelled = { value: false },
  ): Response {
    const queue = [...chunks];
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = queue.shift();
        if (next !== undefined) controller.enqueue(new TextEncoder().encode(next));
        else if (end === "close") controller.close();
        else if (end instanceof Error) controller.error(end);
      },
      cancel() { cancelled.value = true; },
    });
    return new Response(body, { status: 200, headers: type === undefined ? {} : { "Content-Type": type } });
  }

  /** The message `invoke` is refused with. */
  async function refusal(b: McpProxyToolBackend): Promise<string> {
    return b.invoke("mache_x", {}, envWith("http://stub/"), ANONYMOUS_REQUEST).then(
      () => { throw new Error("the call was answered"); },
      (error: unknown) => (error as Error).message,
    );
  }

  /** A session upstream that answers `initialize` with `answer` and every call with CALL_RESULT. */
  function sessionUpstream(answer: () => Response): typeof fetch {
    return async (_input, init) => {
      const method = JSON.parse(String(init?.body)).method;
      if (method === "initialize") return answer();
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      return jsonResponse(CALL_RESULT);
    };
  }

  it("a listing answered with an event stream is read past a comment, the priming event and a notification, and the rest is let go of", async () => {
    const cancelled = { value: false };
    const fetcher: typeof fetch = async () => answerOf("text/event-stream", [
      ": the stream opens\n\n",
      "id: 1\ndata:\n\n",
      sse({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "listing" } }),
      sse(response(TOOLS_LIST_RESULT), "2"),
    ], "open", cancelled);
    const b = new McpProxyToolBackend(DYNAMIC, "mache_", fetcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await b.refreshTools(envWith("http://stub/"), ANONYMOUS_REQUEST);
    expect(recorded(warn)).toEqual([]);
    expect(b.tools().map((t) => t.name).sort()).toEqual(["mache_find_callers", "mache_get_overview"]);
    expect(cancelled.value).toBe(true);
  });

  it("a media type is read by its grammar, whatever its case and parameters", async () => {
    const asStream = new McpProxyToolBackend(STATIC, "mache_", async () =>
      answerOf("Text/Event-Stream; charset=utf-8", [sse(response(CALL_RESULT))], "close"));
    expect(await asStream.invoke("mache_x", {}, envWith("http://stub/"), ANONYMOUS_REQUEST)).toEqual(CALL_RESULT);

    const asJson = new McpProxyToolBackend(STATIC, "mache_", async () =>
      answerOf("Application/JSON; charset=utf-8", [JSON.stringify(response(CALL_RESULT))], "close"));
    expect(await asJson.invoke("mache_x", {}, envWith("http://stub/"), ANONYMOUS_REQUEST)).toEqual(CALL_RESULT);
  });

  it("an answer of another media type, of none, or of a Content-Type that is no MIME type is refused by name, and let go of", async () => {
    for (const [type, named] of [
      ["text/plain", "the media type text/plain"],
      ["application/jsonl", "the media type application/jsonl"],
      ["text/event-streams", "the media type text/event-streams"],
      [undefined, "no Content-Type"],
      ["application/json, text/event-stream", 'the Content-Type "application/json, text/event-stream", which is no MIME type'],
    ] as const) {
      const cancelled = { value: false };
      const b = new McpProxyToolBackend(STATIC, "mache_", async () =>
        answerOf(type, [JSON.stringify(response(CALL_RESULT))], "open", cancelled));
      expect(await refusal(b), String(type)).toBe(`upstream answered with ${named}, ${ANSWERS}`);
      expect(cancelled.value, String(type)).toBe(true);
    }
  });

  it("initialize answered with an event stream is read, and the version it names is checked", async () => {
    const initialize = (result: unknown) => () => answerOf("text/event-stream", [sse(response(result))], "close");

    const agreed = new McpProxyToolBackend(SESSION, "mache_", sessionUpstream(initialize({ protocolVersion: "2024-11-05", capabilities: {} })));
    expect(await agreed.invoke("mache_x", {}, envWith("http://stub/"), ANONYMOUS_REQUEST)).toEqual(CALL_RESULT);

    const other = new McpProxyToolBackend(SESSION, "mache_", sessionUpstream(initialize({ protocolVersion: "1999-01-01", capabilities: {} })));
    expect(await refusal(other)).toBe("upstream unreachable: upstream protocolVersion mismatch: got 1999-01-01, expected 2024-11-05");
  });

  it("what an upstream asks is answered in the session it asks in, with the roots of the peer its request is made for and, where that serves every peer, with none", async () => {
    const asks = (id: string) => sse({ jsonrpc: "2.0", id, method: "roots/list" });
    const answers: unknown[] = [];
    let ready = false;
    let opened = 0;
    let ended: (() => void) | undefined;
    const fetcher: typeof fetch = async (_input, init) => {
      const { method, id, result } = JSON.parse(String(init?.body)) as { method?: string; id?: unknown; result?: { roots: unknown[] } };
      const session = (init?.headers as Record<string, string>)["Mcp-Session-Id"];
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === undefined) {
        answers.push([id, session, result?.roots.length]);
        return new Response(null, { status: 202 });
      }
      if (!ready) return new Response("not yet", { status: 503 });
      if (method === "initialize") {
        opened += 1;
        const greeted = answerOf("text/event-stream", [asks(`greeting ${opened}`), sse(response({ protocolVersion: "2024-11-05", capabilities: {} }))], "close");
        greeted.headers.set("Mcp-Session-Id", `session-${opened}`);
        return greeted;
      }
      if (method === "tools/list") return answerOf("text/event-stream", [asks("listing"), sse(response(TOOLS_LIST_RESULT))], "close");
      // The first call's answer is held until another call has had the session replaced.
      if (session === "session-1" && ended !== undefined) return new Response("no such session", { status: 404 });
      if (session === "session-1") await new Promise<void>((end) => { ended = end; });
      return answerOf("text/event-stream", [asks(`a call in ${session}`), sse(response(CALL_RESULT))], "close");
    };
    setRoots("sha256:a", [{ uri: "file:///work" }]);
    try {
      const b = new McpProxyToolBackend({ ...SESSION, dynamicTools: true }, "mache_", fetcher);
      const [env, request] = [envWith("http://stub/"), requestOf("sha256:a")];
      await b.refreshTools(env, request);
      // The first listing failed, so the next is made for the peer that lists.
      ready = true;
      await b.refreshTools(env, request);
      const first = b.invoke("mache_x", {}, env, request);
      await vi.waitFor(() => expect(ended).toBeDefined());
      await b.invoke("mache_x", {}, env, request);
      ended!();
      await first;
      expect(answers).toEqual([
        ["greeting 1", "session-1", 0], ["listing", "session-1", 0],
        ["greeting 2", "session-2", 0], ["a call in session-2", "session-2", 1],
        ["a call in session-1", "session-1", 1],
      ]);
    } finally {
      resetRootsStateForTests();
    }
  });

  it("initialize answered with no protocol version, or with an error, is refused", async () => {
    const none = new McpProxyToolBackend(SESSION, "mache_", sessionUpstream(() => jsonResponse({ capabilities: {} })));
    expect(await refusal(none)).toBe(
      "upstream unreachable: upstream initialize answered with a result that names no protocol version: " +
        "protocolVersion: Invalid input: expected string, received undefined",
    );

    const error = { code: -32000, message: "not ready" };
    const refused = new McpProxyToolBackend(SESSION, "mache_", sessionUpstream(() =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 0, error }), { status: 200, headers: { "Content-Type": "application/json" } })));
    expect(await refusal(refused)).toBe(`upstream unreachable: ${upstreamRpcRefusal("upstream initialize", error).message}`);
  });

  it("an event whose data is not JSON, or is no message MCP defines, is refused", async () => {
    const reason = (() => {
      try { JSON.parse("{not json"); } catch (error) { return (error as Error).message; }
      throw new Error("the text parsed as JSON");
    })();
    for (const [data, expected] of [
      ["{not json", `upstream sent an event whose data is not JSON: ${reason}`],
      ["[1, 2]", "upstream sent an event whose data is JSON that is not a JSON-RPC message"],
      [
        JSON.stringify({ jsonrpc: "2.0", id: 0 }),
        `upstream sent a JSON-RPC message MCP does not define: ${definitionRefusal("JSONRPCResultResponse", { jsonrpc: "2.0", id: 0 }, "message")}`,
      ],
    ] as const) {
      const b = new McpProxyToolBackend(STATIC, "mache_", async () => answerOf("text/event-stream", [`data: ${data}\n\n`], "open"));
      expect(await refusal(b), data).toBe(expected);
    }
  });

  it("a response to another request is refused, and an error that names no request is the upstream's refusal", async () => {
    for (const [answer, expected] of [
      [JSON.stringify(response(CALL_RESULT, 7)), "upstream answered request 0 with the response to request 7"],
      [JSON.stringify(response(CALL_RESULT, "0")), 'upstream answered request 0 with the response to request "0"'],
    ] as const) {
      const asJson = new McpProxyToolBackend(STATIC, "mache_", async () => answerOf("application/json", [answer], "close"));
      expect(await refusal(asJson), answer).toBe(expected);
      const asStream = new McpProxyToolBackend(STATIC, "mache_", async () => answerOf("text/event-stream", [`data: ${answer}\n\n`], "open"));
      expect(await refusal(asStream), answer).toBe(expected);
    }

    const error = { code: -32000, message: "the request could not be read" };
    const unnamed = new McpProxyToolBackend(STATIC, "mache_", async () =>
      answerOf("application/json", [JSON.stringify({ jsonrpc: "2.0", error })], "close"));
    expect(await refusal(unnamed)).toBe(upstreamRpcRefusal("upstream", error).message);
  });

  it("a stream that ends before the answer is refused, naming the last event ID it set", async () => {
    const primed = new McpProxyToolBackend(STATIC, "mache_", async () => answerOf("text/event-stream", ["id: 5\ndata:\n\n"], "close"));
    expect(await refusal(primed)).toBe('upstream ended its event stream before it answered; its last event ID was "5", and cloister resumes no stream');

    const bare = new McpProxyToolBackend(STATIC, "mache_", async () => answerOf("text/event-stream", [": nothing\n\n"], "close"));
    expect(await refusal(bare)).toBe("upstream ended its event stream before it answered");
  });

  it("a stream that fails as it is read is refused with its error", async () => {
    const b = new McpProxyToolBackend(STATIC, "mache_", async () =>
      answerOf("text/event-stream", ["id: 1\ndata:\n\n"], new Error("connection reset")));
    expect(await refusal(b)).toBe("upstream's event stream failed as it was read: connection reset");
  });
});
