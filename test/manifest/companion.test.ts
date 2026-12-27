/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The one call the two companion backends make (`callThroughCompanion`,
// src/manifest/backends/companion.ts): what neither backend's own suite holds,
// and that both kinds read every answer of the companion's the same.

import { describe, it, expect } from "vitest";
import { MAX_QUOTED_TEXT } from "../../src/backends.ts";
import { callThroughCompanion, type CompanionCall } from "../../src/manifest/backends/companion.ts";
import type { Send } from "../../src/manifest/backends/upstream.ts";
import { LeylineNetToolBackend } from "../../src/manifest/backends/leyline-net.ts";
import { UdsForwardToolBackend } from "../../src/manifest/backends/uds-forward.ts";
import type { Env } from "../../src/types.ts";
import { encodeToolResult, type ToolResult } from "../../src/wire/tool-result.ts";

// workerd's Response accepts a Uint8Array body; its types do not say so.
const bin = (b: Uint8Array): BodyInit => b as unknown as BodyInit;

const answer = (r: ToolResult): Response => new Response(bin(encodeToolResult(r)), { status: 200 });

/** A companion that answers every request with `respond()`, and the requests it was sent. */
function companion(respond: () => Response | Promise<Response>): { send: Send; sent: RequestInit[] } {
  const sent: RequestInit[] = [];
  return { send: async (init) => { sent.push(init); return await respond(); }, sent };
}

const CALL: CompanionCall = { upstreamId: "upstream", toolName: "tool_one", args: {} };

/** The bytes of a resource item: the UTF-8 JSON of a resource's contents (wire/cloister.capnp). */
const resourceBytes = (contents: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(contents));

describe("callThroughCompanion", () => {
  it("returns each item as the MCP content block it stands for", async () => {
    const { send } = companion(() => answer({
      content: [
        { kind: "text", text: '{"head":"abc"}' },
        { kind: "binary", binary: { data: new Uint8Array([1, 2, 3]), mimeType: "image/png" } },
        { kind: "resource", resource: resourceBytes({ uri: "file:///notes/a.md", mimeType: "text/markdown", text: "héllo" }) },
        { kind: "resource", resource: resourceBytes({ uri: "file:///b.bin", blob: "AQID" }) },
      ],
      isError: false,
    }));
    await expect(callThroughCompanion(send, CALL)).resolves.toEqual({
      content: [
        { type: "text", text: '{"head":"abc"}' },
        { type: "image", data: "AQID", mimeType: "image/png" },
        { type: "resource", resource: { uri: "file:///notes/a.md", mimeType: "text/markdown", text: "héllo" } },
        { type: "resource", resource: { uri: "file:///b.bin", blob: "AQID" } },
      ],
    });
  });

  it("keeps a text as the tool wrote it, JSON or prose", async () => {
    for (const text of ["", "no JSON here", '{"n": 12345678901234567890}', "null"]) {
      const { send } = companion(() => answer({ content: [{ kind: "text", text }], isError: false }));
      await expect(callThroughCompanion(send, CALL)).resolves.toEqual({ content: [{ type: "text", text }] });
    }
  });

  it("passes the tool's own failure on as its result, every item kept", async () => {
    const { send } = companion(() => answer({
      content: [
        { kind: "binary", binary: { data: new Uint8Array([0]), mimeType: "image/png" } },
        { kind: "text", text: "start the daemon first" },
      ],
      isError: true,
    }));
    await expect(callThroughCompanion(send, CALL)).resolves.toEqual({
      content: [
        { type: "image", data: "AA==", mimeType: "image/png" },
        { type: "text", text: "start the daemon first" },
      ],
      isError: true,
    });
  });

  it("refuses a resource item that is not the UTF-8 JSON of a resource's contents", async () => {
    for (const bytes of [new Uint8Array([0xff, 0xfe]), new TextEncoder().encode("hi")]) {
      const { send } = companion(() => answer({ content: [{ kind: "resource", resource: bytes }], isError: false }));
      await expect(callThroughCompanion(send, CALL)).rejects.toMatchObject({
        name: "JsonRpcInvocationError",
        code: -32603,
        message: expect.stringContaining("companion's resource item is not the UTF-8 JSON of a resource's contents"),
      });
    }
  });

  it("passes on a refusing companion's body, bounded", async () => {
    const { send } = companion(() => new Response("x".repeat(MAX_QUOTED_TEXT + 1), { status: 502 }));
    await expect(callThroughCompanion(send, CALL)).rejects.toMatchObject({
      code: -32603,
      message: `companion returned HTTP 502: ${"x".repeat(MAX_QUOTED_TEXT)}… (truncated)`,
    });
  });

  it("sends a ToolCall's content type whatever the call's headers say", async () => {
    const { send, sent } = companion(() => answer({ content: [{ kind: "text", text: "{}" }], isError: false }));
    await callThroughCompanion(send, { ...CALL, headers: { "content-type": "text/plain", "X-Cloister-Transport": "uds" } });
    const headers = new Headers(sent[0]!.headers);
    expect(headers.get("Content-Type")).toBe("application/x-capnp; type=ToolCall");
    expect(headers.get("X-Cloister-Transport")).toBe("uds");
  });
});

// Each answer the companion can give, from a result to a request it never
// answers. The two backend kinds make one call, so each reads every one the
// same: the same value, or the same refusal.
const ANSWERS: { name: string; respond: () => Response | Promise<Response> }[] = [
  { name: "one text of JSON", respond: () => answer({ content: [{ kind: "text", text: '{"head":"abc"}' }], isError: false }) },
  { name: "one text of prose", respond: () => answer({ content: [{ kind: "text", text: "no JSON here" }], isError: false }) },
  { name: "one empty text", respond: () => answer({ content: [{ kind: "text", text: "" }], isError: false }) },
  { name: "no content", respond: () => answer({ content: [], isError: false }) },
  {
    name: "several items",
    respond: () => answer({
      content: [
        { kind: "text", text: "first" },
        { kind: "binary", binary: { data: new Uint8Array([9, 8]), mimeType: "image/png" } },
        { kind: "resource", resource: resourceBytes({ uri: "file:///a", text: "hi" }) },
      ],
      isError: false,
    }),
  },
  { name: "a resource item that is not JSON", respond: () => answer({ content: [{ kind: "resource", resource: new Uint8Array([104, 105]) }], isError: false }) },
  { name: "an error with a JSON error", respond: () => answer({ content: [{ kind: "text", text: '{"error":"nope"}' }], isError: true }) },
  { name: "an error in prose", respond: () => answer({ content: [{ kind: "text", text: "nope" }], isError: true }) },
  { name: "an error with no text", respond: () => answer({ content: [], isError: true }) },
  { name: "a refusal with a body", respond: () => new Response("dial failed", { status: 502 }) },
  { name: "a refusal with no body", respond: () => new Response(null, { status: 503 }) },
  { name: "bytes that are no ToolResult", respond: () => new Response(bin(new Uint8Array([1, 2, 3])), { status: 200 }) },
  { name: "no answer", respond: () => Promise.reject(new TypeError("connection refused")) },
];

/** What a backend's call came to: the value it returned, or the refusal it threw. */
async function outcome(call: () => Promise<unknown>): Promise<unknown> {
  try {
    return { value: await call() };
  } catch (e) {
    return e instanceof Error ? { refused: { name: e.name, code: (e as { code?: unknown }).code, message: e.message } } : { thrown: e };
  }
}

describe("the two companion backends read every answer the same", () => {
  const TOOLS = [{ name: "tool_one", description: "", inputSchemaJson: '{"type":"object"}' }];
  const env = { COMPANION_URL: "http://companion/mcp" } as unknown as Env;
  const NAMES = { companionBinding: "COMPANION", companionUrlBinding: "COMPANION_URL" };

  // A declaration gives one name or both; what is missing is said in the
  // names it gave.
  it.each([
    [NAMES, 'neither service binding "COMPANION" nor URL var "COMPANION_URL" configured'],
    [{ ...NAMES, companionUrlBinding: "" }, 'no service binding "COMPANION" configured'],
    [{ ...NAMES, companionBinding: "" }, 'no URL var "COMPANION_URL" configured'],
  ])("a call by %o, where neither path binds what it names, is refused in those names", async (names, missing) => {
    const asked: typeof fetch = async () => { throw new Error("asked a companion no binding names"); };
    const refused = { name: "JsonRpcInvocationError", code: -32603 };
    await expect(new LeylineNetToolBackend({ ...names, upstreamId: "tool", tools: TOOLS }, "tool_", asked).invoke("tool_one", {}, {} as Env))
      .rejects.toMatchObject({ ...refused, message: `manifest: ${missing} — cannot route tool_* calls` });
    await expect(new UdsForwardToolBackend({ ...names, socketPath: "/run/tool.sock", tools: TOOLS }, "tool_", asked).invoke("tool_one", {}, {} as Env))
      .rejects.toMatchObject({ ...refused, message: `manifest: ${missing} — cannot route tool_* calls to UDS socket "/run/tool.sock"` });
  });

  for (const { name, respond } of ANSWERS) {
    it(name, async () => {
      const through = (kind: "leylineNet" | "udsForward"): Promise<unknown> => {
        const fetcher: typeof fetch = async () => await respond();
        const backend = kind === "leylineNet"
          ? new LeylineNetToolBackend({ ...NAMES, upstreamId: "tool", tools: TOOLS }, "tool_", fetcher)
          : new UdsForwardToolBackend({ ...NAMES, socketPath: "/run/cloister-uds/tool.sock", tools: TOOLS }, "tool_", fetcher);
        return outcome(() => backend.invoke("tool_one", { a: 1 }, env));
      };
      const viaLeylineNet = await through("leylineNet");
      expect(await through("udsForward")).toEqual(viaLeylineNet);
      expect(viaLeylineNet).toEqual(await outcome(() => callThroughCompanion(async () => await respond(), CALL)));
    });
  }
});
