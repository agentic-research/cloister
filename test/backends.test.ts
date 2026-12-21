/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// A tool's result as the edge writes it (src/backends.ts): an upstream's,
// forwarded whole once MCP's schema holds it (`upstreamToolResult`), a value
// cloister composes (`valueResult`), and the check every result passes before
// the edge writes it (`writtenToolResult`).

import { describe, it, expect } from "vitest";
import {
  boundedUpstreamText,
  isReservedMetaKey,
  MAX_UPSTREAM_TEXT,
  textOf,
  upstreamToolResult,
  valueResult,
  writtenToolResult,
} from "../src/backends.ts";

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
    expect(upstreamToolResult(structuredClone(sent))).toEqual(forwarded);
  });

  it("forwards a field MCP's schema leaves open, as a later revision may add one", () => {
    const sent = { content: [{ type: "text", text: "x", annotations: { audience: ["user"] }, later: 1 }], later: { a: 1 } };
    expect(upstreamToolResult(structuredClone(sent))).toEqual(sent);
  });

  it("reads a result with no resultType as complete, as MCP has a client read one from an earlier revision", () => {
    expect(upstreamToolResult({ content: [] })).toEqual({ content: [] });
  });

  it("refuses an interim result, which cloister cannot carry as final", () => {
    for (const resultType of ["input_required", "incomplete", ""]) {
      expect(() => upstreamToolResult({ content: [], resultType })).toThrowError(
        expect.objectContaining({ code: -32603, message: expect.stringContaining(`resultType ${JSON.stringify(resultType)}`) }),
      );
    }
  });

  it("refuses an answer that is no result object", () => {
    for (const result of [undefined, null, "text", 42, [], [{ type: "text", text: "x" }]]) {
      expect(() => upstreamToolResult(result)).toThrowError(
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
      expect(() => upstreamToolResult(result), JSON.stringify(result)).toThrowError(
        expect.objectContaining({
          code: -32603,
          message: expect.stringMatching(new RegExp(`^upstream's tools/call result is not one MCP defines: .*${where.replace(".", "\\.")}`)),
        }),
      );
    }
  });

  it("drops the _meta keys MCP reserves, which describe the upstream's response, and keeps the upstream's own", () => {
    const result = upstreamToolResult({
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
    expect(upstreamToolResult({ content: [], _meta: { "io.modelcontextprotocol/serverInfo": { name: "u", version: "1" } } }))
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

describe("boundedUpstreamText", () => {
  it("passes on text up to the bound as it is", () => {
    const text = "x".repeat(MAX_UPSTREAM_TEXT);
    expect(boundedUpstreamText(text)).toBe(text);
  });

  it("cuts longer text at the bound, by code point, and says so", () => {
    const cut = boundedUpstreamText("😀".repeat(MAX_UPSTREAM_TEXT + 1));
    expect(cut).toBe(`${"😀".repeat(MAX_UPSTREAM_TEXT)}… (truncated)`);
  });
});
