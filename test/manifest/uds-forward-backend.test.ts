/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, it, expect } from "vitest";
import { UdsForwardToolBackend } from "../../src/manifest/backends/uds-forward.ts";
import type { Env } from "../../src/types.ts";
import { encodeToolResult } from "../../src/wire/tool-result.ts";
import { decodeToolCall } from "../../src/wire/tool-call.ts";

/**
 * UDS-forward backend wire-up (cloister-46fc1a).
 *
 * Workerd has no `connect("AF_UNIX")`; cloister-companion (Rust) is the
 * IPC seam. The backend POSTs a capnp ToolCall to the companion's HTTP
 * face, tagging the request with `X-Cloister-Transport: uds` +
 * `X-Cloister-Socket-Path: …` so companion routes to a UDS dial instead
 * of its default leyline-net path.
 *
 * These tests inject a fake fetcher and assert:
 *   - the request goes to the companion the declaration names: through its
 *     service binding when the Worker has one (ADR-0075 §13), and to the URL
 *     its variable holds otherwise,
 *   - the headers signal `uds` transport + the socket path verbatim,
 *   - the body is a parseable capnp ToolCall,
 *   - successful capnp ToolResult round-trips back to the caller,
 *   - error paths propagate cleanly (no companion config, HTTP non-2xx,
 *     companion unreachable, malformed capnp).
 *
 * End-to-end against a real UDS responder is covered separately by
 * `dev/smoke-leyline-stub.mjs` (which spawns stub-companion + a UDS
 * responder out of process) — that lives in the smoke target rather than
 * vitest because workerd doesn't expose `node:net`.
 */

const bin = (b: Uint8Array): BodyInit => b as unknown as BodyInit;

function envWith(url: string): Env {
  return { COMPANION_URL: url } as unknown as Env;
}

const BASE_SPEC = {
  companionBinding:    "COMPANION",
  companionUrlBinding: "COMPANION_URL",
  socketPath: "/run/cloister-uds/mache.sock",
  tools: [
    { name: "mache_overview", description: "code overview", inputSchemaJson: '{"type":"object"}' },
    { name: "mache_search",   description: "code search",   inputSchemaJson: '{"type":"object"}' },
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

describe("UdsForwardToolBackend — configuration", () => {
  it("throws -32603 naming both ways to reach the companion when neither is configured", async () => {
    const b = new UdsForwardToolBackend(BASE_SPEC, "mache_");
    await expect(b.invoke("mache_overview", {}, {} as Env)).rejects.toMatchObject({
      name: "JsonRpcInvocationError",
      code: -32603,
      message: 'manifest: neither service binding "COMPANION" nor URL var "COMPANION_URL" configured — cannot route mache_* calls to UDS socket "/run/cloister-uds/mache.sock"',
    });
  });

  // Under workerd the gateway's Worker reaches the companion through a
  // service binding: a fetch() of the URL from inside the Worker goes out
  // through its `internet` service, which refuses loopback (ADR-0075 §13).
  // The binding wins even when the URL is also set, and the request names the
  // authority its host dials the binding at (§18).
  it("POSTs through the service binding its declaration names when the Worker has one, not the URL", async () => {
    const okResult = encodeToolResult({ content: [{ kind: "text", text: "{}" }], isError: false });
    const seen: Request[] = [];
    const env = {
      COMPANION: { fetch: async (req: Request) => { seen.push(req); return new Response(bin(okResult), { status: 200 }); } },
      COMPANION_URL: "http://127.0.0.1:8385/mcp",
      CLOISTER_AUTHORITIES: JSON.stringify({ COMPANION: "companion:9091" }),
    } as unknown as Env;
    const unused: typeof fetch = async () => { throw new Error("fetched COMPANION_URL although the COMPANION binding is set"); };
    const b = new UdsForwardToolBackend(BASE_SPEC, "mache_", unused);
    await b.invoke("mache_search", { query: "foo" }, env);

    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("http://companion:9091/mcp");
    expect(seen[0].method).toBe("POST");
    expect(seen[0].headers.get("X-Cloister-Transport")).toBe("uds");
    expect(seen[0].headers.get("X-Cloister-Socket-Path")).toBe("/run/cloister-uds/mache.sock");
    const tc = decodeToolCall(new Uint8Array(await seen[0].arrayBuffer()));
    expect(tc.upstreamId).toBe("mache");
    expect(tc.toolName).toBe("mache_search");
    expect(new TextDecoder().decode(tc.argumentsJson)).toBe('{"query":"foo"}');
  });

  it("asks the companion its declaration names, whatever else the gateway binds (ADR-0005, amended 2026-12-27)", async () => {
    const asked: string[] = [];
    const answering = (who: string) => ({
      fetch: async () => {
        asked.push(who);
        return new Response(bin(encodeToolResult({ content: [{ kind: "text", text: "{}" }], isError: false })), { status: 200 });
      },
    });
    const env = { COMPANION: answering("COMPANION"), SOCKETS: answering("SOCKETS"), COMPANION_URL: "http://companion/mcp" } as unknown as Env;
    const unused: typeof fetch = async (input) => { throw new Error(`fetched ${String(input)}, which the declaration does not name`); };
    const names = { companionBinding: "SOCKETS", companionUrlBinding: "SOCKETS_URL" };
    const b = new UdsForwardToolBackend({ ...BASE_SPEC, ...names }, "mache_", unused);
    await b.invoke("mache_overview", {}, env);
    expect(asked).toEqual(["SOCKETS"]);

    // The one it names being unbound, no other is asked in its place.
    const { SOCKETS: _unbound, ...others } = env as unknown as Record<string, unknown>;
    await expect(b.invoke("mache_overview", {}, others as unknown as Env)).rejects.toMatchObject({
      message: expect.stringContaining('neither service binding "SOCKETS" nor URL var "SOCKETS_URL" configured'),
    });
    expect(asked).toEqual(["SOCKETS"]);
  });

  it("advertises tools and matches handlesPrefix", () => {
    const b = new UdsForwardToolBackend(BASE_SPEC, "mache_");
    expect(b.tools().map(t => t.name)).toEqual(["mache_overview", "mache_search"]);
    expect(b.handles("mache_overview")).toBe(true);
    expect(b.handles("mache_search")).toBe(true);
    expect(b.handles("bead_create")).toBe(false);
  });

  it("POSTs a capnp ToolCall to the configured companion URL with uds transport headers", async () => {
    const okResult = encodeToolResult({
      content: [{ kind: "text", text: '{"head_sha":"abc"}' }],
      isError: false,
    });
    const { fetcher, calls } = captureFetch(() => new Response(bin(okResult), {
      status: 200,
      headers: { "Content-Type": "application/x-capnp; type=ToolResult" },
    }));
    const b = new UdsForwardToolBackend(BASE_SPEC, "mache_", fetcher);
    await b.invoke("mache_overview", {}, envWith("http://companion/mcp"));

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://companion/mcp");
    expect(calls[0].init?.method).toBe("POST");
    const headers = new Headers(calls[0].init?.headers);
    expect(headers.get("Content-Type")).toMatch(/application\/x-capnp/);
    expect(headers.get("X-Cloister-Transport")).toBe("uds");
    expect(headers.get("X-Cloister-Socket-Path")).toBe("/run/cloister-uds/mache.sock");

    // Body is a capnp ToolCall — decode it to verify wire fidelity.
    expect(calls[0].body).not.toBeNull();
    const tc = decodeToolCall(calls[0].body!);
    // upstreamId is the handlesPrefix with trailing underscore stripped.
    expect(tc.upstreamId).toBe("mache");
    expect(tc.toolName).toBe("mache_overview");
  });

  it("encodes args as canonical JSON in argumentsJson", async () => {
    const okResult = encodeToolResult({ content: [{ kind: "text", text: "{}" }], isError: false });
    const { fetcher, calls } = captureFetch(() => new Response(bin(okResult), { status: 200 }));
    const b = new UdsForwardToolBackend(BASE_SPEC, "mache_", fetcher);
    // Args in unsorted order; canonical() must sort keys.
    await b.invoke("mache_search", { query: "foo", repo: "bar" }, envWith("http://x/"));
    const tc = decodeToolCall(calls[0].body!);
    expect(new TextDecoder().decode(tc.argumentsJson)).toBe('{"query":"foo","repo":"bar"}');
  });

  it("empty handlesPrefix: uses toolName as upstreamId tag", async () => {
    const exactSpec = {
      ...BASE_SPEC,
      socketPath: "/run/cloister-uds/rosary.sock",
      tools: [{ name: "status", description: "", inputSchemaJson: '{"type":"object"}' }],
    } as const;
    const okResult = encodeToolResult({ content: [{ kind: "text", text: "{}" }], isError: false });
    const { fetcher, calls } = captureFetch(() => new Response(bin(okResult), { status: 200 }));
    const b = new UdsForwardToolBackend(exactSpec, "", fetcher);
    await b.invoke("status", {}, envWith("http://x/"));
    const tc = decodeToolCall(calls[0].body!);
    expect(tc.upstreamId).toBe("status");
    expect(tc.toolName).toBe("status");
  });
});

// ── Success paths ─────────────────────────────────────────────────────────

describe("UdsForwardToolBackend — success paths", () => {
  // The result is the tool's, as MCP writes it: a text is passed on as the
  // tool wrote it, JSON or prose, and nothing is parsed or re-serialized.
  it("single-text result: returns the text as the tool wrote it", async () => {
    for (const text of ['{"ok":true,"count":3}', "free-form prose"]) {
      const upstream = encodeToolResult({ content: [{ kind: "text", text }], isError: false });
      const { fetcher } = captureFetch(() => new Response(bin(upstream), { status: 200 }));
      const b = new UdsForwardToolBackend(BASE_SPEC, "mache_", fetcher);
      expect(await b.invoke("mache_overview", {}, envWith("http://x/"))).toEqual({ content: [{ type: "text", text }] });
    }
  });

  it("multi-content result: returns every item, binary as an image in base64", async () => {
    const upstream = encodeToolResult({
      content: [
        { kind: "text", text: "first" },
        { kind: "binary", binary: { data: new Uint8Array([1, 2, 3]), mimeType: "application/octet-stream" } },
      ],
      isError: false,
    });
    const { fetcher } = captureFetch(() => new Response(bin(upstream), { status: 200 }));
    const b = new UdsForwardToolBackend(BASE_SPEC, "mache_", fetcher);
    expect(await b.invoke("mache_overview", {}, envWith("http://x/"))).toEqual({
      content: [
        { type: "text", text: "first" },
        { type: "image", data: "AQID", mimeType: "application/octet-stream" },
      ],
    });
  });

  // MCP has the model read a tool's own failure, so it is the tool's result,
  // with `isError` set, not a protocol error.
  it("isError=true: returns the failure as the tool's result", async () => {
    const upstream = encodeToolResult({
      content: [{ kind: "text", text: '{"error":"socket connect refused"}' }],
      isError: true,
    });
    const { fetcher } = captureFetch(() => new Response(bin(upstream), { status: 200 }));
    const b = new UdsForwardToolBackend(BASE_SPEC, "mache_", fetcher);
    expect(await b.invoke("mache_overview", {}, envWith("http://x/"))).toEqual({
      content: [{ type: "text", text: '{"error":"socket connect refused"}' }],
      isError: true,
    });
  });
});

// ── Error paths ───────────────────────────────────────────────────────────

describe("UdsForwardToolBackend — error paths", () => {
  it("companion HTTP non-2xx (e.g. UDS dial failed in companion): -32603 with status", async () => {
    const { fetcher } = captureFetch(() =>
      new Response("uds proxy to /run/cloister-uds/mache.sock failed: ENOENT", { status: 502 }),
    );
    const b = new UdsForwardToolBackend(BASE_SPEC, "mache_", fetcher);
    await expect(b.invoke("mache_overview", {}, envWith("http://x/"))).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining("HTTP 502"),
    });
  });

  it("companion unreachable: throws -32603 'unreachable'", async () => {
    const fetcher: typeof fetch = async () => { throw new Error("ECONNREFUSED"); };
    const b = new UdsForwardToolBackend(BASE_SPEC, "mache_", fetcher);
    await expect(b.invoke("mache_overview", {}, envWith("http://x/"))).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining("unreachable"),
    });
  });

  it("companion returns malformed capnp: throws -32603", async () => {
    const garbage = new Uint8Array([0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
    const { fetcher } = captureFetch(() => new Response(bin(garbage), { status: 200 }));
    const b = new UdsForwardToolBackend(BASE_SPEC, "mache_", fetcher);
    await expect(b.invoke("mache_overview", {}, envWith("http://x/"))).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining("not valid capnp"),
    });
  });
});
