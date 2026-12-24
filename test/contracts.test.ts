/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { createExecutionContext } from "cloudflare:test";
import { afterEach, describe, it, expect } from "vitest";
import { MAX_REQUEST_BODY_BYTES, McpEdgeRoute } from "../src/routes/mcp.ts";
import { McpProxyToolBackend } from "../src/manifest/backends/mcp-proxy.ts";
import type { AfterAnswer } from "../src/router.ts";
import { ANONYMOUS_PEER, getRoots, resetRootsStateForTests, setRoots } from "../src/routes/roots-state.ts";
import {
  JsonRpcInvocationError,
  MAX_QUOTED_TEXT,
  boundedQuote,
  definitionProblems,
  valueResult,
  type CallToolResult,
  type ToolBackend,
} from "../src/backends.ts";
import mcpSchema from "../src/generated/mcp/protocol.2026-07-28.json";
import type { Env, JsonRpcResponse, McpTool } from "../src/types.ts";
import { GOLDEN_GATEWAY } from "./helpers/signed-request.ts";

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * A root the gate pins with no notme behind it: RFC 8032 §7.1 TEST 1's public
 * key, in base64. The gate enforces, finds no CA bundle, and refuses every call.
 */
const PINNED_ROOT = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";

const tool = (name: string): McpTool => ({
  name,
  description: `${name} (test)`,
  inputSchema: { type: "object", properties: {}, required: [] },
});

type Behavior = (name: string, args: Record<string, unknown>) => Promise<unknown> | unknown;

/** A behavior's answer that is a tool's result as it stands, not a value to write as one. */
class ToolResult {
  readonly result: CallToolResult;
  constructor(result: CallToolResult) { this.result = result; }
}

class FakeBackend implements ToolBackend {
  invocations: Array<{ name: string; args: Record<string, unknown> }> = [];
  private prefix: string;
  private toolDefs: McpTool[];
  private behavior: Behavior;
  constructor(prefix: string, toolDefs: McpTool[], behavior: Behavior = async () => ({ ok: true })) {
    this.prefix = prefix;
    this.toolDefs = toolDefs;
    this.behavior = behavior;
  }
  tools()                          { return this.toolDefs; }
  handles(name: string)            { return name.startsWith(this.prefix); }
  /** The behavior's value as a tool's result, as the Durable Object backend writes one; a behavior that returns a result is passed on as it is. */
  async invoke(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    this.invocations.push({ name, args });
    const value = await this.behavior(name, args);
    return value instanceof ToolResult ? value.result : valueResult(value);
  }
}

function fakeEnv(): Env { return { CLOISTER_MODE: "dev" } as Env; }  // ADR-0053: explicit dev opt-out (gate off)

async function postMcp(route: McpEdgeRoute, body: unknown): Promise<JsonRpcResponse> {
  const res = await route.handle(
    new Request("http://x/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    fakeEnv(), createExecutionContext(),
  );
  return (await res.json()) as JsonRpcResponse;
}

// ── EdgeRoute contract ─────────────────────────────────────────────────────

describe("McpEdgeRoute.match", () => {
  it("matches /mcp exactly", () => {
    const r = new McpEdgeRoute([], GOLDEN_GATEWAY);
    expect(r.match(new Request("http://x/mcp"))).toBe(true);
    expect(r.match(new Request("http://x/mcp?q=1"))).toBe(true);
  });

  it("does not match /mcp/foo or other paths", () => {
    const r = new McpEdgeRoute([], GOLDEN_GATEWAY);
    expect(r.match(new Request("http://x/mcp/foo"))).toBe(false);
    expect(r.match(new Request("http://x/health"))).toBe(false);
    expect(r.match(new Request("http://x/"))).toBe(false);
  });
});

// ── tools/list aggregation ────────────────────────────────────────────────

describe("McpEdgeRoute tools/list aggregation", () => {
  it("returns union of tools across all backends in declaration order", async () => {
    const a = new FakeBackend("a_", [tool("a_one"), tool("a_two")]);
    const b = new FakeBackend("b_", [tool("b_one")]);
    const route = new McpEdgeRoute([a, b], GOLDEN_GATEWAY);
    const res = await postMcp(route, { jsonrpc: "2.0", method: "tools/list", id: 1 });
    const names = ((res.result as { tools: McpTool[] }).tools).map(t => t.name);
    expect(names).toEqual(["a_one", "a_two", "b_one"]);
  });

  it("returns empty list when no backends are registered", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const res = await postMcp(route, { jsonrpc: "2.0", method: "tools/list", id: 1 });
    expect((res.result as { tools: McpTool[] }).tools).toEqual([]);
  });

  it("rejects construction when two backends advertise the same tool name", () => {
    const a = new FakeBackend("a_", [tool("dup")]);
    const b = new FakeBackend("b_", [tool("dup")]);
    expect(() => new McpEdgeRoute([a, b], GOLDEN_GATEWAY)).toThrow(/duplicate tool name/i);
  });
});

// ── tools/call dispatch ───────────────────────────────────────────────────

describe("McpEdgeRoute tools/call dispatch", () => {
  it("routes to the first backend whose handles(name) is true", async () => {
    const a = new FakeBackend("a_", [tool("a_x")], async () => ({ from: "a" }));
    const b = new FakeBackend("b_", [tool("b_x")], async () => ({ from: "b" }));
    const route = new McpEdgeRoute([a, b], GOLDEN_GATEWAY);

    await postMcp(route, {
      jsonrpc: "2.0", method: "tools/call",
      params: { name: "b_x", arguments: { k: 1 } }, id: 7,
    });
    expect(a.invocations).toEqual([]);
    expect(b.invocations).toEqual([{ name: "b_x", args: { k: 1 } }]);
  });

  it("wraps backend result as MCP content text", async () => {
    const a = new FakeBackend("a_", [tool("a_x")], async () => ({ count: 42 }));
    const route = new McpEdgeRoute([a], GOLDEN_GATEWAY);
    const res = await postMcp(route, {
      jsonrpc: "2.0", method: "tools/call",
      params: { name: "a_x", arguments: {} }, id: 1,
    });
    const result = res.result as { content: Array<{ type: string; text: string }> };
    expect(result.content[0].type).toBe("text");
    expect(JSON.parse(result.content[0].text)).toEqual({ count: 42 });
  });

  it("returns -32602 for an unknown tool name, as MCP's InvalidParamsError", async () => {
    const a = new FakeBackend("a_", [tool("a_x")]);
    const route = new McpEdgeRoute([a], GOLDEN_GATEWAY);
    const res = await postMcp(route, {
      jsonrpc: "2.0", method: "tools/call",
      params: { name: "z_unknown", arguments: {} }, id: 9,
    });
    expect(res.error?.code).toBe(-32602);
  });

  it("maps JsonRpcInvocationError to a structured JSON-RPC error", async () => {
    const a = new FakeBackend("a_", [tool("a_x")], async () => {
      throw new JsonRpcInvocationError(-32602, "bad arg");
    });
    const route = new McpEdgeRoute([a], GOLDEN_GATEWAY);
    const res = await postMcp(route, {
      jsonrpc: "2.0", method: "tools/call",
      params: { name: "a_x", arguments: {} }, id: 3,
    });
    expect(res.error?.code).toBe(-32602);
    expect(res.error?.message).toBe("bad arg");
  });

  it("maps unexpected throws to -32603 internal error", async () => {
    const a = new FakeBackend("a_", [tool("a_x")], async () => { throw new Error("boom"); });
    const route = new McpEdgeRoute([a], GOLDEN_GATEWAY);
    const res = await postMcp(route, {
      jsonrpc: "2.0", method: "tools/call",
      params: { name: "a_x", arguments: {} }, id: 4,
    });
    expect(res.error?.code).toBe(-32603);
  });
});

// ── A tool's name is one backend's ────────────────────────────────────────

describe("McpEdgeRoute — a call reaches the backend that lists its name (ADR-0006, amended 2026-12-23)", () => {
  // Two upstreams that each list a tool named find_callers, proxied as the
  // root declaration proxies mache's callgraph group and LLO's query group:
  // the first is listed under its stripPrefix, the second as it is. A call
  // is the backend's whose listed name it is, whichever the manifest names
  // first, and reaches the upstream by the upstream's name.
  const upstream = (answer: string) => {
    const called: string[] = [];
    const fetcher: typeof fetch = async (_input, init) => {
      const message = JSON.parse(String(init?.body)) as { id: number; method: string; params?: { name?: string } };
      let result: unknown;
      if (message.method === "tools/list") {
        result = { tools: [{ name: "find_callers", inputSchema: { type: "object" } }] };
      } else if (message.method === "tools/call") {
        called.push(String(message.params?.name));
        result = { content: [{ type: "text", text: answer }] };
      } else {
        throw new Error(`the upstream is asked ${message.method}`);
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    };
    return { fetcher, called };
  };
  const env = { CLOISTER_MODE: "dev", MACHE_MCP_URL: "http://mache.test/mcp", LLO_MCP_URL: "http://llo.test/mcp" } as unknown as Env;
  const post = async (route: McpEdgeRoute, body: unknown): Promise<JsonRpcResponse> => {
    const res = await route.handle(
      new Request("http://x/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      env, createExecutionContext(),
    );
    return (await res.json()) as JsonRpcResponse;
  };

  it("sends find_callers to the backend that lists it, though the manifest names the other first", async () => {
    const mache = upstream("from mache");
    const llo = upstream("from llo");
    const route = new McpEdgeRoute([
      new McpProxyToolBackend(
        { protocolMode: "current", urlBinding: "MACHE_MCP_URL", tools: [], dynamicTools: true, stripPrefix: "mache_", claims: ["find_callers"] },
        "mache_", mache.fetcher,
      ),
      new McpProxyToolBackend(
        { protocolMode: "current", urlBinding: "LLO_MCP_URL", tools: [], dynamicTools: true, claims: ["find_callers"] },
        "", llo.fetcher,
      ),
    ], GOLDEN_GATEWAY);

    // Before either backend has asked its upstream for its tools.
    const call = (id: number, name: string) => post(route, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
    expect((await call(1, "find_callers")).result).toEqual({ content: [{ type: "text", text: "from llo" }] });
    expect((await call(2, "mache_find_callers")).result).toEqual({ content: [{ type: "text", text: "from mache" }] });
    expect({ mache: mache.called, llo: llo.called }).toEqual({ mache: ["find_callers"], llo: ["find_callers"] });

    const listed = await post(route, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect((listed.result as { tools: McpTool[] }).tools.map((t) => t.name)).toEqual(["find_callers", "mache_find_callers"]);
  });
});

// ── HTTP method gating ─────────────────────────────────────────────────────

describe("McpEdgeRoute HTTP methods", () => {
  // `/mcp` serves POST alone. A GET asks for a stream of the messages a server
  // sends a client unasked, and the edge sends none, so it is answered as every
  // other method is: 405, naming the one served (ADR-0015, amended 2026-12-23).
  it.each(["GET", "HEAD", "PUT", "DELETE"])("answers %s /mcp with 405, naming POST", async (method) => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const res = await route.handle(
      new Request("http://x/mcp", { method }),
      fakeEnv(), createExecutionContext(),
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
    expect(await res.text()).toBe("method not allowed");
  });

  it("GET /mcp echoes the request Origin in Access-Control-Allow-Origin (default)", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const res = await route.handle(
      new Request("http://x/mcp", { headers: { Origin: "https://app.example.com" } }),
      fakeEnv(), createExecutionContext(),
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://app.example.com");
    await res.body?.cancel();
  });

  it("GET /mcp returns 'null' ACAO for an Origin not in ALLOWED_ORIGINS", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const res = await route.handle(
      new Request("http://x/mcp", { headers: { Origin: "https://evil.example" } }),
      { ALLOWED_ORIGINS: "https://app.example.com" } as unknown as Env, createExecutionContext(),
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("null");
    await res.body?.cancel();
  });
});

// ── Sessionless protocol surface (ADR-0015 Phase 2 / SEP-2575) ────────────
//
// Cloister supports two MCP protocol versions side-by-side. The
// `MCP-Protocol-Version` HTTP header selects sessionless mode on a
// per-request basis. These tests lock the sessionless surface in:
//
// - legacy clients still get `initialize` / `tools/list` etc.
// - sessionless clients get `server/discover`; `subscriptions/listen` is a
//   method the gateway does not implement
// - cross-mode method calls are rejected with -32601
// - version mismatches return HTTP-400 UnsupportedProtocolVersionError
// - header/payload protocolVersion disagreement returns HTTP-400
//
// A request MCP defines carries the `_meta` its RequestMetaObject requires
// (the revision and the client's capabilities), or the edge refuses it with
// InvalidParamsError before the gate (ADR-0015, amended 2026-12-23).

/** The `_meta` a request on the sessionless revision carries: what MCP's RequestMetaObject requires. */
function sessionlessMeta(version = "2026-07-28"): Record<string, unknown> {
  return {
    "io.modelcontextprotocol/protocolVersion":    version,
    "io.modelcontextprotocol/clientCapabilities": {},
  };
}

/** `body` with `sessionlessMeta(version)` as its params' `_meta`. */
function withSessionlessMeta(body: Record<string, unknown>, version?: string): Record<string, unknown> {
  return { ...body, params: { ...(body.params as Record<string, unknown> | undefined), _meta: sessionlessMeta(version) } };
}

async function postSessionless(
  route: McpEdgeRoute,
  body: unknown,
  protocolVersion: string,
): Promise<{ res: Response; body: JsonRpcResponse }> {
  const res = await route.handle(
    new Request("http://x/mcp", {
      method: "POST",
      headers: {
        "Content-Type":         "application/json",
        "MCP-Protocol-Version": protocolVersion,
      },
      body: JSON.stringify(body),
    }),
    fakeEnv(), createExecutionContext(),
  );
  return { res, body: (await res.json()) as JsonRpcResponse };
}

describe("McpEdgeRoute sessionless protocol (Phase 2)", () => {
  const NEXT = "2026-07-28";  // the released revision (was the 2026-XX-XX placeholder)

  it("server/discover answers MCP's DiscoverResult: the versions, the capabilities and how long to keep them", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const { body } = await postSessionless(
      route,
      withSessionlessMeta({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
      NEXT,
    );
    const result = body.result as Record<string, unknown> & { supportedVersions: string[]; _meta: Record<string, unknown> };
    expect(result.supportedVersions).toContain(NEXT);
    // cloister-55d31c: the session-based revision is NO LONGER advertised.
    // Asserted as absence rather than deleted, so the narrowing is a claim the
    // suite makes and not merely a line that stopped existing.
    expect(result.supportedVersions).not.toContain("2024-11-05");
    expect(result.supportedVersions).toEqual([NEXT]);
    expect(result.capabilities).toHaveProperty("tools");
    // Lease-gated, so no cache serves it across authorization contexts; the
    // gateway declares no freshness for it.
    expect(result.cacheScope).toBe("private");
    expect(result.ttlMs).toBe(0);
    // The server's name is the `_meta` key every sessionless result carries,
    // and the revision is the request's header: DiscoverResult names neither.
    expect(result._meta["io.modelcontextprotocol/serverInfo"]).toEqual({ name: "cloister", version: "0.1.0" });
    expect(result).not.toHaveProperty("serverInfo");
    expect(result).not.toHaveProperty("protocolVersion");
  });

  it("server/discover without MCP-Protocol-Version header returns -32601", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const res = await postMcp(route, { jsonrpc: "2.0", id: 2, method: "server/discover" });
    expect(res.error?.code).toBe(-32601);
  });

  it("initialize via sessionless header returns -32601 (SEP-2575 removed initialize)", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const { body } = await postSessionless(
      route,
      { jsonrpc: "2.0", id: 3, method: "initialize" },
      NEXT,
    );
    expect(body.error?.code).toBe(-32601);
  });

  it("subscriptions/listen is a method the gateway does not implement: it delivers no notification", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const { body } = await postSessionless(
      route,
      withSessionlessMeta({
        jsonrpc: "2.0", id: 4, method: "subscriptions/listen",
        params: { notifications: { toolsListChanged: true } },
      }),
      NEXT,
    );
    expect(body.result).toBeUndefined();
    expect(body.id).toBe(4);
    expect(body.error).toEqual({ code: -32601, message: "method not found: subscriptions/listen" });
  });

  it("subscriptions/listen without MCP-Protocol-Version header returns -32601", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const res = await postMcp(route, { jsonrpc: "2.0", id: 5, method: "subscriptions/listen" });
    expect(res.error?.code).toBe(-32601);
  });

  it("unsupported protocol version returns HTTP-400 UnsupportedProtocolVersionError", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const { res, body } = await postSessionless(
      route,
      { jsonrpc: "2.0", id: 6, method: "ping" },
      "1999-01-01", // not in supportedVersions
    );
    expect(res.status).toBe(400);
    // The code MCP 2026-07-28 fixes for it, not JSON-RPC's -32600, which says
    // the request is not one.
    expect(body.error?.code).toBe(-32022);
    expect(body.error?.message).toBe("UnsupportedProtocolVersionError");
    const data = body.error?.data as { supported: string[]; requested: string };
    expect(data.requested).toBe("1999-01-01");
    expect(data.supported).toContain(NEXT);
  });

  it("_meta protocolVersion mismatch returns HTTP-400", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const { res, body } = await postSessionless(
      route,
      withSessionlessMeta({ jsonrpc: "2.0", id: 7, method: "tools/list" }, "2024-11-05"),
      NEXT,
    );
    expect(res.status).toBe(400);
    // A header that disagrees with the body is MCP's HeaderMismatchError.
    expect(body.error?.code).toBe(-32020);
    expect(body.error?.message).toBe('HeaderMismatchError: MCP-Protocol-Version header "2026-07-28" disagrees with body "2024-11-05"');
    expect(body.id).toBe(7);
  });

  it("tools/list is shared across legacy and sessionless paths", async () => {
    const a = new FakeBackend("a_", [tool("a_one")]);
    const route = new McpEdgeRoute([a], GOLDEN_GATEWAY);

    const { body: sessionlessBody } = await postSessionless(
      route,
      withSessionlessMeta({ jsonrpc: "2.0", id: 8, method: "tools/list" }),
      NEXT,
    );
    const legacyBody = await postMcp(route, { jsonrpc: "2.0", id: 9, method: "tools/list" });

    const sessionlessNames = (sessionlessBody.result as { tools: McpTool[] }).tools.map(t => t.name);
    const legacyNames      = (legacyBody.result as { tools: McpTool[] }).tools.map(t => t.name);
    expect(sessionlessNames).toEqual(legacyNames);
    expect(sessionlessNames).toContain("a_one");
  });

  // ADR-0006, amended 2026-12-23: MCP's 2025-11-25 schema is not vendored, so
  // that revision is written the members the edge always wrote there.
  it("tools/list writes a tool's title and output schema on the sessionless revision, and on 2025-11-25 its name, description and input schema", async () => {
    const titled: McpTool = {
      name:         "a_titled",
      title:        "Titled",
      description:  "lists every member the gateway writes",
      inputSchema:  { type: "object", properties: { n: { type: "number" } } },
      outputSchema: { type: "array", items: { type: "number" } },
    };
    const bare: McpTool = { name: "a_bare", inputSchema: { type: "object" } };
    const route = new McpEdgeRoute([new FakeBackend("a_", [titled, bare])], GOLDEN_GATEWAY);

    const { body: sessionlessBody } = await postSessionless(
      route,
      withSessionlessMeta({ jsonrpc: "2.0", id: 8, method: "tools/list" }),
      NEXT,
    );
    const sessionless = sessionlessBody.result as { tools: unknown[] };
    expect(sessionless.tools).toStrictEqual([bare, titled]);
    expect(definitionProblems("ListToolsResult", sessionless, "result")).toEqual([]);

    const legacyBody = await postMcp(route, { jsonrpc: "2.0", id: 9, method: "tools/list" });
    expect((legacyBody.result as { tools: unknown[] }).tools).toStrictEqual([
      { name: "a_bare", description: "", inputSchema: bare.inputSchema },
      { name: "a_titled", description: titled.description, inputSchema: titled.inputSchema },
    ]);
  });

  it("supportedProtocolVersions in constructor overrides the runtime default", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY, ["custom-version-1", "custom-version-2"]);
    const { body } = await postSessionless(
      route,
      withSessionlessMeta({ jsonrpc: "2.0", id: 10, method: "server/discover" }, "custom-version-1"),
      "custom-version-1",
    );
    const result = body.result as { supportedVersions: string[] };
    expect(result.supportedVersions).toEqual(["custom-version-1", "custom-version-2"]);
  });
});

// ── Mcp-Method / Mcp-Name header agreement (SEP-2243 / cloister-da49a6) ────
//
// MCP 2026-07-28 requires these headers on Streamable HTTP POST so
// intermediaries can route without parsing bodies. Cloister's TRUST decisions
// derive from the signed body (`canonicalRequestBytes` covers method+url+ts+
// nonce+body — the headers are NOT signed), so the headers are ADVISORY here:
// if present they MUST agree with the body, and disagreement is rejected with
// HeaderMismatchError (-32020) BEFORE the lease gate does any work. A request
// routed as one method and scope-checked as another is the seam this closes.
describe("Mcp-Method / Mcp-Name header agreement", () => {
  function postWithHeaders(
    route: McpEdgeRoute,
    body: unknown,
    extra: Record<string, string>,
    env: Env = fakeEnv(),
  ): Promise<Response> {
    return route.handle(
      new Request("http://x/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...extra },
        body: JSON.stringify(body),
      }),
      env, createExecutionContext(),
    );
  }

  const rpc = (method: string, params?: unknown) =>
    ({ jsonrpc: "2.0", id: 1, method, ...(params !== undefined ? { params } : {}) });

  it("Mcp-Method disagreeing with the body is rejected -32020 (HTTP 400)", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const res = await postWithHeaders(route, rpc("tools/call", { name: "bead_list", arguments: {} }), {
      "Mcp-Method": "tools/list",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as JsonRpcResponse;
    expect(body.error?.code).toBe(-32020);
    expect(body.error?.message).toContain("HeaderMismatch");
  });

  it("Mcp-Name disagreeing with params.name on tools/call is rejected -32020", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const res = await postWithHeaders(route, rpc("tools/call", { name: "bead_list", arguments: {} }), {
      "Mcp-Method": "tools/call",
      "Mcp-Name":   "bead_close",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as JsonRpcResponse;
    expect(body.error?.code).toBe(-32020);
  });

  it("agreeing headers pass through to normal dispatch", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const res = await postWithHeaders(route, rpc("tools/list"), { "Mcp-Method": "tools/list" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonRpcResponse;
    expect(body.error).toBeUndefined();
  });

  it("absent headers are tolerated (body is the signed authority)", async () => {
    // The spec obliges CLIENTS to send them; cloister's trust layer does not
    // depend on them, so absence is not an error — enforcement of a client
    // obligation would only break legacy clients for zero trust benefit.
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const res = await postWithHeaders(route, rpc("tools/list"), {});
    expect(res.status).toBe(200);
  });

  it("mismatch is rejected BEFORE the lease gate runs", async () => {
    // Enforcing env (authority present), no lease headers at all: if the gate
    // ran first this would be ERR_UNAUTHENTICATED (-32001). Getting -32020
    // proves the header check precedes any gate work.
    const enforcing = { INTERLACE_ROOT_PUBKEY: PINNED_ROOT } as unknown as Env;
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const res = await postWithHeaders(route, rpc("tools/list"), { "Mcp-Method": "tools/call" }, enforcing);
    expect(res.status).toBe(400);
    const body = (await res.json()) as JsonRpcResponse;
    expect(body.error?.code).toBe(-32020);
  });
});


// ── server/discover gate posture (cloister-dabbe1) ─────────────────────────
//
// Posture: server/discover stays lease-gated — a DOCUMENTED deviation from
// the spec's pre-auth discovery intent (ADR-0016 private registry; threat
// model §9 anti-enumeration). What the posture requires: an unauthenticated
// discover must be denied with the SAME shape as any other unauthenticated
// call, so the method's existence and the server's capability inventory leak
// nothing. A discover needs a valid lease alone (interlace-spec 0.2.0-draft
// SCOPES.md §4.1), so any certificate the gate admits may call it: its
// `needs` vector holds that, through the edge (test/routes/lease-scope.test.ts).
describe("protocol version acceptance (cloister-c8e3bd)", () => {
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const call = (version: string) =>
    new McpEdgeRoute([], GOLDEN_GATEWAY).handle(
      new Request("http://x/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "MCP-Protocol-Version": version },
        body: JSON.stringify(withSessionlessMeta(rpc, version)),
      }),
      fakeEnv(), createExecutionContext(),
    );

  it("accepts the released 2026-07-28 revision", async () => {
    const res = await call("2026-07-28");
    expect(res.status).toBe(200);
  });

  it("REJECTS the retired 2026-XX-XX placeholder", async () => {
    // Was accepted while SEP-2575 was in flight, for peers that negotiated the
    // placeholder before the spec shipped. The revision has shipped, so the
    // placeholder names nothing — this asserts the inbound surface actually
    // narrowed, rather than the constant merely being deleted from a list.
    const res = await call("2026-XX-XX");
    expect(res.status).toBe(400);
    const body = (await res.json()) as JsonRpcResponse;
    expect(body.error?.message).toContain("UnsupportedProtocolVersion");
  });

  it("REJECTS the retired session-based 2024-11-05 revision", async () => {
    // The breaking half of no-legacy-posture (cloister-55d31c). SEP-2567 deleted
    // sessions, so this revision names a lifecycle the substrate no longer
    // implements. Recoverable per-deployment: `supportedVersions` from the
    // manifest overrides the default this now excludes.
    const res = await call("2024-11-05");
    expect(res.status).toBe(400);
    const body = (await res.json()) as JsonRpcResponse;
    expect(body.error?.message).toContain("UnsupportedProtocolVersion");
  });

  it("rejects an unknown version with UnsupportedProtocolVersionError", async () => {
    const res = await call("2031-01-01");
    expect(res.status).toBe(400);
    const body = (await res.json()) as JsonRpcResponse;
    expect(body.error?.code).toBe(-32022);
    expect(body.error?.message).toContain("UnsupportedProtocolVersion");
  });
});

describe("server/discover gate posture", () => {
  it("unauthenticated discover is denied with the same shape as any unauthenticated call", async () => {
    const enforcing = { INTERLACE_ROOT_PUBKEY: PINNED_ROOT } as unknown as Env;
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const call = (method: string) =>
      route.handle(
        new Request("http://x/mcp", {
          method: "POST",
          headers: {
            "Content-Type":         "application/json",
            // MUST be a supported version: with an unsupported one, BOTH
            // calls return UnsupportedProtocolVersionError before the gate
            // and the test compares two version rejections — vacuously
            // identical while proving nothing about the gate. (Caught live.)
            "MCP-Protocol-Version": "2026-07-28",
          },
          body: JSON.stringify(withSessionlessMeta({ jsonrpc: "2.0", id: 1, method })),
        }),
        enforcing, createExecutionContext(),
      );

    const discover = await call("server/discover");
    const list     = await call("tools/list");
    const dBody = (await discover.json()) as JsonRpcResponse;
    const lBody = (await list.json()) as JsonRpcResponse;

    // Same status, same error code, same message — no method-shaped oracle.
    expect(discover.status).toBe(list.status);
    expect(dBody.error?.code).toBe(lBody.error?.code);
    expect(dBody.error?.message).toBe(lBody.error?.message);
    // And the shape compared is the GATE's deny — here -32005: authority is
    // set with no CA bundle behind it, so per ADR-0053 the gate enforces and
    // fails closed at resolveCABundle. The load-bearing property is that the
    // code comes from the lease pipeline, not a version rejection (-32600) —
    // with an unsupported version this test compares two version errors and
    // proves nothing (caught live, twice: first -32600, then expecting the
    // wrong gate code).
    expect(dBody.error?.code).toBe(-32005);
  });
});


// ── 2026-07-28 result shape + removed methods (cloister-c8e3bd) ────────────
//
// Dual-stack rule: the released revision's obligations bind the SESSIONLESS
// surface. Legacy (2025-11-25) responses stay byte-shaped as before — that
// revision has no resultType, and its clients still legitimately send ping.
describe("2026-07-28 result shape and removed methods", () => {
  const route = () => new McpEdgeRoute([], GOLDEN_GATEWAY);
  const post = (body: Record<string, unknown>, sessionless: boolean) =>
    route().handle(
      new Request("http://x/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(sessionless ? { "MCP-Protocol-Version": "2026-07-28" } : {}),
        },
        body: JSON.stringify(sessionless ? withSessionlessMeta(body) : body),
      }),
      fakeEnv(), createExecutionContext(),
    );
  const rpc = (method: string) => ({ jsonrpc: "2.0", id: 1, method });

  it("sessionless results carry resultType complete + _meta serverInfo", async () => {
    const res = await post(rpc("tools/list"), true);
    const body = (await res.json()) as JsonRpcResponse;
    const result = body.result as Record<string, unknown>;
    expect(result.resultType).toBe("complete");
    const meta = result._meta as Record<string, unknown>;
    expect(meta?.["io.modelcontextprotocol/serverInfo"]).toEqual({ name: "cloister", version: "0.1.0" });
  });

  it("legacy results carry neither — that revision has no such fields", async () => {
    const res = await post(rpc("tools/list"), false);
    const body = (await res.json()) as JsonRpcResponse;
    const result = body.result as Record<string, unknown>;
    expect(result.resultType).toBeUndefined();
    expect(result._meta).toBeUndefined();
  });

  it("ping is -32601 on the sessionless surface (removed in 2026-07-28)", async () => {
    const res = await post(rpc("ping"), true);
    const body = (await res.json()) as JsonRpcResponse;
    expect(body.error?.code).toBe(-32601);
  });

  it("ping still works for legacy clients (dual-stack, 12-month window)", async () => {
    const res = await post(rpc("ping"), false);
    const body = (await res.json()) as JsonRpcResponse;
    expect(body.error).toBeUndefined();
  });

  it("error responses carry no resultType — it is a field of results only", async () => {
    const res = await post(rpc("nonexistent/method"), true);
    const body = (await res.json()) as JsonRpcResponse;
    expect(body.error).toBeDefined();
    expect(body).not.toHaveProperty("resultType");
    expect(body.error).not.toHaveProperty("resultType");
  });
});


// ── Every sessionless answer is MCP's (ADR-0015, amended 2026-12-23) ───────
//
// Each answer the edge writes on the 2026-07-28 revision is held to MCP's own
// definition of it, read from the vendored schema by the function the edge
// reads an upstream's answer with (`definitionProblems`): a result to its
// method's response and to the result definition that response allows, and
// an error to JSON-RPC's error response and to the definition MCP gives its
// code. Each writes no member its definition does not name, too: MCP's
// definitions leave members open, and `_meta` is where an implementation
// writes its own.
describe("every sessionless answer is MCP's", () => {
  const VERSION = "2026-07-28";
  type SchemaNode = {
    $ref?:       string;
    allOf?:      SchemaNode[];
    anyOf?:      SchemaNode[];
    properties?: Record<string, SchemaNode>;
  };
  const definitions = mcpSchema.$defs as unknown as Record<string, SchemaNode>;
  /** Each definition by the reference that names it. */
  const byRef = new Map(Object.keys(definitions).map((name) => [`#/$defs/${name}`, name]));
  const ref = (name: string): SchemaNode => ({ $ref: `#/$defs/${name}` });
  /** The node a node refers to, or the node itself. A reference to no definition names nothing. */
  const target = (node: SchemaNode): SchemaNode =>
    node.$ref === undefined ? node : definitions[byRef.get(node.$ref) ?? ""] ?? {};
  /** The members a node names: its properties, and those of each part of its allOf. */
  const named = (node: SchemaNode): string[] => {
    const at = target(node);
    return [...Object.keys(at.properties ?? {}), ...(at.allOf ?? []).flatMap(named)];
  };
  /** Each member of `value` that `node` does not name. */
  const unnamed = (value: unknown, node: SchemaNode): string[] =>
    Object.keys(value as object).filter((member) => !named(node).includes(member));
  /** The definitions a node allows: the one it refers to, or each its anyOf allows. */
  const allowed = (node: SchemaNode): string[] => {
    if (node.anyOf !== undefined) return node.anyOf.flatMap(allowed);
    const name = byRef.get(node.$ref ?? "");
    return name === undefined ? [] : [name];
  };

  /** A message on the sessionless revision; one with no id is a notification. */
  const message = (method: string, params: Record<string, unknown>, opts: { id?: number; version?: string } = {}) =>
    JSON.stringify({
      jsonrpc: "2.0",
      ...(opts.id === undefined ? {} : { id: opts.id }),
      method,
      params: { ...params, _meta: sessionlessMeta(opts.version ?? VERSION) },
    });
  const answer = async (body: string | Uint8Array, headers: Record<string, string> = {}) => {
    const res = await new McpEdgeRoute([new FakeBackend("a_", [tool("a_x")])], GOLDEN_GATEWAY).handle(
      new Request("http://x/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "MCP-Protocol-Version": VERSION, ...headers },
        body,
      }),
      fakeEnv(), createExecutionContext(),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it.each([
    ["server/discover", "DiscoverResultResponse", "DiscoverResult", {}],
    ["tools/list", "ListToolsResultResponse", "ListToolsResult", {}],
    ["tools/call", "CallToolResultResponse", "CallToolResult", { name: "a_x", arguments: {} }],
  ])("answers %s as MCP's %s, writing no member its definition does not name", async (method, response, result, params) => {
    const { status, body } = await answer(message(method, params, { id: 7 }));
    expect(status).toBe(200);
    expect(definitionProblems(response, body, "response")).toEqual([]);
    expect(unnamed(body, ref(response))).toEqual([]);
    // The result is a definition its response allows (a tool call's may be
    // one of two), with no member that definition does not name.
    expect(allowed(definitions[response]?.properties?.result ?? {})).toContain(result);
    expect(definitionProblems(result, body.result, "result")).toEqual([]);
    expect(unnamed(body.result, ref(result))).toEqual([]);
  });

  // An error is held to JSON-RPC's error response, whose `id` is a RequestId,
  // a string or an integer, or is left out: a request with no id the edge
  // can read is answered with none.
  it.each([
    ["a method the gateway does not implement", "MethodNotFoundError", message("subscriptions/listen", { notifications: { toolsListChanged: true } }, { id: 7 }), 200, 7],
    ["a tool no backend handles", "InvalidParamsError", message("tools/call", { name: "b_y", arguments: {} }, { id: 7 }), 200, 7],
    ["a body that is not JSON", "ParseError", "{", 400, undefined],
    ["a body over the bound", "Error", new Uint8Array(MAX_REQUEST_BODY_BYTES + 1).fill(0x20), 413, undefined],
    // A message that is no JSON-RPC request or notification, as MCP defines
    // them, is refused whole, and its id is not read (ADR-0015, amended
    // 2026-12-23).
    ["a message that is an array", "InvalidRequestError", "[]", 400, undefined],
    ["a message that is null", "InvalidRequestError", "null", 400, undefined],
    ["a message that is a number", "InvalidRequestError", "1", 400, undefined],
    ["a message whose jsonrpc is not 2.0", "InvalidRequestError", JSON.stringify({ jsonrpc: "1.0", id: 7, method: "tools/list", params: { _meta: sessionlessMeta() } }), 400, undefined],
    ["a request with no method", "InvalidRequestError", JSON.stringify({ jsonrpc: "2.0", id: 7, params: { _meta: sessionlessMeta() } }), 400, undefined],
    ["a request whose id is null", "InvalidRequestError", JSON.stringify({ jsonrpc: "2.0", id: null, method: "tools/list", params: { _meta: sessionlessMeta() } }), 400, undefined],
    ["a request whose id is a fraction", "InvalidRequestError", JSON.stringify({ jsonrpc: "2.0", id: 1.5, method: "tools/list", params: { _meta: sessionlessMeta() } }), 400, undefined],
    ["a request whose id is a boolean", "InvalidRequestError", JSON.stringify({ jsonrpc: "2.0", id: true, method: "tools/list", params: { _meta: sessionlessMeta() } }), 400, undefined],
    ["a request whose params are an array", "InvalidRequestError", JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: [] }), 400, undefined],
    ["a notification whose method is not text", "InvalidRequestError", JSON.stringify({ jsonrpc: "2.0", method: 5 }), 400, undefined],
    // A message MCP defines is read by its definition, whether the gateway
    // serves its method or not, and a request it refuses is answered with
    // its id; a notification has none.
    ["a request with no params", "InvalidParamsError", JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }), 200, 7],
    ["a request whose _meta declares no client capabilities", "InvalidParamsError", JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": VERSION } } }), 200, 7],
    ["a tools/call that names no tool", "InvalidParamsError", message("tools/call", { arguments: {} }, { id: 7 }), 200, 7],
    ["a tools/call whose arguments are not an object", "InvalidParamsError", message("tools/call", { name: "a_x", arguments: 5 }, { id: 7 }), 200, 7],
    ["a malformed request the gateway does not serve", "InvalidParamsError", message("prompts/list", { cursor: 5 }, { id: 7 }), 200, 7],
    ["a request the gateway does not serve", "MethodNotFoundError", message("prompts/list", {}, { id: 7 }), 200, 7],
    ["a malformed notification", "InvalidParamsError", JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: {} }), 400, undefined],
  ])("answers %s with MCP's %s", async (_what, definition, body, status, id) => {
    const res = await answer(body);
    expect(res.status).toBe(status);
    expect(definitionProblems("JSONRPCErrorResponse", res.body, "response")).toEqual([]);
    expect(unnamed(res.body, ref("JSONRPCErrorResponse"))).toEqual([]);
    expect(definitionProblems(definition, res.body.error, "error")).toEqual([]);
    expect(unnamed(res.body.error, ref(definition))).toEqual([]);
    expect(res.body.id).toBe(id);
    if (id === undefined) expect(res.body).not.toHaveProperty("id");
  });

  // MCP defines these two as whole responses, with HTTP 400.
  it.each([
    ["a version the gateway does not support", "UnsupportedProtocolVersionError", message("tools/list", {}, { id: 7, version: "2099-01-01" }), { "MCP-Protocol-Version": "2099-01-01" }, 7],
    ["a notification at a version the gateway does not support", "UnsupportedProtocolVersionError", message("notifications/initialized", {}, { version: "2099-01-01" }), { "MCP-Protocol-Version": "2099-01-01" }, undefined],
    ["a _meta version that disagrees with the header", "HeaderMismatchError", message("tools/list", {}, { id: 7, version: "2025-11-25" }), {}, 7],
    ["an Mcp-Method header that disagrees with the body", "HeaderMismatchError", message("tools/list", {}, { id: 7 }), { "Mcp-Method": "tools/call" }, 7],
    ["a version the gateway does not support, with an id that is no RequestId", "UnsupportedProtocolVersionError", JSON.stringify({ jsonrpc: "2.0", id: { a: 1 }, method: "tools/list", params: { _meta: sessionlessMeta("2099-01-01") } }), { "MCP-Protocol-Version": "2099-01-01" }, undefined],
  ])("answers %s with MCP's %s and HTTP 400", async (_what, definition, body, headers, id) => {
    const res = await answer(body, headers);
    expect(res.status).toBe(400);
    expect(definitionProblems(definition, res.body, "response")).toEqual([]);
    expect(unnamed(res.body, ref(definition))).toEqual([]);
    expect(unnamed(res.body.error, target(ref(definition)).properties?.error ?? {})).toEqual([]);
    expect(res.body.id).toBe(id);
    if (id === undefined) expect(res.body).not.toHaveProperty("id");
  });

  it("answers a body that is not JSON with JSON-RPC 2.0's null id on the legacy revision", async () => {
    const res = await new McpEdgeRoute([], GOLDEN_GATEWAY).handle(
      new Request("http://x/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" }),
      fakeEnv(), createExecutionContext(),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
  });

  // A refusal names a problem by its path in the message, which holds the
  // message's keys, so it names the first problem alone, bounded: a message
  // of many long keys, each under a member of a map MCP defines, has a
  // problem for each, and a refusal that named each would be longer than
  // the message.
  it("names the first problem of a message it refuses, bounded, and counts the rest", async () => {
    const keys = Array.from({ length: 200 }, (_, i) => `${"k".repeat(MAX_QUOTED_TEXT * 2)}${i}`);
    const experimental = Object.fromEntries(keys.map((key) => [key, 1]));
    const res = await answer(JSON.stringify({
      jsonrpc: "2.0", id: 7, method: "tools/list",
      params: { _meta: { ...sessionlessMeta(), "io.modelcontextprotocol/clientCapabilities": { experimental } } },
    }));
    expect(res.status).toBe(200);
    // The first problem's path is longer than the bound, which cuts it there.
    const path = `params._meta.io.modelcontextprotocol/clientCapabilities.experimental.${keys[0]}`;
    expect((res.body.error as { message?: unknown }).message)
      .toBe(`Invalid params: the message is not MCP's ListToolsRequest: ${boundedQuote(path)} (and 199 more)`);
    expect(JSON.stringify(res.body).length).toBeLessThan(MAX_QUOTED_TEXT + 200);
  });

  // What the edge answers before the gate is a function of the message and
  // MCP's schema alone, so a client the gate has not admitted learns nothing
  // of which methods the gateway serves: a message MCP defines is refused by
  // its definition whether the gateway serves its method or not, and one its
  // definition holds reaches the gate, as one MCP does not define does.
  it("answers a method it does not serve as one it serves, before the gate", async () => {
    const enforcing = { INTERLACE_ROOT_PUBKEY: PINNED_ROOT } as unknown as Env;
    const post = async (method: string, params: Record<string, unknown>) => {
      const res = await new McpEdgeRoute([new FakeBackend("a_", [tool("a_x")])], GOLDEN_GATEWAY).handle(
        new Request("http://x/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", "MCP-Protocol-Version": VERSION },
          body: message(method, params, { id: 7 }),
        }),
        enforcing, createExecutionContext(),
      );
      return { status: res.status, body: (await res.json()) as JsonRpcResponse };
    };

    const served   = await post("tools/list", { cursor: 5 });
    const unserved = await post("prompts/list", { cursor: 5 });
    for (const { status, body } of [served, unserved]) {
      expect(status).toBe(200);
      expect(body.error?.code).toBe(-32602);
    }
    expect(served.body.error?.message?.replace("ListToolsRequest", "the request"))
      .toBe(unserved.body.error?.message?.replace("ListPromptsRequest", "the request"));

    // The gate refuses each with -32005: authority is set with no CA bundle
    // behind it (ADR-0053).
    const admitted = await Promise.all([post("tools/list", {}), post("prompts/list", {}), post("x/unknown", {})]);
    for (const { status, body } of admitted) {
      expect(body.error?.code).toBe(-32005);
      expect(status).toBe(admitted[0]?.status);
      expect(body.error?.message).toBe(admitted[0]?.body.error?.message);
    }
  });

  // Each flag MCP's capabilities declare (`listChanged`, `subscribe`) promises
  // a notification a client listens for, and the gateway delivers none.
  it("raises no capability flag, since it implements no subscriptions/listen", async () => {
    const { body } = await answer(message("server/discover", {}, { id: 7 }));
    const capabilities = (body.result as { capabilities: Record<string, Record<string, unknown>> }).capabilities;
    const declared = target(ref("ServerCapabilities")).properties ?? {};
    expect(named(declared.tools ?? {})).toContain("listChanged");
    const raised = Object.entries(capabilities).flatMap(([kind, flags]) =>
      named(declared[kind] ?? {}).filter((flag) => flags[flag] === true).map((flag) => `${kind}.${flag}`));
    expect(raised).toEqual([]);
  });
});


// ── What the legacy revision reads a message by (ADR-0015, amended 2026-12-23)
//
// A message that names no revision is read as 2025-11-25's, whose schema the
// gateway does not vendor, so it is read by JSON-RPC 2.0 (§4): one that is no
// request is refused whole, with JSON-RPC's null id (§5), and a method reads
// the params it uses.
describe("the legacy revision reads a message by JSON-RPC 2.0", () => {
  const post = async (body: string) => {
    const res = await new McpEdgeRoute([new FakeBackend("a_", [tool("a_x")])], GOLDEN_GATEWAY).handle(
      new Request("http://x/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body }),
      fakeEnv(), createExecutionContext(),
    );
    return { status: res.status, body: (await res.json()) as unknown };
  };

  it.each([
    ["an array", "[]", "the message is not an object"],
    ["null", "null", "the message is not an object"],
    ["a number", "1", "the message is not an object"],
    ["one whose jsonrpc is not 2.0", JSON.stringify({ jsonrpc: "1.0", id: 7, method: "tools/list" }), 'its jsonrpc is not "2.0"'],
    ["one with no method", JSON.stringify({ jsonrpc: "2.0", id: 7 }), "its method is not text"],
    ["one whose params are text", JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: "x" }), "its params is neither an object nor an array"],
    ["one whose params are null", JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: null }), "its params is neither an object nor an array"],
    ["one whose id is a boolean", JSON.stringify({ jsonrpc: "2.0", id: true, method: "tools/list" }), "its id is not text, a number or null"],
  ])("refuses a message that is %s as an invalid request", async (_what, body, problem) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `Invalid Request: ${problem}` } });
  });

  it.each([
    ["has no params", undefined, "Invalid params: tools/call names no tool: its params.name is not text"],
    ["names no tool", { arguments: {} }, "Invalid params: tools/call names no tool: its params.name is not text"],
    ["names a tool by no text", { name: 5 }, "Invalid params: tools/call names no tool: its params.name is not text"],
    ["has params that are an array", [], "Invalid params: tools/call names no tool: its params.name is not text"],
    ["has arguments that are not an object", { name: "a_x", arguments: [] }, "Invalid params: tools/call's params.arguments is not an object"],
  ])("answers a tools/call that %s with invalid params", async (_what, params, problem) => {
    const res = await post(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", ...(params === undefined ? {} : { params }) }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32602, message: problem } });
  });
});


// ── A notification is accepted, never answered (ADR-0015, amended 2026-12-23)
//
// A message with no `id` member is a notification (JSON-RPC 2.0 §4.1), and no
// answer is written to one: Streamable HTTP has a server accept it with 202
// and no body. A message with an `id` member, `null` among them, is a request,
// answered as any request is.
describe("a notification is accepted with 202 and no body", () => {
  const SESSIONLESS = { "MCP-Protocol-Version": "2026-07-28" };
  const headersOf = (revision: string): Record<string, string> => (revision === "sessionless" ? SESSIONLESS : {});
  const post = (
    body: unknown,
    headers: Record<string, string>,
    route: McpEdgeRoute,
    env: Env = fakeEnv(),
    afterAnswer: AfterAnswer = createExecutionContext(),
  ) =>
    route.handle(
      new Request("http://x/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
      env,
      afterAnswer,
    );
  // The work the edge hands the request's context, to keep running after it answers.
  const recording = () => {
    const handed: Promise<unknown>[] = [];
    return { handed, afterAnswer: { waitUntil: (promise: Promise<unknown>) => { handed.push(promise); } } };
  };

  afterEach(() => resetRootsStateForTests());

  it.each([
    ["notifications/cancelled", "sessionless", { requestId: 3, reason: "the result is no longer needed" }],
    ["notifications/cancelled", "legacy", { requestId: 3 }],
    ["notifications/initialized", "legacy", undefined],
    // The revision has no handshake for it to end and defines no such
    // notification, so it is read as one MCP does not define.
    ["notifications/initialized", "sessionless", undefined],
    ["notifications/example", "sessionless", undefined],
    ["notifications/example", "legacy", undefined],
  ])("accepts %s on the %s revision, writing no answer", async (method, revision, params) => {
    const backend = new FakeBackend("a_", [tool("a_x")]);
    const res = await post(
      { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) },
      headersOf(revision),
      new McpEdgeRoute([backend], GOLDEN_GATEWAY),
    );
    expect(res.status).toBe(202);
    expect(res.headers.get("Content-Type")).toBeNull();
    expect(await res.text()).toBe("");
    expect(backend.invocations).toEqual([]);
  });

  // A request's method sent with no id calls nothing: no one would read the
  // answer.
  it.each(["sessionless", "legacy"])("calls no tool for a tools/call with no id on the %s revision", async (revision) => {
    const backend = new FakeBackend("a_", [tool("a_x")]);
    const params = { name: "a_x", arguments: {}, ...(revision === "sessionless" ? { _meta: sessionlessMeta() } : {}) };
    const res = await post({ jsonrpc: "2.0", method: "tools/call", params }, headersOf(revision), new McpEdgeRoute([backend], GOLDEN_GATEWAY));
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    expect(backend.invocations).toEqual([]);
  });

  // A notification's method sent with an id is a request, for a method the
  // gateway does not serve.
  it.each([
    ["notifications/initialized", 7, "legacy", undefined],
    ["notifications/roots/list_changed", 7, "legacy", undefined],
    ["notifications/initialized", null, "legacy", undefined],
    ["notifications/cancelled", 7, "sessionless", { requestId: 3 }],
  ])("answers %s sent with id %s on the %s revision as a method it does not serve", async (method, id, revision, params) => {
    setRoots(ANONYMOUS_PEER, [{ uri: "file:///work" }]);
    const res = await post(
      { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) },
      headersOf(revision),
      new McpEdgeRoute([], GOLDEN_GATEWAY),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
    // A request does what a notification of its method would not.
    expect(getRoots(ANONYMOUS_PEER)?.roots).toEqual([{ uri: "file:///work" }]);
  });

  // On the legacy revision a client says its roots changed (MCP's Roots): the
  // gateway forgets the roots it holds for the peer and tells each upstream it
  // proxies, so the next roots/list re-reads them. An upstream is told once
  // its `release` is called.
  class Told extends McpProxyToolBackend {
    told = 0;
    release = (): void => {};
    override notifyRootsChanged(): Promise<void> {
      return new Promise<void>((resolve) => { this.release = resolve; }).then(() => { this.told += 1; });
    }
  }
  const proxied = (prefix: string) => new Told(
    { protocolMode: "current", urlBinding: "UPSTREAM", tools: [], dynamicTools: true, stripPrefix: prefix, requiresSession: true },
    prefix,
    () => { throw new Error("the upstream is asked nothing"); },
  );

  it("forgets the peer's roots when a legacy client says they changed, and tells each proxied upstream after it answers", async () => {
    setRoots(ANONYMOUS_PEER, [{ uri: "file:///work" }]);
    const upstreams = [proxied("p_"), proxied("q_")];
    const { handed, afterAnswer } = recording();
    const res = await post({ jsonrpc: "2.0", method: "notifications/roots/list_changed" }, {}, new McpEdgeRoute(upstreams, GOLDEN_GATEWAY), fakeEnv(), afterAnswer);
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    expect(getRoots(ANONYMOUS_PEER)).toBeUndefined();
    // The 202 does not wait for the upstreams: each is told under the
    // request's waitUntil, which keeps it running after the answer.
    expect(handed).toHaveLength(2);
    expect(upstreams.map((u) => u.told)).toEqual([0, 0]);
    for (const u of upstreams) u.release();
    await Promise.all(handed);
    expect(upstreams.map((u) => u.told)).toEqual([1, 1]);
  });

  // 2026-07-28 defines no such notification: a client there gives its roots
  // in answer to a request for them, so the gateway keeps what it holds.
  it("keeps the peer's roots when a sessionless client sends notifications/roots/list_changed, which its revision does not define", async () => {
    setRoots(ANONYMOUS_PEER, [{ uri: "file:///work" }]);
    const { handed, afterAnswer } = recording();
    const res = await post({ jsonrpc: "2.0", method: "notifications/roots/list_changed" }, SESSIONLESS, new McpEdgeRoute([proxied("p_")], GOLDEN_GATEWAY), fakeEnv(), afterAnswer);
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    expect(getRoots(ANONYMOUS_PEER)?.roots).toEqual([{ uri: "file:///work" }]);
    expect(handed).toEqual([]);
  });

  // A notification is gated as a request is, so one the gate refuses is
  // refused as a request is: an HTTP error whose JSON-RPC error names no id
  // on the sessionless revision, and JSON-RPC 2.0's null id on the legacy one.
  it.each([
    ["sessionless", undefined],
    ["legacy", null],
  ])("refuses a notification the gate refuses as it refuses a request, on the %s revision", async (revision, id) => {
    const enforcing = { INTERLACE_ROOT_PUBKEY: PINNED_ROOT } as unknown as Env;
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const list = { jsonrpc: "2.0", id: 9, method: "tools/list" };
    const note = await post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } }, headersOf(revision), route, enforcing);
    const request = await post(revision === "sessionless" ? withSessionlessMeta(list) : list, headersOf(revision), route, enforcing);
    const noteBody = (await note.json()) as JsonRpcResponse;
    const requestBody = (await request.json()) as JsonRpcResponse;
    expect(note.status).toBe(request.status);
    expect(noteBody.error).toEqual(requestBody.error);
    // The gate's refusal: authority set with no CA bundle behind it fails
    // closed (ADR-0053).
    expect(noteBody.error?.code).toBe(-32005);
    expect(noteBody.id).toBe(id);
    if (id === undefined) expect(noteBody).not.toHaveProperty("id");
  });
});


// ── A tool's result, written whole (MCP CallToolResult) ────────────────────
//
// The edge writes a backend's result as it is: every content block, the
// structured result and the tool's own failure, which MCP has the model read.
// It adds only what describes cloister's own response on the sessionless
// revision, and refuses a result MCP does not define rather than write one.
describe("a tool's result is written whole", () => {
  const WHOLE: CallToolResult = {
    content: [
      { type: "text", text: "prose, not JSON" },
      { type: "image", data: "AQID", mimeType: "image/png" },
      { type: "resource", resource: { uri: "file:///notes/a.md", text: "# a" } },
    ],
    structuredContent: { n: 1 },
    isError: true,
    _meta: { "com.example/trace": "t1" },
  };
  const CALL = { jsonrpc: "2.0", method: "tools/call", params: { name: "a_x", arguments: {} }, id: 1 };
  const backend = (result: CallToolResult) =>
    new FakeBackend("a_", [tool("a_x")], async () => new ToolResult(structuredClone(result)));

  it("writes the backend's result as it is on the legacy revision", async () => {
    const res = await postMcp(new McpEdgeRoute([backend(WHOLE)], GOLDEN_GATEWAY), CALL);
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual(WHOLE);
  });

  it("adds only resultType and cloister's serverInfo on the sessionless revision", async () => {
    const { body } = await postSessionless(new McpEdgeRoute([backend(WHOLE)], GOLDEN_GATEWAY), withSessionlessMeta(CALL), "2026-07-28");
    expect(body.result).toEqual({
      ...WHOLE,
      resultType: "complete",
      _meta: { ...WHOLE._meta, "io.modelcontextprotocol/serverInfo": { name: "cloister", version: "0.1.0" } },
    });
  });

  it("refuses a result MCP does not define as an internal error, writing none of it", async () => {
    const res = await postMcp(new McpEdgeRoute([backend({ content: [{ type: "text" }] })], GOLDEN_GATEWAY), CALL);
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe(-32603);
    expect(res.error?.message).toContain("the tool's result is not one MCP defines: content.0");
  });
});

// ── CacheableResult on tools/list (SEP-2549 / cloister-db6ac8) ─────────────
//
// ttlMs + cacheScope are REQUIRED on list results in 2026-07-28. Rules here:
// cacheScope is "private" unconditionally — the response was authorized by a
// specific cert (ADR-0016 private registry), and an upstream's "public" must
// never widen that. ttlMs merges as the MINIMUM across backends that report
// one (serving a backend's entries past their declared freshness is a
// correctness bug, not a tuning choice); no reports ⇒ 0 (always revalidate).
describe("CacheableResult on tools/list", () => {
  const post = (backends: ToolBackend[]) =>
    new McpEdgeRoute(backends, GOLDEN_GATEWAY).handle(
      new Request("http://x/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "MCP-Protocol-Version": "2026-07-28" },
        body: JSON.stringify(withSessionlessMeta({ jsonrpc: "2.0", id: 1, method: "tools/list" })),
      }),
      fakeEnv(), createExecutionContext(),
    );

  function stubBackend(name: string, meta?: { ttlMs?: number; cacheScope?: "public" | "private" }): ToolBackend {
    return {
      handles: (t: string) => t === name,
      tools:   () => [{ name, description: name, inputSchemaJson: '{"type":"object"}' }],
      invoke:  async () => ({ content: [] }),
      ...(meta ? { cacheMeta: () => meta } : {}),
    } as unknown as ToolBackend;
  }

  it("sessionless tools/list carries ttlMs + cacheScope private", async () => {
    const res = await post([stubBackend("a_tool")]);
    const body = (await res.json()) as JsonRpcResponse;
    const result = body.result as Record<string, unknown>;
    expect(result.cacheScope).toBe("private");
    expect(typeof result.ttlMs).toBe("number");
  });

  it("ttlMs merges as the MINIMUM across reporting backends", async () => {
    const res = await post([
      stubBackend("a_tool", { ttlMs: 60000, cacheScope: "private" }),
      stubBackend("b_tool", { ttlMs: 5000,  cacheScope: "private" }),
      stubBackend("c_tool"), // silent backend must not veto the merge
    ]);
    const result = ((await res.json()) as JsonRpcResponse).result as Record<string, unknown>;
    expect(result.ttlMs).toBe(5000);
  });

  it("an upstream declaring public cannot widen the merged scope", async () => {
    const res = await post([stubBackend("a_tool", { ttlMs: 60000, cacheScope: "public" })]);
    const result = ((await res.json()) as JsonRpcResponse).result as Record<string, unknown>;
    expect(result.cacheScope).toBe("private");
  });

  it("no backend reporting ⇒ ttlMs 0 (always revalidate)", async () => {
    const res = await post([stubBackend("a_tool")]);
    const result = ((await res.json()) as JsonRpcResponse).result as Record<string, unknown>;
    expect(result.ttlMs).toBe(0);
  });

  it("tools/list ordering is deterministic — sorted by name (SEP minor-3)", async () => {
    const res = await post([stubBackend("zeta_tool"), stubBackend("alpha_tool")]);
    const result = ((await res.json()) as JsonRpcResponse).result as { tools: Array<{ name: string }> };
    expect(result.tools.map(t => t.name)).toEqual(["alpha_tool", "zeta_tool"]);
  });

  it("legacy tools/list stays byte-shaped — no cache fields", async () => {
    const res = await new McpEdgeRoute([stubBackend("a_tool")], GOLDEN_GATEWAY).handle(
      new Request("http://x/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      fakeEnv(), createExecutionContext(),
    );
    const result = ((await res.json()) as JsonRpcResponse).result as Record<string, unknown>;
    expect(result.ttlMs).toBeUndefined();
    expect(result.cacheScope).toBeUndefined();
  });
});
