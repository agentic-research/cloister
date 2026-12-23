/**
 * Cloister as an MCP client of an upstream server.
 *
 * Every message cloister sends an MCP server that names a method, a request
 * or a notification, is written here, and every answer to a request is read
 * here, as MCP's Streamable HTTP transport has a client do it (MCP
 * 2025-11-25, Transports, "Sending Messages to the Server"): a POST of the
 * one message, which lists both media types a server may answer it with
 * (`messageHeaders`, `messageInit`), and an answer read by its media type,
 * one JSON object or an event stream that holds the response (`readAnswer`).
 * A request the server makes of cloister in that stream is answered as the
 * caller says, POSTed back on its own (`sendResponse`).
 *
 * The `mcpProxy` backend sends each of its messages so
 * (src/manifest/backends/mcp-proxy.ts), and `upstreamToolCall` makes a
 * `tools/call` with no session so for the `serviceBinding` and
 * `durableObject` backends and the bead-create orchestrator's call of rsry
 * (ADR-0015, amended 2026-12-23: one MCP client).
 */

import { contentType, type ContentType } from "./wire/media-type.ts";
import type { JsonRpcResponse } from "./types.ts";
import {
  INTERNAL_ERROR,
  JsonRpcInvocationError,
  METHOD_NOT_FOUND,
  boundedQuote,
  definitionRefusal,
  isRecord,
  upstreamHttpRefusal,
  upstreamRpcRefusal,
  upstreamToolResult,
  type CallToolResult,
  type RequestTarget,
} from "./backends.ts";
import { logEvent } from "./obs/log.ts";
import { streamEvents, type StreamEvent } from "./manifest/backends/event-stream.ts";

/**
 * The media types a client lists in the `Accept` of each POST: the two a
 * server may answer a request with.
 */
const ACCEPT = "application/json, text/event-stream";

/**
 * The id of every request cloister makes of an upstream. Each is the one
 * request of the POST that carries it, so its answer is told by the POST,
 * and the id says only which response in an event stream is the answer.
 */
export const REQUEST_ID = 0;

/** What names an upstream in a record: the component that recorded it, and the fields that say which upstream. */
export type UpstreamRecord = { readonly target: string } & Readonly<Record<string, unknown>>;

/**
 * A JSON-RPC message an upstream sent in an event stream, once MCP's schema
 * holds it (`JSONRPCMessage`): a request (a `method` and an `id`), a
 * notification (a `method` alone), or a response.
 */
interface StreamedMessage {
  jsonrpc: "2.0";
  /** MCP's `RequestId`: a string or an integer, never null. */
  id?:     string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?:  { code: number; message: string; data?: unknown };
}

/**
 * A message cloister sends an upstream that names a method, the one of its
 * POST: a request, whose `id` is `REQUEST_ID`, which `readAnswer` reads the
 * answer to, or a notification, which has none.
 */
export interface ClientMessage {
  readonly jsonrpc: "2.0";
  readonly id?:     number;
  readonly method:  string;
  readonly params?: unknown;
}

/** A request an upstream made of cloister in an answer's event stream, which cloister answers. */
export interface ServerRequest {
  jsonrpc: "2.0";
  /** MCP's `RequestId`: a string or an integer, never null. */
  id:      string | number;
  method:  string;
  params?: Record<string, unknown>;
}

/**
 * The headers every message cloister POSTs to an upstream carries: that it
 * is JSON, and the two media types an answer may be.
 */
export function messageHeaders(): Record<string, string> {
  return { "Content-Type": "application/json", "Accept": ACCEPT };
}

/**
 * The POST that carries `message` to an upstream, with `headers`. Its
 * `Mcp-Method` and `Mcp-Name` (SEP-2243) are derived from the message here,
 * where every message that names a method is written, and set nowhere else:
 * that is the agreement between header and body cloister's edge holds a
 * client's requests and notifications to (`validateMcpHeaders`,
 * src/routes/mcp.ts; cloister-da49a6), and writing anything else would make
 * cloister the intermediary its own edge refuses.
 */
export function messageInit(message: ClientMessage, headers: Readonly<Record<string, string>>): RequestInit {
  const written: Record<string, string> = { ...headers, "Mcp-Method": message.method };
  const name = isRecord(message.params) ? message.params.name : undefined;
  if (typeof name === "string") written["Mcp-Name"] = name;
  return { method: "POST", headers: written, body: JSON.stringify(message) };
}

/**
 * The JSON-RPC response `res`, an upstream's 2xx answer to a request of
 * cloister's, holds, read as MCP's Streamable HTTP transport has a server
 * answer a request (MCP 2025-11-25, Transports, "Sending Messages to the
 * Server"). Its Content-Type, read by the MIME grammar (`contentType`),
 * says which of the two ways the transport has it answered:
 *
 * - `application/json`: one JSON object, the response (`jsonAnswer`);
 * - `text/event-stream`: a stream of events (`streamedAnswer`), which
 *   holds the response.
 *
 * Any other media type, or none, is refused, naming it, and the body is
 * let go of unread. `who` names the request, as each refusal begins. Each
 * request the upstream makes of cloister in an event stream is answered by
 * `answerRequest` as it comes, and `record` names the upstream in what is
 * recorded.
 */
export async function readAnswer(
  who:           string,
  res:           Response,
  answerRequest: (request: ServerRequest) => Promise<void>,
  record:        UpstreamRecord,
): Promise<JsonRpcResponse> {
  const type = contentType(res.headers);
  if (type.kind === "media" && type.essence === "application/json") {
    let message: unknown;
    try {
      message = await res.json();
    } catch (error) {
      throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} answered with a body that cannot be read as JSON: ${errorText(error)}`);
    }
    return jsonAnswer(who, message);
  }
  if (type.kind === "media" && type.essence === "text/event-stream") return streamedAnswer(who, res, answerRequest, record);
  await res.body?.cancel();
  throw new JsonRpcInvocationError(
    INTERNAL_ERROR,
    `${who} answered with ${typeText(type)}, where MCP's Streamable HTTP has a server answer a request with application/json or text/event-stream`,
  );
}

/**
 * The response an upstream's event stream holds: the stream read as HTML
 * reads one (`streamEvents`), each `message` event's data one JSON-RPC
 * message (`streamedMessage`), until the response (`responseTo`). Before
 * it, the upstream's requests are answered as they come (`answerRequest`),
 * and its notifications are not read: cloister passes none on. An event
 * whose data is empty holds no message: it is the event MCP has a server
 * prime a stream with, which gives a client an event ID to resume from. An
 * event of another type is not a message: `EventSource` dispatches it to
 * that type's listeners, and MCP writes its messages as `message` events.
 *
 * Once the response is read, the rest of the stream is not: it is
 * cancelled, which lets the connection go (MCP has the upstream end the
 * stream there). A stream that ends before the response, or fails, is
 * refused. Cloister resumes no stream: MCP lets a client that lost one ask
 * for it again from its last event ID, so a refusal names that ID when the
 * stream set one.
 */
async function streamedAnswer(
  who:           string,
  res:           Response,
  answerRequest: (request: ServerRequest) => Promise<void>,
  record:        UpstreamRecord,
): Promise<JsonRpcResponse> {
  const reader = (res.body ?? new ReadableStream<Uint8Array>({ start: (controller) => controller.close() })).getReader();
  const events = streamEvents(reader);
  let ended = false;
  try {
    for (;;) {
      let next: IteratorResult<StreamEvent, string>;
      try {
        next = await events.next();
      } catch (error) {
        ended = true;
        throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who}'s event stream failed as it was read: ${errorText(error)}`);
      }
      if (next.done === true) {
        ended = true;
        const resume = next.value === ""
          ? ""
          : `; its last event ID was ${boundedQuote(JSON.stringify(next.value))}, and cloister resumes no stream`;
        throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} ended its event stream before it answered${resume}`);
      }
      const event = next.value;
      if (event.type !== "message" || event.data === "") continue;
      const message = streamedMessage(who, event.data);
      if (message.method !== undefined) {
        if (message.id !== undefined) {
          await answerRequest({ jsonrpc: "2.0", id: message.id, method: message.method, params: message.params });
        }
        continue;
      }
      return responseTo(who, message as JsonRpcResponse);
    }
  } finally {
    if (!ended) await letGo(reader, record);
  }
}

/**
 * Cancel what is left of an upstream's answer, which cloister does not
 * read, so the connection is let go. The answer is read by then, so a
 * cancel that fails does not change it, and is recorded.
 */
async function letGo(reader: ReadableStreamDefaultReader<Uint8Array>, record: UpstreamRecord): Promise<void> {
  try {
    await reader.cancel();
  } catch (error) {
    logEvent("warn", { ...record, op: "let_go_of_answer", outcome: "failed", err: error });
  }
}

/**
 * Send `response`, cloister's answer to `request`, which an upstream made of
 * it in an answer's event stream, as MCP's transport has a client send a
 * response: POSTed on its own, through `post`, with `headers`. A server that
 * cannot accept it says so with an HTTP error status, which is recorded: the
 * request cloister made goes on, so its own outcome is what its caller
 * reads. An accepted answer's body is let go of unread. A response that
 * cannot be sent is recorded too, since nothing else says it failed; an
 * upstream that needed it stops waiting for it when it decides to.
 */
export async function sendResponse(
  who:      string,
  request:  ServerRequest,
  response: JsonRpcResponse,
  post:     (init: RequestInit) => Promise<Response>,
  headers:  Readonly<Record<string, string>>,
  record:   UpstreamRecord,
): Promise<void> {
  try {
    const res = await post({ method: "POST", headers: { ...headers }, body: JSON.stringify(response) });
    if (res.ok) {
      await res.body?.cancel();
    } else {
      logEvent("warn", {
        ...record, op: "answer_reverse_rpc", outcome: "refused", method: request.method, err: await upstreamHttpRefusal(who, res),
      });
    }
  } catch (error) {
    logEvent("warn", { ...record, op: "answer_reverse_rpc", outcome: "failed", method: request.method, err: error });
  }
}

/** The answer to a request of a method cloister does not serve: JSON-RPC's `-32601`, naming the method. */
export function methodNotFound(request: ServerRequest): JsonRpcResponse {
  return { jsonrpc: "2.0", id: request.id, error: { code: METHOD_NOT_FOUND, message: `method not found: ${request.method}` } };
}

/**
 * A call of the tool `name` with `args`, made of `who` as MCP's `tools/call`
 * with no session: one JSON-RPC request, POSTed to `url` through `target`
 * (`messageInit`). Its answer is read as every answer of an upstream's is
 * (ADR-0015, amended 2026-12-21, 2026-12-22 and 2026-12-23):
 *
 * - a request `target` does not deliver is `who` unreachable, `-32603`;
 * - an HTTP status other than 2xx is `upstreamHttpRefusal`'s;
 * - the answer is read by its media type (`readAnswer`), and a request the
 *   upstream makes of cloister in an event stream is answered as one of a
 *   method cloister does not serve (`methodNotFound`): a call with no
 *   session has declared no capability, so it serves no request;
 * - a JSON-RPC error is `upstreamRpcRefusal`'s;
 * - a result is `upstreamToolResult`'s: whole, once MCP's schema holds it.
 *
 * A service binding's backend, the bead store's and the bead-create
 * orchestrator's call of rsry each call a tool through it.
 */
export async function upstreamToolCall(
  who:    string,
  target: RequestTarget,
  url:    string,
  name:   string,
  args:   Record<string, unknown>,
): Promise<CallToolResult> {
  const post = (init: RequestInit): Promise<Response> => target.fetch(new Request(url, init));
  const call: ClientMessage = { jsonrpc: "2.0", id: REQUEST_ID, method: "tools/call", params: { name, arguments: args } };
  let res: Response;
  try {
    res = await post(messageInit(call, messageHeaders()));
  } catch (error) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} unreachable: ${errorText(error)}`);
  }
  if (!res.ok) throw await upstreamHttpRefusal(who, res);
  const record: UpstreamRecord = { target: "mcp_client", upstream: who };
  const answer = await readAnswer(
    who,
    res,
    (request) => sendResponse(who, request, methodNotFound(request), post, messageHeaders(), record),
    record,
  );
  if (answer.error !== undefined) throw upstreamRpcRefusal(who, answer.error);
  return upstreamToolResult(who, answer.result);
}

/**
 * What MCP's schema refuses of `message`, a JSON-RPC message an upstream
 * sent, or `undefined` when the definition it is held to holds it. That is
 * the one JSON-RPC's own members say the message is: a request has a
 * `method` and an `id`, a notification a `method` alone, and a response an
 * `error` or else a `result`. A result that names no `resultType` is read as
 * `complete`, as MCP has a client read the result of a server of an earlier
 * revision, which writes none.
 */
function messageRefusal(message: Record<string, unknown>): string | undefined {
  if ("method" in message) {
    return definitionRefusal("id" in message ? "JSONRPCRequest" : "JSONRPCNotification", message, "message");
  }
  if ("error" in message) return definitionRefusal("JSONRPCErrorResponse", message, "message");
  const read = isRecord(message.result) && message.result.resultType === undefined
    ? { ...message, result: { ...message.result, resultType: "complete" } }
    : message;
  return definitionRefusal("JSONRPCResultResponse", read, "message");
}

/**
 * `message`, an upstream's `application/json` answer, read as the response
 * it must be: a JSON object that is no request or notification, which MCP's
 * schema defines (`messageRefusal`), to the request's id (`responseTo`).
 */
function jsonAnswer(who: string, message: unknown): JsonRpcResponse {
  if (!isRecord(message) || "method" in message) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} answered with JSON that is not a JSON-RPC response`);
  }
  const refusal = messageRefusal(message);
  if (refusal !== undefined) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} answered with a JSON-RPC response MCP does not define: ${refusal}`);
  }
  return responseTo(who, message as unknown as JsonRpcResponse);
}

/**
 * `response`, a JSON-RPC response an upstream sent, read as the answer to
 * the request of cloister's: its id is the request's (`REQUEST_ID`), or it
 * has none, as an error says it could not read the request's (MCP's schema
 * leaves an error's id out then). A response to any other request is no
 * answer to this one, and is refused.
 */
function responseTo(who: string, response: JsonRpcResponse): JsonRpcResponse {
  if (response.id !== undefined && response.id !== REQUEST_ID) {
    throw new JsonRpcInvocationError(
      INTERNAL_ERROR,
      `${who} answered request ${REQUEST_ID} with the response to request ${boundedQuote(JSON.stringify(response.id))}`,
    );
  }
  return response;
}

/**
 * The data of a `message` event in an upstream's event stream, read as the
 * one JSON-RPC message MCP's transport writes in each: a JSON object, which
 * MCP's schema defines (`messageRefusal`). Anything else is refused, rather
 * than passed over: it says the upstream does not speak the transport.
 */
function streamedMessage(who: string, data: string): StreamedMessage {
  let message: unknown;
  try {
    message = JSON.parse(data);
  } catch (error) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} sent an event whose data is not JSON: ${errorText(error)}`);
  }
  if (!isRecord(message)) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} sent an event whose data is JSON that is not a JSON-RPC message`);
  }
  const refusal = messageRefusal(message);
  if (refusal !== undefined) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} sent a JSON-RPC message MCP does not define: ${refusal}`);
  }
  return message as unknown as StreamedMessage;
}

/** What a refusal says of an answer's Content-Type. */
function typeText(type: ContentType): string {
  if (type.kind === "absent") return "no Content-Type";
  if (type.kind === "unread") return `the Content-Type ${boundedQuote(JSON.stringify(type.value))}, which is no MIME type`;
  return `the media type ${boundedQuote(type.essence)}`;
}

/** What a caught value says: an error's message, or the value as text. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
