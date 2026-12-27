/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, it, expect } from "vitest";
import { LeylineNetToolBackend } from "../../src/manifest/backends/leyline-net.ts";
import type { Env } from "../../src/types.ts";
import { encodeToolResult } from "../../src/wire/tool-result.ts";
import { decodeToolCall } from "../../src/wire/tool-call.ts";

// workerd-types' Response/BodyInit doesn't include Uint8Array directly;
// at runtime it's accepted (we get a valid binary body). Cast at the
// boundary so the test signal isn't drowned in spurious BodyInit errors.
const bin = (b: Uint8Array): BodyInit => b as unknown as BodyInit;

// ── Helpers ────────────────────────────────────────────────────────────────

function envWith(url: string): Env {
  return { COMPANION_URL: url } as unknown as Env;
}

const BASE_SPEC = {
  companionBinding:    "COMPANION",
  companionUrlBinding: "COMPANION_URL",
  upstreamId:          "rosary",
  tools: [
    { name: "rsry_status",  description: "rosary status",  inputSchemaJson: '{"type":"object"}' },
    { name: "rsry_search",  description: "search beads",   inputSchemaJson: '{"type":"object"}' },
  ],
} as const;

interface Captured {
  url: string;
  init: RequestInit | undefined;
  body: Uint8Array | null;
}

function captureFetch(
  respond: (req: Captured) => Response | Promise<Response>,
): { fetcher: typeof fetch; calls: Captured[] } {
  const calls: Captured[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let body: Uint8Array | null = null;
    if (init?.body instanceof Uint8Array) body = init.body;
    else if (init?.body instanceof ArrayBuffer) body = new Uint8Array(init.body);
    const c: Captured = { url, init, body };
    calls.push(c);
    return await respond(c);
  };
  return { fetcher, calls };
}

// ── Configuration / wiring ────────────────────────────────────────────────

describe("LeylineNetToolBackend — configuration", () => {
  it("throws -32603 naming both ways to reach the companion when neither is configured", async () => {
    const b = new LeylineNetToolBackend(BASE_SPEC, "rsry_");
    await expect(b.invoke("rsry_status", {}, {} as Env)).rejects.toMatchObject({
      name: "JsonRpcInvocationError",
      code: -32603,
      message: 'manifest: neither service binding "COMPANION" nor URL var "COMPANION_URL" configured — cannot route rsry_* calls',
    });
  });

  it("asks the companion its declaration names, whatever else the gateway binds (ADR-0005, amended 2026-12-27)", async () => {
    const okResult = encodeToolResult({ content: [{ kind: "text", text: "{}" }], isError: false });
    const { fetcher, calls } = captureFetch(() => new Response(bin(okResult), { status: 200 }));
    const unused = { fetch: async () => { throw new Error("asked the COMPANION binding, which the declaration does not name"); } };
    const env = { COMPANION: unused, COMPANION_URL: "http://companion/mcp", EDGE_COMPANION_URL: "http://edge/mcp" } as unknown as Env;
    const names = { companionBinding: "EDGE_COMPANION", companionUrlBinding: "EDGE_COMPANION_URL" };
    await new LeylineNetToolBackend({ ...BASE_SPEC, ...names }, "rsry_", fetcher).invoke("rsry_status", {}, env);
    expect(calls.map(({ url }) => url)).toEqual(["http://edge/mcp"]);
  });

  // Under workerd the gateway's Worker reaches the companion through a
  // service binding: a fetch() of the URL from inside the Worker goes out
  // through its `internet` service, which refuses loopback (ADR-0075 §13).
  // The binding wins even when the URL is also set.
  it("POSTs through the service binding its declaration names when the Worker has one, not the URL", async () => {
    const okResult = encodeToolResult({ content: [{ kind: "text", text: '{"phase":"ready"}' }], isError: false });
    const seen: Request[] = [];
    const env = {
      COMPANION: { fetch: async (req: Request) => { seen.push(req); return new Response(bin(okResult), { status: 200 }); } },
      COMPANION_URL: "http://127.0.0.1:8385/mcp",
    } as unknown as Env;
    const unused: typeof fetch = async () => { throw new Error("fetched COMPANION_URL although the COMPANION binding is set"); };
    const b = new LeylineNetToolBackend(BASE_SPEC, "rsry_", unused);
    expect(await b.invoke("rsry_status", {}, env)).toEqual({ content: [{ type: "text", text: '{"phase":"ready"}' }] });

    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe("POST");
    expect(seen[0].headers.get("Content-Type")).toMatch(/application\/x-capnp/);
    const tc = decodeToolCall(new Uint8Array(await seen[0].arrayBuffer()));
    expect(tc.upstreamId).toBe("rosary");
    expect(tc.toolName).toBe("rsry_status");
  });

  it("POSTs a capnp ToolCall to the configured companion URL", async () => {
    const okResult = encodeToolResult({
      content: [{ kind: "text", text: '{"phase":"ready"}' }],
      isError: false,
    });
    const { fetcher, calls } = captureFetch(() => new Response(bin(okResult), {
      status: 200, headers: { "Content-Type": "application/x-capnp; type=ToolResult" },
    }));
    const b = new LeylineNetToolBackend(BASE_SPEC, "rsry_", fetcher);
    await b.invoke("rsry_status", {}, envWith("http://companion/mcp"));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://companion/mcp");
    expect(calls[0].init?.method).toBe("POST");
    expect(new Headers(calls[0].init?.headers).get("Content-Type"))
      .toMatch(/application\/x-capnp/);
    // Body is a capnp ToolCall — decode it to verify wire fidelity.
    expect(calls[0].body).not.toBeNull();
    const tc = decodeToolCall(calls[0].body!);
    expect(tc.upstreamId).toBe("rosary");
    expect(tc.toolName).toBe("rsry_status");
  });

  it("encodes args as canonical JSON in argumentsJson", async () => {
    const okResult = encodeToolResult({ content: [{ kind: "text", text: "{}" }], isError: false });
    const { fetcher, calls } = captureFetch(() => new Response(bin(okResult), { status: 200 }));
    const b = new LeylineNetToolBackend(BASE_SPEC, "rsry_", fetcher);
    // Args in unsorted order; canonical() must sort keys.
    await b.invoke("rsry_search", { query: "foo", repo: "bar" }, envWith("http://x/"));
    const tc = decodeToolCall(calls[0].body!);
    // Canonical JSON sorts keys: query before repo (q < r).
    expect(new TextDecoder().decode(tc.argumentsJson)).toBe('{"query":"foo","repo":"bar"}');
  });
});

// ── Success paths ─────────────────────────────────────────────────────────

describe("LeylineNetToolBackend — success paths", () => {
  // The result is the tool's, as MCP writes it: a text is passed on as the
  // tool wrote it, JSON or prose, and nothing is parsed or re-serialized.
  it("single-text result: returns the text as the tool wrote it", async () => {
    for (const text of ['{"ok":true,"count":3}', "free-form prose"]) {
      const upstream = encodeToolResult({ content: [{ kind: "text", text }], isError: false });
      const { fetcher } = captureFetch(() => new Response(bin(upstream), { status: 200 }));
      const b = new LeylineNetToolBackend(BASE_SPEC, "rsry_", fetcher);
      expect(await b.invoke("rsry_status", {}, envWith("http://x/"))).toEqual({ content: [{ type: "text", text }] });
    }
  });

  it("multi-content result: returns every item, binary as an image in base64", async () => {
    const upstream = encodeToolResult({
      content: [
        { kind: "text", text: "first" },
        { kind: "binary", binary: { data: new Uint8Array([1, 2, 3]), mimeType: "application/octet-stream" } },
        { kind: "text", text: "third" },
      ],
      isError: false,
    });
    const { fetcher } = captureFetch(() => new Response(bin(upstream), { status: 200 }));
    const b = new LeylineNetToolBackend(BASE_SPEC, "rsry_", fetcher);
    expect(await b.invoke("rsry_status", {}, envWith("http://x/"))).toEqual({
      content: [
        { type: "text", text: "first" },
        { type: "image", data: "AQID", mimeType: "application/octet-stream" },
        { type: "text", text: "third" },
      ],
    });
  });

  // MCP has the model read a tool's own failure, so it is the tool's result,
  // with `isError` set, not a protocol error.
  it("isError=true: returns the failure as the tool's result", async () => {
    for (const content of [[{ kind: "text" as const, text: '{"error":"bead not found: foo"}' }], [{ kind: "text" as const, text: "tool died" }], []]) {
      const upstream = encodeToolResult({ content, isError: true });
      const { fetcher } = captureFetch(() => new Response(bin(upstream), { status: 200 }));
      const b = new LeylineNetToolBackend(BASE_SPEC, "rsry_", fetcher);
      expect(await b.invoke("rsry_status", {}, envWith("http://x/"))).toEqual({
        content: content.map((c) => ({ type: "text", text: c.text })),
        isError: true,
      });
    }
  });
});

// ── Error paths ───────────────────────────────────────────────────────────

describe("LeylineNetToolBackend — error paths", () => {
  it("companion HTTP non-2xx: throws -32603 with status + body snippet", async () => {
    const { fetcher } = captureFetch(() => new Response("companion is down", { status: 502 }));
    const b = new LeylineNetToolBackend(BASE_SPEC, "rsry_", fetcher);
    await expect(b.invoke("rsry_status", {}, envWith("http://x/"))).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining("HTTP 502"),
    });
  });

  it("companion unreachable: throws -32603 'unreachable'", async () => {
    const fetcher: typeof fetch = async () => { throw new Error("ECONNREFUSED"); };
    const b = new LeylineNetToolBackend(BASE_SPEC, "rsry_", fetcher);
    await expect(b.invoke("rsry_status", {}, envWith("http://x/"))).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining("unreachable"),
    });
  });

  it("companion returns malformed capnp: throws -32603 'not valid capnp ToolResult'", async () => {
    const garbage = new Uint8Array([0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
    const { fetcher } = captureFetch(() => new Response(bin(garbage), { status: 200 }));
    const b = new LeylineNetToolBackend(BASE_SPEC, "rsry_", fetcher);
    await expect(b.invoke("rsry_status", {}, envWith("http://x/"))).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining("not valid capnp"),
    });
  });
});
