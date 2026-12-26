/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// A tool's result as the edge writes it (src/backends.ts): an upstream's,
// forwarded whole once MCP's schema holds it (`upstreamToolResult`), one that
// asks its client for input (`upstreamCallResult`), a value cloister composes
// (`valueResult`), and the check every result passes before the edge writes it
// (`writtenToolResult`). And an upstream's refusal of a call, as the edge
// passes it on: its body, read to a bound (`upstreamBodyText`), its JSON-RPC
// error (`upstreamRpcRefusal`), and the one that says which capability the
// call needs of the client (`missingClientCapability`). The call every backend
// that speaks MCP's tools/call makes is held in test/mcp-client.test.ts.

import { describe, it, expect } from "vitest";
import {
  answersInput,
  boundedQuote,
  clientMessageDefinition,
  definitionRefusal,
  INPUT_CAPABILITIES,
  inputCapabilities,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  isReservedMetaKey,
  JsonRpcInvocationError,
  MAX_UPSTREAM_BYTES,
  MAX_QUOTED_TEXT,
  MISSING_CLIENT_CAPABILITY,
  missingCapabilityRefusal,
  missingClientCapability,
  textOf,
  upstreamBodyText,
  upstreamCallResult,
  upstreamHttpRefusal,
  upstreamRpcRefusal,
  upstreamToolResult,
  valueResult,
  writtenToolResult,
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

/** MCP's InputRequest of each kind, as a server writes one (MCP 2026-07-28). */
const ASKS = {
  "elicitation/create": {
    method: "elicitation/create",
    params: { mode: "form", message: "which branch?", requestedSchema: { type: "object", properties: { branch: { type: "string" } } } },
  },
  "roots/list": { method: "roots/list" },
  "sampling/createMessage": {
    method: "sampling/createMessage",
    params: { messages: [{ role: "user", content: { type: "text", text: "summarise" } }], maxTokens: 100 },
  },
};

/** What a client that takes every kind of request for input says of itself. */
const EVERY_CAPABILITY = { elicitation: { form: {}, url: {} }, roots: {}, sampling: {} };

describe("INPUT_CAPABILITIES", () => {
  const { InputRequest, ClientCapabilities, ...definitions } = mcpSchema.$defs;

  it("names each request for input MCP defines, by its method, and the capability of a client that takes one", () => {
    const methods = InputRequest.anyOf.map(({ $ref }) => {
      const { properties } = definitions[$ref.slice("#/$defs/".length) as "ElicitRequest"];
      return properties.method.const;
    });
    expect(Object.keys(INPUT_CAPABILITIES).sort()).toEqual(methods.sort());
    for (const [method, capability] of Object.entries(INPUT_CAPABILITIES)) expect(method.split("/")[0]).toBe(capability);
    // What is left of the capabilities MCP defines is no request's.
    const left = Object.keys(ClientCapabilities.properties).filter((name) => !Object.values<string>(INPUT_CAPABILITIES).includes(name));
    expect(left.sort()).toEqual(["experimental", "extensions"]);
  });

  it("are what a client declares that the gateway tells an upstream, each as the client wrote it", () => {
    const declared = {
      ...EVERY_CAPABILITY,
      sampling: { tools: {}, later: 1 },
      experimental: { "com.example/x": {} },
      extensions: { "com.example/y": {} },
      later: {},
    };
    expect(inputCapabilities(declared)).toEqual({ elicitation: { form: {}, url: {} }, roots: {}, sampling: { tools: {}, later: 1 } });
    expect(inputCapabilities({ roots: {} })).toEqual({ roots: {} });
    expect(inputCapabilities({})).toEqual({});
  });
});

describe("answersInput", () => {
  it("is a call that brings a state or an answer, and no other", () => {
    const capabilities = EVERY_CAPABILITY;
    expect(answersInput(undefined)).toBe(false);
    expect(answersInput({ capabilities })).toBe(false);
    expect(answersInput({ capabilities, inputResponses: {} })).toBe(false);
    expect(answersInput({ capabilities, inputResponses: { a: { roots: [] } } })).toBe(true);
    expect(answersInput({ capabilities, requestState: "" })).toBe(true);
    expect(answersInput({ capabilities, inputResponses: {}, requestState: "s" })).toBe(true);
  });
});

describe("upstreamCallResult", () => {
  const input = { capabilities: EVERY_CAPABILITY };
  const asking = (over: Record<string, unknown>) => ({ resultType: "input_required", ...over });

  it("passes on a result that asks for input as the upstream wrote it, but for the _meta keys MCP reserves", () => {
    const sent = asking({
      inputRequests: ASKS,
      requestState: "the upstream's own",
      later: { a: 1 },
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "u", version: "1" }, "com.example/trace": "kept" },
    });
    expect(upstreamCallResult("upstream", structuredClone(sent), input)).toEqual({ ...sent, _meta: { "com.example/trace": "kept" } });
  });

  it("passes on one that carries requests alone, or a state alone, whatever the client takes", () => {
    const requests = asking({ inputRequests: { a: ASKS["roots/list"] } });
    expect(upstreamCallResult("upstream", requests, input)).toEqual(requests);
    const state = asking({ requestState: "" });
    expect(upstreamCallResult("upstream", state, { capabilities: {} })).toEqual(state);
  });

  it.each(Object.entries(INPUT_CAPABILITIES))("passes on a request that is %s only to a client that declared %s on the call", (method, capability) => {
    const sent = asking({ inputRequests: { "a key": ASKS[method as keyof typeof ASKS] }, requestState: "s" });
    expect(upstreamCallResult("upstream", sent, { capabilities: { [capability]: {} } })).toEqual(sent);
    const { [capability as "roots"]: _, ...others } = EVERY_CAPABILITY;
    expect(() => upstreamCallResult("upstream", sent, { capabilities: others })).toThrowError(new JsonRpcInvocationError(
      -32603,
      `upstream asked for input in a result whose request "a key" is ${method}, and the client declared no ${capability} on the call`,
    ));
  });

  it("refuses the whole of a result when one of its requests is of a kind the client did not declare", () => {
    expect(() => upstreamCallResult("upstream", asking({ inputRequests: ASKS }), { capabilities: { elicitation: {}, roots: {} } })).toThrowError(
      expect.objectContaining({ code: -32603, message: expect.stringContaining('"sampling/createMessage" is sampling/createMessage') }),
    );
  });

  it("refuses one that carries neither requests nor a state", () => {
    expect(() => upstreamCallResult("upstream", asking({}), input)).toThrowError(new JsonRpcInvocationError(
      -32603, "upstream asked for input in a result that carries neither inputRequests nor requestState",
    ));
  });

  it("refuses one MCP does not define, naming where", () => {
    const { params: _, ...noParams } = ASKS["elicitation/create"];
    const cases: [Record<string, unknown>, string][] = [
      [{ inputRequests: [ASKS["roots/list"]] }, "inputRequests"],
      [{ inputRequests: { a: { method: "tools/list" } } }, "inputRequests.a"],
      [{ inputRequests: { a: noParams } }, "inputRequests.a"],
      [{ inputRequests: { a: "roots/list" } }, "inputRequests.a"],
      [{ requestState: 7 }, "requestState"],
      [{ requestState: null }, "requestState"],
      [{ requestState: "s", _meta: "x" }, "_meta"],
    ];
    for (const [over, where] of cases) {
      expect(() => upstreamCallResult("upstream", asking(over), input), JSON.stringify(over)).toThrowError(
        expect.objectContaining({
          code: -32603,
          message: expect.stringMatching(new RegExp(`^upstream asked for input in a result MCP does not define: ${where.replace(".", "\\.")}: `)),
        }),
      );
    }
  });

  it("refuses one where the call can end in a complete result only", () => {
    expect(() => upstreamCallResult("upstream", asking({ inputRequests: ASKS }), undefined)).toThrowError(new JsonRpcInvocationError(
      -32603, 'upstream answered tools/call with resultType "input_required", and this call can end in a complete result only',
    ));
  });

  it("reads a complete result as it reads one of any call", () => {
    const sent = { content: EVERY_BLOCK, resultType: "complete" };
    expect(upstreamCallResult("upstream", structuredClone(sent), input)).toEqual({ content: EVERY_BLOCK });
    expect(() => upstreamCallResult("upstream", { content: [], resultType: "incomplete" }, input)).toThrowError(
      expect.objectContaining({ code: -32603, message: expect.stringContaining('resultType "incomplete"') }),
    );
    expect(() => upstreamCallResult("upstream", "text", input)).toThrowError(
      expect.objectContaining({ code: -32603, message: "upstream answered tools/call with no result object" }),
    );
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

  it("holds one that asks for input to what the client said of itself on the call, whichever backend it is from", () => {
    const asking = { resultType: "input_required" as const, inputRequests: { a: ASKS["roots/list"] }, requestState: "s" };
    expect(writtenToolResult(asking, { capabilities: { roots: {} } })).toBe(asking);
    const refused = (why: string) => new JsonRpcInvocationError(-32603, `the tool asked for input in a result ${why}`);
    expect(() => writtenToolResult(asking, { capabilities: { sampling: {} } })).toThrowError(
      refused('whose request "a" is roots/list, and the client declared no roots on the call'),
    );
    expect(() => writtenToolResult({ resultType: "input_required" }, { capabilities: { roots: {} } })).toThrowError(
      refused("that carries neither inputRequests nor requestState"),
    );
    expect(() => writtenToolResult({ ...asking, requestState: 7 } as unknown as typeof asking, { capabilities: { roots: {} } })).toThrowError(
      expect.objectContaining({ code: -32603, message: expect.stringContaining("the tool asked for input in a result MCP does not define: requestState") }),
    );
    // A client on the legacy revision says nothing of itself on a call.
    expect(() => writtenToolResult(asking)).toThrowError(refused("the client's revision of MCP does not have"));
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

describe("missingClientCapability", () => {
  const error = (over: Record<string, unknown> = {}) => ({
    code: -32021, message: "this tool needs elicitation", data: { requiredCapabilities: { elicitation: {} } }, ...over,
  });
  const body = (over: Record<string, unknown> = {}) => JSON.stringify({ jsonrpc: "2.0", id: 7, error: error(over) });

  it("reads the code from MCP's schema", () => {
    expect(MISSING_CLIENT_CAPABILITY).toBe(-32021);
  });

  it("reads what an upstream says, and the capabilities it names, of a client that declared too little", () => {
    expect(missingClientCapability(400, body())).toEqual({ message: "this tool needs elicitation", requiredCapabilities: { elicitation: {} } });
    const requiredCapabilities = { elicitation: { url: {} }, sampling: { tools: {} }, "com.example/x": {} };
    expect(missingClientCapability(400, body({ data: { requiredCapabilities, later: 1 } })))
      .toEqual({ message: "this tool needs elicitation", requiredCapabilities });
  });

  it("reads no other answer as one", () => {
    const others: [string, number, string][] = [
      ["a status MCP does not give it", 422, body()],
      ["a success", 200, body()],
      ["no JSON", 400, "bad request"],
      ["no message", 400, "null"],
      ["another error", 400, body({ code: -32602 })],
      ["one that names no capability", 400, body({ data: {} })],
      ["one with no data", 400, JSON.stringify({ jsonrpc: "2.0", id: 7, error: { code: -32021, message: "no" } })],
      ["a capability MCP does not define so", 400, body({ data: { requiredCapabilities: { elicitation: true } } })],
      ["an error outside a message", 400, JSON.stringify(error())],
      ["a message cut short", 400, body().slice(0, -1)],
    ];
    for (const [what, status, text] of others) expect(missingClientCapability(status, text), what).toBeUndefined();
  });
});

describe("missingCapabilityRefusal", () => {
  const refusalOf = (requiredCapabilities: Record<string, unknown>, sessionless: boolean, message = "needs more") => {
    const refusal = missingCapabilityRefusal("upstream", { message, requiredCapabilities }, sessionless ? { capabilities: {} } : undefined);
    expect(refusal).toBeInstanceOf(JsonRpcInvocationError);
    return { code: refusal.code, message: refusal.message, data: refusal.data };
  };

  it("is the upstream's own error for a client that can declare each capability it names", () => {
    const requiredCapabilities = { elicitation: { url: {} }, roots: {}, sampling: { tools: {} } };
    expect(refusalOf(requiredCapabilities, true)).toEqual({
      code: -32021, message: "upstream refused the call: needs more", data: { requiredCapabilities },
    });
  });

  it("is an internal error that names them where the gateway does not carry one, which no declaration would change", () => {
    expect(refusalOf({ elicitation: {}, "com.example/x": {} }, true)).toEqual({
      code: -32603,
      message: "upstream refused the call: it needs of its client elicitation, com.example/x, "
        + "which the gateway does not carry (it carries elicitation, roots, sampling): needs more",
      data: undefined,
    });
  });

  it("is an internal error for a client on the legacy revision, which defines no such error", () => {
    expect(refusalOf({ elicitation: {} }, false)).toEqual({
      code: -32603,
      message: "upstream refused the call: it needs of its client elicitation, which the gateway carries to a client of MCP 2026-07-28 alone: needs more",
      data: undefined,
    });
  });

  it("bounds the upstream's message", () => {
    const long = "\u{1F980}".repeat(MAX_QUOTED_TEXT + 1);
    const quoted = `${"\u{1F980}".repeat(MAX_QUOTED_TEXT)}\u2026 (truncated)`;
    expect(refusalOf({ roots: {} }, true, long).message).toBe(`upstream refused the call: ${quoted}`);
    expect(refusalOf({ roots: {} }, false, long).message.endsWith(`: ${quoted}`)).toBe(true);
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

