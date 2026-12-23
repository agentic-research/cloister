/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// A tool's result as the edge writes it (src/backends.ts): an upstream's,
// forwarded whole once MCP's schema holds it (`upstreamToolResult`), a value
// cloister composes (`valueResult`), and the check every result passes before
// the edge writes it (`writtenToolResult`). And an upstream's refusal of a
// call, as the edge passes it on: its body, read to a bound
// (`upstreamBodyText`), and its JSON-RPC error (`upstreamRpcRefusal`). And the
// call every backend that speaks MCP's tools/call makes (`upstreamToolCall`).

import { describe, it, expect } from "vitest";
import {
  boundedQuote,
  clientMessageDefinition,
  definitionRefusal,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  isReservedMetaKey,
  JsonRpcInvocationError,
  MAX_UPSTREAM_BYTES,
  MAX_QUOTED_TEXT,
  textOf,
  upstreamBodyText,
  upstreamHttpRefusal,
  upstreamRpcRefusal,
  upstreamToolCall,
  upstreamToolResult,
  valueResult,
  writtenToolResult,
  type RequestTarget,
} from "../src/backends.ts";
import mcpSchema from "../src/generated/mcp/protocol.2026-07-28.json";

/** One of each content block MCP 2026-07-28 defines. */
const EVERY_BLOCK = [
  { type: "text", text: "plain prose, not JSON" },
  { type: "text", text: '{"n": 12345678901234567890}' },
  { type: "image", data: "AQID", mimeType: "image/png" },
  { type: "audio", data: "AQID", mimeType: "audio/wav" },
  { type: "resource_link", uri: "file:///repo/a.go", name: "a.go" },
  { type: "resource", resource: { uri: "mache://node/1", mimeType: "text/plain", text: "func A() {}" } },
  { type: "resource", resource: { uri: "urn:x:blob", blob: "AQID" } },
];

describe("upstreamToolResult", () => {
  it("forwards every content block, the structured result and the failure as the upstream wrote them", () => {
    const sent = {
      content: EVERY_BLOCK,
      structuredContent: { head: "abc", n: [1, 2] },
      isError: true,
      resultType: "complete",
    };
    const { resultType: _, ...forwarded } = sent;
    expect(upstreamToolResult("upstream", structuredClone(sent))).toEqual(forwarded);
  });

  it("forwards a field MCP's schema leaves open, as a later revision may add one", () => {
    const sent = { content: [{ type: "text", text: "x", annotations: { audience: ["user"] }, later: 1 }], later: { a: 1 } };
    expect(upstreamToolResult("upstream", structuredClone(sent))).toEqual(sent);
  });

  it("reads a result with no resultType as complete, as MCP has a client read one from an earlier revision", () => {
    expect(upstreamToolResult("upstream", { content: [] })).toEqual({ content: [] });
  });

  it("refuses an interim result, which cloister cannot carry as final", () => {
    for (const resultType of ["input_required", "incomplete", ""]) {
      expect(() => upstreamToolResult("upstream", { content: [], resultType })).toThrowError(
        expect.objectContaining({ code: -32603, message: expect.stringContaining(`resultType ${JSON.stringify(resultType)}`) }),
      );
    }
  });

  it("refuses an answer that is no result object", () => {
    for (const result of [undefined, null, "text", 42, [], [{ type: "text", text: "x" }]]) {
      expect(() => upstreamToolResult("upstream", result)).toThrowError(
        expect.objectContaining({ code: -32603, message: "upstream answered tools/call with no result object" }),
      );
    }
  });

  it("refuses a result MCP does not define, naming where", () => {
    const cases: [unknown, string][] = [
      [{}, "content"],
      [{ content: "text" }, "content"],
      [{ content: [{ type: "video", data: "x" }] }, "content.0"],
      [{ content: [{ type: "text" }] }, "content.0"],
      [{ content: [{ type: "image", data: "AQID" }] }, "content.0"],
      [{ content: [{ type: "resource_link", uri: "file:///a" }] }, "content.0"],
      [{ content: [{ type: "resource", resource: { uri: "a b", text: "x" } }] }, "content.0"],
      [{ content: [], isError: "yes" }, "isError"],
      [{ content: [], _meta: "x" }, "_meta"],
    ];
    for (const [result, where] of cases) {
      expect(() => upstreamToolResult("upstream", result), JSON.stringify(result)).toThrowError(
        expect.objectContaining({
          code: -32603,
          message: expect.stringMatching(new RegExp(`^upstream's tools/call result is not one MCP defines: .*${where.replace(".", "\\.")}`)),
        }),
      );
    }
  });

  it("drops the _meta keys MCP reserves, which describe the upstream's response, and keeps the upstream's own", () => {
    const result = upstreamToolResult("upstream", {
      content: [],
      _meta: {
        "io.modelcontextprotocol/serverInfo": { name: "upstream", version: "1" },
        "dev.mcp/trace": "x",
        "com.example.mcp/trace": "kept",
        "progressToken": "kept",
      },
    });
    expect(result).toEqual({ content: [], _meta: { "com.example.mcp/trace": "kept", "progressToken": "kept" } });
  });

  it("writes no _meta when the upstream wrote only reserved keys", () => {
    expect(upstreamToolResult("upstream", { content: [], _meta: { "io.modelcontextprotocol/serverInfo": { name: "u", version: "1" } } }))
      .toEqual({ content: [] });
  });
});

describe("isReservedMetaKey", () => {
  // MCP 2026-07-28, MetaObject: a prefix whose second label is
  // `modelcontextprotocol` or `mcp` is reserved.
  it("reserves a prefix whose second label is modelcontextprotocol or mcp", () => {
    for (const key of ["io.modelcontextprotocol/serverInfo", "dev.mcp/x", "org.modelcontextprotocol.api/x", "com.mcp.tools/x"]) {
      expect(isReservedMetaKey(key), key).toBe(true);
    }
  });

  it("leaves every other key to the server that writes it", () => {
    for (const key of ["com.example.mcp/x", "mcp/x", "modelcontextprotocol.io/x", "progressToken", "a.b/mcp"]) {
      expect(isReservedMetaKey(key), key).toBe(false);
    }
  });
});

describe("valueResult", () => {
  it("writes a value cloister composes as one JSON text", () => {
    expect(valueResult({ count: 42 })).toEqual({ content: [{ type: "text", text: '{\n  "count": 42\n}' }] });
  });

  it("writes no value as null", () => {
    expect(valueResult(undefined)).toEqual({ content: [{ type: "text", text: "null" }] });
  });
});

describe("writtenToolResult", () => {
  it("passes a result MCP defines on as it is", () => {
    const result = { content: EVERY_BLOCK, structuredContent: [1, "two"], isError: false };
    expect(writtenToolResult(result)).toBe(result);
  });

  it("refuses a result MCP does not define, as cloister's own fault", () => {
    expect(() => writtenToolResult({ content: [{ type: "text", text: 1 }] })).toThrowError(
      expect.objectContaining({ code: -32603, message: expect.stringContaining("the tool's result is not one MCP defines: content.0") }),
    );
  });
});

describe("textOf", () => {
  it("joins a result's text blocks, one per line, and skips every other block", () => {
    expect(textOf({ content: [{ type: "text", text: "a" }, { type: "image", data: "AA==", mimeType: "image/png" }, { type: "text", text: "b" }] }))
      .toBe("a\nb");
  });
});

describe("definitionRefusal", () => {
  it("says nothing of a value MCP's definition holds", () => {
    expect(definitionRefusal("RequestId", 7, "id")).toBeUndefined();
  });

  it("names the first problem and counts the rest", () => {
    // Each content block that is none MCP defines is a problem, and so is
    // the result type a result written with none leaves out.
    const refusal = definitionRefusal("CallToolResult", { content: [5, 6, 7] }, "result") ?? "";
    expect(refusal.startsWith("content.0: ")).toBe(true);
    expect(refusal.endsWith(" (and 3 more)")).toBe(true);
    expect(refusal).not.toContain("content.1");
  });

  it("names the whole value when the problem is the value itself", () => {
    expect(definitionRefusal("RequestId", null, "id")?.startsWith("id: ")).toBe(true);
  });

  // A problem's line names its path, which holds the value's keys: a key of
  // any length, under one member, is one problem whose line is longer still.
  it("quotes the problem it names no longer than the bound", () => {
    const key = "k".repeat(MAX_QUOTED_TEXT * 2);
    const path = `experimental.${key}`;
    expect(definitionRefusal("ClientCapabilities", { experimental: { [key]: 1 } }, "capabilities")).toBe(boundedQuote(path));
  });
});

// The edge reads a message by its envelope (JSON-RPC's request or
// notification, as MCP defines them) and then by the member of MCP's
// ClientRequest or ClientNotification its method names, and it answers a
// member's refusal as invalid params (ADR-0015, amended 2026-12-23). So a
// member defines `id`, `jsonrpc` and `method` as the envelope does, its
// method a text the envelope's admits, and leaves the message open as the
// envelope does: a message the envelope holds is then refused by a member
// only in its params.
describe("clientMessageDefinition", () => {
  type Node = {
    $ref?:                 string;
    anyOf?:                Node[];
    properties?:           Record<string, Node & { const?: unknown; type?: unknown }>;
    required?:             string[];
    type?:                 unknown;
  };
  const definitions = mcpSchema.$defs as unknown as Record<string, Node>;
  const members = (kind: "ClientRequest" | "ClientNotification"): string[] => {
    const union = definitions[kind] ?? {};
    return union.anyOf === undefined ? [kind] : union.anyOf.map((member) => (member.$ref ?? "").slice("#/$defs/".length));
  };

  it("names the member a method names", () => {
    expect(clientMessageDefinition("ClientRequest", "tools/list")).toBe("ListToolsRequest");
    expect(clientMessageDefinition("ClientRequest", "tools/call")).toBe("CallToolRequest");
    expect(clientMessageDefinition("ClientRequest", "server/discover")).toBe("DiscoverRequest");
    expect(clientMessageDefinition("ClientRequest", "prompts/list")).toBe("ListPromptsRequest");
    // 2026-07-28 defines one notification a client sends, as the union itself.
    expect(clientMessageDefinition("ClientNotification", "notifications/cancelled")).toBe("ClientNotification");
  });

  it("names none for a method MCP defines no such message for", () => {
    expect(clientMessageDefinition("ClientRequest", "ping")).toBeUndefined();
    expect(clientMessageDefinition("ClientRequest", "initialize")).toBeUndefined();
    expect(clientMessageDefinition("ClientRequest", "notifications/cancelled")).toBeUndefined();
    expect(clientMessageDefinition("ClientNotification", "tools/list")).toBeUndefined();
    expect(clientMessageDefinition("ClientNotification", "notifications/roots/list_changed")).toBeUndefined();
  });

  it.each([
    ["ClientRequest", "JSONRPCRequest"],
    ["ClientNotification", "JSONRPCNotification"],
  ] as const)("reads each member of %s as %s does, but for its params", (kind, envelopeName) => {
    const envelope = definitions[envelopeName] ?? {};
    const outside = Object.keys(envelope.properties ?? {}).filter((member) => member !== "params");
    expect(members(kind).length).toBeGreaterThan(0);
    for (const name of members(kind)) {
      const member = definitions[name] ?? {};
      const properties = member.properties ?? {};
      expect(clientMessageDefinition(kind, String(properties.method?.const)), name).toBe(name);
      expect(Object.keys(member).sort(), name).toEqual(["description", "properties", "required", "type"]);
      expect(member.type, name).toBe(envelope.type);
      expect(Object.keys(properties).filter((property) => !Object.keys(envelope.properties ?? {}).includes(property)), name).toEqual([]);
      for (const property of outside.filter((property) => property !== "method")) {
        expect(properties[property], `${name}.${property}`).toEqual(envelope.properties?.[property]);
      }
      expect(properties.method, name).toEqual({ const: properties.method?.const, type: "string" });
      expect(envelope.properties?.method, name).toEqual({ type: "string" });
      expect((member.required ?? []).filter((property) => property !== "params").sort(), name)
        .toEqual([...(envelope.required ?? [])].sort());
    }
  });
});

describe("boundedQuote", () => {
  it("passes on text up to the bound as it is", () => {
    const text = "x".repeat(MAX_QUOTED_TEXT);
    expect(boundedQuote(text)).toBe(text);
  });

  it("cuts longer text at the bound, by code point, and says so", () => {
    const cut = boundedQuote("😀".repeat(MAX_QUOTED_TEXT + 1));
    expect(cut).toBe(`${"😀".repeat(MAX_QUOTED_TEXT)}… (truncated)`);
  });
});

/** A response whose body is `bytes`, sent `size` bytes at a time. */
function chunked(bytes: Uint8Array, size: number): Response {
  let at = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  }));
}

/** `count` copies of `text`, as UTF-8. */
function repeated(text: string, count: number): Uint8Array {
  return new TextEncoder().encode(text.repeat(count));
}

function joined(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

describe("upstreamBodyText", () => {
  it("passes on what reading the whole body passes on, however the body is written and sent", async () => {
    // Bodies on both sides of the bound, in characters UTF-8 writes in one to
    // four bytes, with a character, a byte that is not UTF-8 and the start of
    // a character that never ends where the bound cuts, and a byte order mark.
    // The whole body is read by the Encoding standard's UTF-8 decode, which
    // fetch's text() is defined by; workerd's own text() keeps a leading byte
    // order mark.
    const near = MAX_UPSTREAM_BYTES - 2;
    const bodies: Uint8Array[] = [
      new Uint8Array(0),
      repeated("the companion is down", 1),
      joined(new Uint8Array([0xef, 0xbb, 0xbf]), repeated("a", 3)),
      new Uint8Array([0x61, 0xff, 0x62, 0xe2, 0x82]),
      repeated("x", MAX_QUOTED_TEXT),
      repeated("x", MAX_QUOTED_TEXT + 1),
      repeated("x", MAX_UPSTREAM_BYTES + 10),
      repeated("é", MAX_QUOTED_TEXT + 3),
      repeated("€", MAX_QUOTED_TEXT + 3),
      repeated("🦀", MAX_QUOTED_TEXT),
      repeated("🦀", MAX_QUOTED_TEXT + 1),
      repeated("🦀", MAX_QUOTED_TEXT + 40),
      joined(repeated("x", near), repeated("€", 5)),
      joined(repeated("x", near), new Uint8Array([0xe2, 0x82]), repeated("y", 9)),
      joined(repeated("x", near), new Uint8Array([0xff, 0xff, 0xff, 0xff]), repeated("y", 9)),
      // The fewest code points the bytes before the bound decode to: a byte
      // order mark, which the decode drops, then characters of four bytes.
      // One byte less would cut the last in two and leave MAX_QUOTED_TEXT.
      joined(new Uint8Array([0xef, 0xbb, 0xbf]), repeated("🦀", MAX_QUOTED_TEXT + 2)),
      new Uint8Array(MAX_UPSTREAM_BYTES + 7).fill(0xff),
    ];
    for (const [i, body] of bodies.entries()) {
      const whole = boundedQuote(new TextDecoder().decode(body));
      for (const size of [1, 3, 1000, body.byteLength || 1]) {
        expect(await upstreamBodyText(chunked(body, size)), `body ${i}, ${size} bytes at a time`).toBe(whole);
      }
    }
  });

  it("stops reading a body that does not end at the bound, and cancels the rest", async () => {
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1000).fill(0x78));
      },
      cancel() {
        cancelled = true;
      },
    });
    expect(await upstreamBodyText(new Response(endless))).toBe(`${"x".repeat(MAX_QUOTED_TEXT)}… (truncated)`);
    expect(cancelled).toBe(true);
  });

  it("reads a response with no body as no text", async () => {
    expect(await upstreamBodyText(new Response(null, { status: 502 }))).toBe("");
  });

  it("says a body that fails as it is read has failed", async () => {
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("connection reset"));
      },
    });
    expect(await upstreamBodyText(new Response(failing))).toMatch(/^its body failed as it was read: .*connection reset/);
  });
});

describe("upstreamHttpRefusal", () => {
  it("is an internal error naming the status and what the body says, bounded", async () => {
    const refusal = await upstreamHttpRefusal("companion", new Response("x".repeat(MAX_QUOTED_TEXT + 1), { status: 502 }));
    expect(refusal).toBeInstanceOf(JsonRpcInvocationError);
    expect(refusal).toMatchObject({
      code: INTERNAL_ERROR,
      message: `companion returned HTTP 502: ${"x".repeat(MAX_QUOTED_TEXT)}… (truncated)`,
    });
  });

  it("names the status alone when the body says nothing", async () => {
    expect(await upstreamHttpRefusal("upstream", new Response("", { status: 503 })))
      .toMatchObject({ code: INTERNAL_ERROR, message: "upstream returned HTTP 503" });
  });
});

describe("upstreamRpcRefusal", () => {
  it("reads MCP's codes from its schema", () => {
    expect([INVALID_PARAMS, INTERNAL_ERROR]).toEqual([-32602, -32603]);
  });

  it("keeps an unknown tool, refused arguments and the upstream's own failure, with its words after who said them", () => {
    for (const code of [INVALID_PARAMS, INTERNAL_ERROR]) {
      expect(upstreamRpcRefusal("upstream", { code, message: "unknown tool: hover" }))
        .toMatchObject({ code, message: "upstream refused the call: unknown tool: hover" });
    }
  });

  it("writes every other code as the edge's internal error, naming it", () => {
    // JSON-RPC's and MCP's other codes, which describe the request cloister
    // made, and codes that are the upstream's own, among them each one
    // cloister writes for a lease refusal.
    for (const code of [-32700, -32600, -32601, -32020, -32021, -32022, -32000, -32001, -32002, -32005, -32008, -32019, -32099, 0, 1, 404]) {
      expect(upstreamRpcRefusal("upstream", { code, message: "no" }), String(code))
        .toMatchObject({ code: INTERNAL_ERROR, message: `upstream refused the call with error ${code}: no` });
    }
  });

  it("bounds the upstream's message", () => {
    const refusal = upstreamRpcRefusal("upstream", { code: INVALID_PARAMS, message: "🦀".repeat(MAX_QUOTED_TEXT + 1) });
    expect(refusal.message).toBe(`upstream refused the call: ${"🦀".repeat(MAX_QUOTED_TEXT)}… (truncated)`);
  });

  it("refuses an error MCP does not define, naming where", () => {
    const cases: [unknown, string][] = [
      [undefined, "error"],
      [null, "error"],
      ["boom", "error"],
      [{ code: INVALID_PARAMS }, "message"],
      [{ message: "no" }, "code"],
      [{ code: -32602.5, message: "no" }, "code"],
      [{ code: "-32602", message: "no" }, "code"],
      [{ code: INVALID_PARAMS, message: 7 }, "message"],
    ];
    for (const [error, where] of cases) {
      const refusal = upstreamRpcRefusal("upstream", error);
      expect(refusal.code, JSON.stringify(error)).toBe(INTERNAL_ERROR);
      expect(refusal.message, JSON.stringify(error)).toMatch(new RegExp(`^upstream answered with an error MCP does not define: .*${where}`));
    }
  });
});

describe("upstreamToolCall", () => {
  /** A target that answers every request with `answer`, and records each request it is sent. */
  function answering(answer: () => Response | Promise<Response>): { target: RequestTarget; sent: Request[] } {
    const sent: Request[] = [];
    return { sent, target: { async fetch(request) { sent.push(request); return answer(); } } };
  }
  const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

  async function refusal(target: RequestTarget): Promise<JsonRpcInvocationError> {
    try {
      await upstreamToolCall("up", target, "https://up.invalid/mcp", "t", {});
    } catch (error) {
      if (error instanceof JsonRpcInvocationError) return error;
      throw error;
    }
    throw new Error("the call was not refused");
  }

  it("sends MCP's tools/call, naming the tool and its arguments, and forwards the result whole", async () => {
    const result = { content: EVERY_BLOCK, structuredContent: { n: 1 }, isError: true };
    const { target, sent } = answering(() => json({ jsonrpc: "2.0", id: 0, result }));
    expect(await upstreamToolCall("up", target, "https://up.invalid/mcp", "t", { a: [1, "b"] })).toEqual(result);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe("POST");
    expect(sent[0]!.url).toBe("https://up.invalid/mcp");
    expect(sent[0]!.headers.get("content-type")).toBe("application/json");
    expect(await sent[0]!.json()).toEqual({ jsonrpc: "2.0", id: 0, method: "tools/call", params: { name: "t", arguments: { a: [1, "b"] } } });
  });

  it("is an internal error naming who could not be reached", async () => {
    const error = await refusal({ fetch: () => Promise.reject(new Error("connection refused")) });
    expect(error).toMatchObject({ code: INTERNAL_ERROR, message: "up unreachable: connection refused" });
  });

  it("passes on an HTTP refusal as upstreamHttpRefusal writes it", async () => {
    const error = await refusal(answering(() => new Response("busy", { status: 503 })).target);
    expect(error).toMatchObject({ code: INTERNAL_ERROR, message: "up returned HTTP 503: busy" });
  });

  it("refuses a body that is not JSON, and JSON that is no JSON-RPC response", async () => {
    const notJson = await refusal(answering(() => new Response("not json", { status: 200 })).target);
    expect(notJson.code).toBe(INTERNAL_ERROR);
    expect(notJson.message.startsWith("up answered with a body that is not JSON: ")).toBe(true);
    for (const body of [null, [1], "text", 7]) {
      const error = await refusal(answering(() => json(body)).target);
      expect(error, JSON.stringify(body)).toMatchObject({ code: INTERNAL_ERROR, message: "up answered with JSON that is not a JSON-RPC response" });
    }
  });

  it("passes on a JSON-RPC error as upstreamRpcRefusal writes it", async () => {
    const error = await refusal(answering(() => json({ jsonrpc: "2.0", id: 0, error: { code: INVALID_PARAMS, message: "no" } })).target);
    expect(error).toMatchObject({ code: INVALID_PARAMS, message: "up refused the call: no" });
  });

  it("refuses an answer with neither a result nor an error, naming who answered", async () => {
    const error = await refusal(answering(() => json({ jsonrpc: "2.0", id: 0 })).target);
    expect(error).toMatchObject({ code: INTERNAL_ERROR, message: "up answered tools/call with no result object" });
  });
});
