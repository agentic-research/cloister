/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, SELF } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { bindingNamed } from "../src/core-env.ts";
import { clusterGateways } from "./helpers/shipped-gateway.ts";

// ── Helpers ────────────────────────────────────────────────────────────────

function post(method: string, params?: unknown): Promise<Response> {
  return SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
  });
}

async function mcp<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T> {
  const res = await post(method, params);
  return res.json<T>();
}

async function tool(name: string, args: Record<string, unknown>) {
  return mcp<{
    result?: { content: Array<{ type: string; text: string }>; isError?: boolean };
    error?: { code: number; message: string };
  }>("tools/call", { name, arguments: args });
}

// Each test suite uses a unique repo path to isolate DO state
function repo(label: string): string {
  return `/test/cloister/${label}-${Math.random().toString(36).slice(2, 8)}`;
}

// ── HTTP routing ───────────────────────────────────────────────────────────

describe("routing", () => {
  it("GET /health returns ok", async () => {
    const res = await SELF.fetch("http://localhost/health");
    expect(res.status).toBe(200);
    const body = await res.json<{ status: string; service: string }>();
    expect(body.status).toBe("ok");
    expect(body.service).toBe("cloister");
  });

  it("GET /health includes backend config", async () => {
    const body = await (await SELF.fetch("http://localhost/health")).json<Record<string, unknown>>();
    expect(body).toHaveProperty("backends");
  });

  it("unknown path returns 404", async () => {
    const res = await SELF.fetch("http://localhost/unknown");
    expect(res.status).toBe(404);
  });

  it("DELETE /mcp returns 405", async () => {
    const res = await SELF.fetch("http://localhost/mcp", { method: "DELETE" });
    expect(res.status).toBe(405);
  });

  it("GET /mcp returns SSE stream", async () => {
    const res = await SELF.fetch("http://localhost/mcp");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    // Read the first event — should be the MCP init notification
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    expect(text).toContain("data:");
    expect(text).toContain("protocolVersion");
    reader.cancel();
  });

  it("POST /mcp with bad JSON returns parse error", async () => {
    const res = await SELF.fetch("http://localhost/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    const body = await res.json<{ error: { code: number } }>();
    expect(body.error.code).toBe(-32700);
  });
});

// ── MCP lifecycle ──────────────────────────────────────────────────────────

describe("MCP lifecycle", () => {
  it("initialize returns server info", async () => {
    const res = await mcp<{ result: { serverInfo: { name: string }; protocolVersion: string } }>(
      "initialize",
    );
    expect(res.result.serverInfo.name).toBe("cloister");
    // cloister-55d31c: `initialize` still answers — SEP-2567 removed the
    // requirement, not the tolerance — but it reports the revision cloister
    // actually speaks rather than the retired session-based one.
    expect(res.result.protocolVersion).toBe("2026-07-28");
  });

  it("ping returns empty result", async () => {
    const res = await mcp<{ result: Record<string, never> }>("ping");
    expect(res.result).toEqual({});
  });

  it("tools/list aggregates bead_* tools (lsp_* now derived from LLO upstream)", async () => {
    const res = await mcp<{ result: { tools: Array<{ name: string }> } }>("tools/list");
    const names = res.result.tools.map(t => t.name);
    // The bead_* set lives in cloister (DurableObject backend); the
    // assertion checks the in-process MCP surface advertises every
    // bead tool. The `lsp_*` set was removed from cloister's asserted
    // catalog by cloister-d9347e (P5 of the LLO arc); cloister now
    // derives the catalog at request time from LLO's `tools/list`. In
    // the workerd test pool LLO_MCP_URL points at an unreachable port,
    // so the derived cache stays empty and `lsp_*` does not surface
    // here — this is correct behavior, not a regression. See
    // test/manifest/mcp-proxy-dynamic.test.ts for the LSP-shape
    // dynamic-derivation tests (stubbed fetch, asserts no
    // double-prefix, etc.).
    for (const expected of [
      "bead_create", "bead_update", "bead_search",
      "bead_list", "bead_close", "bead_comment",
    ]) {
      expect(names).toContain(expected);
    }
    // No `lsp_*` should surface — the upstream is unreachable in tests.
    expect(names.some(n => n.startsWith("lsp_"))).toBe(false);
    // Sanity: no duplicates across backends.
    expect(new Set(names).size).toBe(names.length);
  });

  it("tools/list tools have required inputSchema fields", async () => {
    const res = await mcp<{ result: { tools: Array<{ name: string; inputSchema: { required: string[] } }> } }>("tools/list");
    const create = res.result.tools.find(t => t.name === "bead_create")!;
    expect(create.inputSchema.required).toContain("repo");
    expect(create.inputSchema.required).toContain("title");
  });

  it("unknown method returns -32601", async () => {
    const res = await mcp<{ error: { code: number } }>("no/such/method");
    expect(res.error.code).toBe(-32601);
  });
});

// ── bead_create ────────────────────────────────────────────────────────────

describe("bead_create", () => {
  it("creates a bead and returns id + state", async () => {
    const r = repo("create");
    const res = await tool("bead_create", { repo: r, title: "my bead" });
    const data = JSON.parse(res.result!.content[0].text);
    expect(data.id).toBeTruthy();
    expect(data.title).toBe("my bead");
    expect(data.state).toBe("open");
  });

  it("missing repo returns -32602 error", async () => {
    const res = await tool("bead_create", { title: "no repo" });
    expect(res.error!.code).toBe(-32602);
  });

  it("unknown tool returns -32602, as MCP's InvalidParamsError", async () => {
    const res = await tool("bead_nonexistent", { repo: repo("x") });
    expect(res.error!.code).toBe(-32602);
  });

  it("every tool a Durable Object backend declares is one its store serves", async () => {
    // A backend's declared tools are the ones tools/list offers, and a call of
    // one is MCP's tools/call of it, sent to the store. A store refuses a tool
    // it does not serve as unknown, which would reach the client for a tool it
    // was offered, so each declared tool must be one the store reads a call
    // of: called with no arguments, it refuses them by the tool's schema. Every
    // cluster directory's declaration is read, this repository's and each
    // recipe's, since `cloister init` copies a recipe as it is.
    const directories = [...clusterGateways.keys()];
    expect(directories).toContain("../../gateway/gateway.json");
    expect(directories.filter((path) => path.startsWith("../../recipes/")).length).toBeGreaterThan(0);
    const declared: { directory: string; binding: string; tool: string }[] = [];
    for (const [directory, gateway] of clusterGateways) {
      for (const route of gateway.routes) {
        if (!("mcp" in route.kind) || !route.kind.mcp) continue;
        for (const backend of route.kind.mcp.backends) {
          if (!("durableObject" in backend.kind)) continue;
          const { binding, tools } = backend.kind.durableObject;
          for (const t of tools) declared.push({ directory, binding, tool: t.name });
        }
      }
    }
    expect(declared.length).toBeGreaterThan(0);
    for (const { directory, binding, tool } of declared) {
      const namespace = bindingNamed(env, binding) as DurableObjectNamespace;
      const store = namespace.get(namespace.idFromName(repo("served")));
      const res = await store.fetch(new Request("https://durable-object.invalid/", {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: tool, arguments: {} }, id: 1 }),
      }));
      const body = await res.json<{ error?: { code: number; message: string } }>();
      expect(body.error?.code, `${directory}: ${tool}`).toBe(-32602);
      expect(body.error?.message.startsWith(`${tool}: invalid arguments: `), `${directory}: ${body.error?.message}`).toBe(true);
    }
  });

  it("refuses a call whose key argument names no Durable Object, by the argument's name", async () => {
    for (const args of [{}, { repo: "" }, { repo: 5 }, { repo: ["/test/cloister/x"] }]) {
      const res = await tool("bead_list", args);
      expect(res.error, JSON.stringify(args)).toEqual({
        code:    -32602,
        message: "bead_list: invalid arguments: repo: a non-empty string is required, which names the Durable Object the call goes to",
      });
    }
  });

  it("passes on the store's refusal of a tool's arguments with MCP's code, after who refused them", async () => {
    const res = await tool("bead_update", { repo: repo("refused"), id: 7 });
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe(-32602);
    expect(res.error?.message.startsWith("BEAD_STORE refused the call: bead_update: invalid arguments: id: ")).toBe(true);
  });

  it("answers a call of a bead the store does not hold with the tool's failure, in its result", async () => {
    const r = repo("absent");
    const res = await tool("bead_close", { repo: r, id: "absent" });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({ content: [{ type: "text", text: `bead_close: ${r} holds no bead absent` }], isError: true });
  });
});

// ── bead CRUD round-trip ───────────────────────────────────────────────────

describe("bead round-trip", () => {
  let r: string;
  let beadId: string;

  beforeEach(async () => {
    r = repo("roundtrip");
    const res = await tool("bead_create", { repo: r, title: "rt bead", priority: 2 });
    beadId = JSON.parse(res.result!.content[0].text).id as string;
  });

  it("bead_list returns created bead", async () => {
    const res = await tool("bead_list", { repo: r });
    const { beads } = JSON.parse(res.result!.content[0].text) as { beads: Array<{ id: string }> };
    expect(beads.some(b => b.id === beadId)).toBe(true);
  });

  it("bead_list filters by state", async () => {
    const openRes  = await tool("bead_list", { repo: r, state: "open" });
    const doneRes  = await tool("bead_list", { repo: r, state: "done" });
    const openList = JSON.parse(openRes.result!.content[0].text).beads as Array<{ id: string }>;
    const doneList = JSON.parse(doneRes.result!.content[0].text).beads as Array<{ id: string }>;
    expect(openList.some(b => b.id === beadId)).toBe(true);
    expect(doneList.some(b => b.id === beadId)).toBe(false);
  });

  it("bead_search finds by title keyword", async () => {
    const res = await tool("bead_search", { repo: r, query: "rt bead" });
    const { beads } = JSON.parse(res.result!.content[0].text) as { beads: Array<{ id: string }> };
    expect(beads.some(b => b.id === beadId)).toBe(true);
  });

  it("bead_search returns empty for no match", async () => {
    const res = await tool("bead_search", { repo: r, query: "zzz_no_match_zzz" });
    const { beads } = JSON.parse(res.result!.content[0].text) as { beads: unknown[] };
    expect(beads).toHaveLength(0);
  });

  it("bead_update changes title and state", async () => {
    await tool("bead_update", { repo: r, id: beadId, title: "updated", state: "in_progress" });
    const listRes = await tool("bead_list", { repo: r, state: "in_progress" });
    const { beads } = JSON.parse(listRes.result!.content[0].text) as { beads: Array<{ id: string; title: string }> };
    const updated = beads.find(b => b.id === beadId);
    expect(updated?.title).toBe("updated");
  });

  it("bead_close sets state to done", async () => {
    await tool("bead_close", { repo: r, id: beadId });
    const res  = await tool("bead_list", { repo: r, state: "done" });
    const { beads } = JSON.parse(res.result!.content[0].text) as { beads: Array<{ id: string }> };
    expect(beads.some(b => b.id === beadId)).toBe(true);
  });

  it("bead_comment adds a comment", async () => {
    const res = await tool("bead_comment", { repo: r, id: beadId, body: "looks good", author: "ci" });
    const data = JSON.parse(res.result!.content[0].text);
    expect(data.commented).toBe(true);
  });

  it("different repos have isolated bead stores", async () => {
    const r2    = repo("isolated");
    const res2  = await tool("bead_list", { repo: r2 });
    const beads = JSON.parse(res2.result!.content[0].text).beads as Array<{ id: string }>;
    expect(beads.some(b => b.id === beadId)).toBe(false);
  });
});
