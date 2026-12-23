/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Cloister as an MCP client of an upstream (src/mcp-client.ts): the message
// it writes (`messageInit`), the answer it reads (`readAnswer`), the response
// it sends to a request the upstream makes of it in an event stream
// (`sendResponse`), and the `tools/call` the serviceBinding and
// durableObject backends and the bead-create orchestrator's call of rsry make
// through them (`upstreamToolCall`). Each answer the proxy reads through them
// is held in test/manifest/mcp-proxy-dynamic.test.ts.

import { afterEach, describe, it, expect, vi, type MockInstance } from "vitest";
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  JsonRpcInvocationError,
  METHOD_NOT_FOUND,
  definitionRefusal,
  type RequestTarget,
} from "../src/backends.ts";
import { messageHeaders, messageInit, readAnswer, upstreamToolCall } from "../src/mcp-client.ts";
import { DurableObjectToolBackend } from "../src/manifest/backends/durable-object.ts";
import { ServiceBindingToolBackend } from "../src/manifest/backends/service-binding.ts";
import type { DoBackend, ServiceBindingBackend } from "../src/manifest/types.ts";
import { createBeadViaRsry } from "../src/routes/bead-create-orchestrator.ts";
import type { Env } from "../src/types.ts";

const ACCEPT = "application/json, text/event-stream";
const ANSWERS = "where MCP's Streamable HTTP has a server answer a request with application/json or text/event-stream";
const RESULT = { content: [{ type: "text", text: "done" }], structuredContent: { n: 1 }, isError: false };

/** A JSON-RPC response to request `id`, with `result`. */
const response = (result: unknown, id: unknown = 0) => ({ jsonrpc: "2.0", id, result });
/** One event of a stream, whose data is `message` as JSON, with an event ID if one is given. */
const sse = (message: unknown, id?: string) => `${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(message)}\n\n`;
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** What the platform's JSON parser says of `text`, which it refuses. */
function parseRefusal(text: string): string {
  try {
    JSON.parse(text);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`${text} parses`);
}

/**
 * An answer whose Content-Type is `type` (none when undefined) and whose body
 * is `chunks`, then its end: closed, or held open, so a reader that waited
 * for it would wait for ever. `cancelled` records whether the reader let go
 * of it, and `cancel`, when given, is what letting go of it does.
 */
function answerOf(
  type: string | undefined,
  chunks: string[],
  end: "close" | "open",
  cancelled = { value: false },
  cancel?: () => void,
): Response {
  const queue = [...chunks];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = queue.shift();
      if (next !== undefined) controller.enqueue(new TextEncoder().encode(next));
      else if (end === "close") controller.close();
    },
    cancel() {
      cancelled.value = true;
      cancel?.();
    },
  });
  return new Response(body, { status: 200, headers: type === undefined ? {} : { "Content-Type": type } });
}

/** A target that answers the requests it is sent with `answers`, in turn, and records each. */
function answering(...answers: Array<() => Response | Promise<Response>>): { target: RequestTarget; sent: Request[] } {
  const sent: Request[] = [];
  return {
    sent,
    target: {
      async fetch(request) {
        sent.push(request);
        const answer = answers[sent.length - 1];
        if (answer === undefined) throw new Error(`no answer for request ${sent.length}`);
        return answer();
      },
    },
  };
}

/** The message a call through `target` is refused with. */
async function refusal(target: RequestTarget): Promise<JsonRpcInvocationError> {
  try {
    await upstreamToolCall("up", target, "https://up.invalid/mcp", "t", {});
  } catch (error) {
    if (error instanceof JsonRpcInvocationError) return error;
    throw error;
  }
  throw new Error("the call was not refused");
}

/** The records the client wrote, each read as the JSON line `logEvent` writes. */
const recorded = (spy: MockInstance<typeof console.warn>) =>
  spy.mock.calls.map((args) => JSON.parse(String(args[0])));

afterEach(() => { vi.restoreAllMocks(); });

describe("messageInit", () => {
  it("POSTs one request as JSON with the headers it is given, and derives Mcp-Method and Mcp-Name from it", () => {
    const request = { jsonrpc: "2.0", id: 0, method: "tools/call", params: { name: "t", arguments: { a: 1 } } } as const;
    const init = messageInit(request, { ...messageHeaders(), "MCP-Protocol-Version": "2026-07-28" });
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "Content-Type":         "application/json",
      "Accept":               ACCEPT,
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method":           "tools/call",
      "Mcp-Name":             "t",
    });
    expect(JSON.parse(String(init.body))).toEqual(request);
  });

  it("names no Mcp-Name for a message whose params name nothing as text", () => {
    for (const params of [undefined, {}, { name: 7 }, ["t"]]) {
      const init = messageInit({ jsonrpc: "2.0", id: 0, method: "tools/list", params }, messageHeaders());
      expect(init.headers, JSON.stringify(params)).toEqual({ "Content-Type": "application/json", "Accept": ACCEPT, "Mcp-Method": "tools/list" });
    }
  });

  it("names a notification's method as a request's", () => {
    const notification = { jsonrpc: "2.0", method: "notifications/initialized" } as const;
    const init = messageInit(notification, messageHeaders());
    expect(init.headers).toEqual({ "Content-Type": "application/json", "Accept": ACCEPT, "Mcp-Method": "notifications/initialized" });
    expect(JSON.parse(String(init.body))).toEqual(notification);
  });
});

describe("upstreamToolCall", () => {
  it("sends MCP's tools/call as Streamable HTTP has a client send a request, and forwards the result whole", async () => {
    const { target, sent } = answering(() => json(response(RESULT)));
    expect(await upstreamToolCall("up", target, "https://up.invalid/mcp", "t", { a: [1, "b"] })).toEqual(RESULT);
    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request!.method).toBe("POST");
    expect(request!.url).toBe("https://up.invalid/mcp");
    expect([...request!.headers]).toEqual([
      ["accept", ACCEPT],
      ["content-type", "application/json"],
      ["mcp-method", "tools/call"],
      ["mcp-name", "t"],
    ]);
    expect(await request!.json()).toEqual({ jsonrpc: "2.0", id: 0, method: "tools/call", params: { name: "t", arguments: { a: [1, "b"] } } });
  });

  it("is an internal error naming who could not be reached", async () => {
    const error = await refusal({ fetch: () => Promise.reject(new Error("connection refused")) });
    expect(error).toMatchObject({ code: INTERNAL_ERROR, message: "up unreachable: connection refused" });
  });

  it("passes on an HTTP refusal as upstreamHttpRefusal writes it", async () => {
    const error = await refusal(answering(() => new Response("busy", { status: 503 })).target);
    expect(error).toMatchObject({ code: INTERNAL_ERROR, message: "up returned HTTP 503: busy" });
  });

  it("reads an answer by its media type, and lets go unread of one the transport does not write", async () => {
    const cancelled = { value: false };
    const plain = await refusal(answering(() => answerOf("text/plain", [JSON.stringify(response(RESULT))], "open", cancelled)).target);
    expect(plain).toMatchObject({ code: INTERNAL_ERROR, message: `up answered with the media type text/plain, ${ANSWERS}` });
    expect(cancelled.value).toBe(true);
    const untyped = await refusal(answering(() => answerOf(undefined, [JSON.stringify(response(RESULT))], "close")).target);
    expect(untyped).toMatchObject({ code: INTERNAL_ERROR, message: `up answered with no Content-Type, ${ANSWERS}` });
    const unread = await refusal(answering(() => new Response("not json", { headers: { "content-type": "application/json" } })).target);
    expect(unread).toMatchObject({ code: INTERNAL_ERROR, message: `up answered with a body that cannot be read as JSON: ${parseRefusal("not json")}` });
  });

  it("refuses JSON that is no JSON-RPC response, and a response MCP's schema does not define", async () => {
    for (const body of [null, [1], "text", 7, { jsonrpc: "2.0", id: 0, method: "tools/call" }]) {
      const error = await refusal(answering(() => json(body)).target);
      expect(error, JSON.stringify(body)).toMatchObject({ code: INTERNAL_ERROR, message: "up answered with JSON that is not a JSON-RPC response" });
    }
    // Each body, and the message the client holds to MCP's schema: a result
    // that names no `resultType` is read as `complete`, as MCP has a client
    // read one from a server of an earlier revision.
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ jsonrpc: "2.0", id: 0 }, { jsonrpc: "2.0", id: 0 }],
      [{ jsonrpc: "1.0", id: 0, result: RESULT }, { jsonrpc: "1.0", id: 0, result: { ...RESULT, resultType: "complete" } }],
    ];
    for (const [body, read] of cases) {
      const error = await refusal(answering(() => json(body)).target);
      expect(error, JSON.stringify(body)).toMatchObject({
        code:    INTERNAL_ERROR,
        message: `up answered with a JSON-RPC response MCP does not define: ${definitionRefusal("JSONRPCResultResponse", read, "message")}`,
      });
    }
  });

  it("refuses the response to another request, and reads an error that names none as the answer", async () => {
    const other = await refusal(answering(() => json(response(RESULT, 1))).target);
    expect(other).toMatchObject({ code: INTERNAL_ERROR, message: "up answered request 0 with the response to request 1" });
    const unnamed = await refusal(answering(() => json({ jsonrpc: "2.0", error: { code: INVALID_PARAMS, message: "no" } })).target);
    expect(unnamed).toMatchObject({ code: INVALID_PARAMS, message: "up refused the call: no" });
  });

  it("passes on a JSON-RPC error as upstreamRpcRefusal writes it", async () => {
    const error = await refusal(answering(() => json({ jsonrpc: "2.0", id: 0, error: { code: INVALID_PARAMS, message: "no" } })).target);
    expect(error).toMatchObject({ code: INVALID_PARAMS, message: "up refused the call: no" });
  });

  it("reads an event-stream answer past the priming event, a notification and an event of another type, and lets go of the rest", async () => {
    const cancelled = { value: false };
    const { target } = answering(() => answerOf("text/event-stream", [
      "id: e1\ndata:\n\n",
      sse({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: 1, progress: 1 } }),
      `event: other\ndata: ${JSON.stringify(response({ content: [] }))}\n\n`,
      sse(response(RESULT), "e2"),
      sse({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "after" } }),
    ], "open", cancelled));
    expect(await upstreamToolCall("up", target, "https://up.invalid/mcp", "t", {})).toEqual(RESULT);
    expect(cancelled.value).toBe(true);
  });

  it("answers a request the upstream makes in the stream as a method it does not serve, POSTed on its own, and reads the answer after it", async () => {
    const { target, sent } = answering(
      () => answerOf("text/event-stream", [sse({ jsonrpc: "2.0", id: "s1", method: "roots/list" }), sse(response(RESULT))], "open"),
      () => new Response(null, { status: 202 }),
    );
    expect(await upstreamToolCall("up", target, "https://up.invalid/mcp", "t", {})).toEqual(RESULT);
    expect(sent).toHaveLength(2);
    const answer = sent[1]!;
    expect(answer.method).toBe("POST");
    expect(answer.url).toBe("https://up.invalid/mcp");
    expect([...answer.headers]).toEqual([["accept", ACCEPT], ["content-type", "application/json"]]);
    expect(await answer.json()).toEqual({
      jsonrpc: "2.0", id: "s1", error: { code: METHOD_NOT_FOUND, message: "method not found: roots/list" },
    });
  });

  it("records an answer the upstream refuses or that cannot be sent, and still reads the call's answer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stream = () => answerOf("text/event-stream", [sse({ jsonrpc: "2.0", id: 9, method: "sampling/createMessage", params: {} }), sse(response(RESULT))], "open");
    const refused = answering(stream, () => new Response("no waiter", { status: 400 }));
    expect(await upstreamToolCall("up", refused.target, "https://up.invalid/mcp", "t", {})).toEqual(RESULT);
    const failed = answering(stream, () => { throw new Error("connection reset"); });
    expect(await upstreamToolCall("up", failed.target, "https://up.invalid/mcp", "t", {})).toEqual(RESULT);
    expect(recorded(warn)).toEqual([
      {
        target: "mcp_client", op: "answer_reverse_rpc", outcome: "refused", upstream: "up", method: "sampling/createMessage",
        err: { type: "JsonRpcInvocationError", message: "up returned HTTP 400: no waiter" },
      },
      {
        target: "mcp_client", op: "answer_reverse_rpc", outcome: "failed", upstream: "up", method: "sampling/createMessage",
        err: { type: "Error", message: "connection reset" },
      },
    ]);
  });

  it("refuses a stream that ends before it answers, naming the last event ID it set", async () => {
    const primed = await refusal(answering(() => answerOf("text/event-stream", ["id: e1\ndata:\n\n"], "close")).target);
    expect(primed).toMatchObject({
      code: INTERNAL_ERROR,
      message: 'up ended its event stream before it answered; its last event ID was "e1", and cloister resumes no stream',
    });
    const bare = await refusal(answering(() => answerOf("text/event-stream", [": nothing\n\n"], "close")).target);
    expect(bare).toMatchObject({ code: INTERNAL_ERROR, message: "up ended its event stream before it answered" });
  });

  it("refuses an event that holds no JSON-RPC message MCP defines", async () => {
    const notJson = await refusal(answering(() => answerOf("text/event-stream", ["data: not json\n\n"], "open")).target);
    expect(notJson.message).toBe(`up sent an event whose data is not JSON: ${parseRefusal("not json")}`);
    const notMessage = await refusal(answering(() => answerOf("text/event-stream", ["data: [1]\n\n"], "open")).target);
    expect(notMessage.message).toBe("up sent an event whose data is JSON that is not a JSON-RPC message");
    const undefinedMessage = await refusal(answering(() => answerOf("text/event-stream", [sse({ jsonrpc: "2.0", id: 0 })], "open")).target);
    expect(undefinedMessage.message).toBe(
      `up sent a JSON-RPC message MCP does not define: ${definitionRefusal("JSONRPCResultResponse", { jsonrpc: "2.0", id: 0 }, "message")}`,
    );
  });
});

describe("readAnswer", () => {
  it("records a stream it could not let go of, under the record it is given, and keeps the answer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = answerOf("text/event-stream", [sse(response(RESULT))], "open", { value: false }, () => { throw new Error("cancel failed"); });
    const answer = await readAnswer("up", res, () => Promise.resolve(), { target: "test_client", upstream: "up" });
    expect(answer).toEqual(response(RESULT));
    expect(recorded(warn)).toEqual([{
      target: "test_client", op: "let_go_of_answer", outcome: "failed", upstream: "up",
      err: { type: "Error", message: "cancel failed" },
    }]);
  });
});

// ── Each caller reads an answer through the one client ────────────────────

/** An event-stream answer to a tools/call with `result`, which asks for the client's roots first. */
function streamedCall(result: unknown): Array<() => Response> {
  return [
    () => answerOf("text/event-stream", [sse({ jsonrpc: "2.0", id: 1, method: "roots/list" }), sse(response(result))], "open"),
    () => new Response(null, { status: 202 }),
  ];
}

describe("every caller of a tool reads its answer as the transport writes it", () => {
  const TOOLS = [{ name: "x_one", description: "", inputSchemaJson: '{"type":"object"}' }];

  it("a service binding's backend", async () => {
    const { target, sent } = answering(...streamedCall(RESULT));
    const backend = new ServiceBindingToolBackend({ binding: "UPSTREAM", tools: TOOLS } as ServiceBindingBackend);
    const env = { UPSTREAM: target } as unknown as Env;
    expect(await backend.invoke("x_one", {}, env)).toEqual(RESULT);
    expect(sent.map((r) => r.url)).toEqual(["http://localhost/mcp", "http://localhost/mcp"]);
  });

  it("a Durable Object's backend", async () => {
    const { target, sent } = answering(...streamedCall(RESULT));
    const keys: string[] = [];
    const namespace = { idFromName: (key: string) => { keys.push(key); return key; }, get: () => target };
    const backend = new DurableObjectToolBackend({ binding: "STORE", keyArg: "repo", tools: TOOLS } as DoBackend);
    expect(await backend.invoke("x_one", { repo: "r" }, { STORE: namespace } as unknown as Env)).toEqual(RESULT);
    expect(keys).toEqual(["r"]);
    expect(sent).toHaveLength(2);
  });

  it("the bead-create orchestrator's call of rsry", async () => {
    const bead = { id: "cloister-abc123", title: "x", state: "open" };
    const { target, sent } = answering(...streamedCall({ content: [{ type: "text", text: JSON.stringify(bead) }] }));
    expect(await createBeadViaRsry({ ROSARY_BUNDLE: target } as unknown as Env, { repo: "/tmp", title: "x" })).toEqual(bead);
    expect(sent).toHaveLength(2);
  });
});
