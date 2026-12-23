/**
 * MCP tool backends — inner dispatch layer for the MCP edge route.
 *
 * A ToolBackend self-advertises a list of MCP tools via `tools()` and answers
 * `handles(name)` for the names it claims (typically a name-prefix check). The
 * MCP edge aggregates `tools()` for `tools/list` and dispatches `tools/call`
 * to the first backend whose `handles` returns true.
 *
 * Backends receive `env` only at `invoke` time — they never capture env at
 * construction. This preserves the unforgeable-reference property of workerd
 * service bindings: a backend cannot reach a binding it was not handed.
 *
 * Failures are signalled by throwing JsonRpcInvocationError(code, message).
 * Unknown throws map to JSON-RPC -32603 (internal error) by the edge. A tool's
 * own failure is not one of them: it is a result whose `isError` is true,
 * which MCP has the model read so it can correct itself (`CallToolResult`).
 */

import { z } from "zod";

import mcpSchema from "./generated/mcp/protocol.2026-07-28.json";
import { fixedCodes } from "./mcp-error-codes.ts";
import type { Env, McpTool } from "./types.ts";
import type { OriginSet } from "./wire/origin.ts";

export interface ToolBackend {
  tools(): McpTool[];
  handles(toolName: string): boolean;
  /**
   * Invoke a tool. The optional `peerFp` carries the calling peer's
   * fingerprint from the verified lease (or the anonymous sentinel in
   * dev/test mode). HttpForward backends thread this into the reverse-RPC
   * handler so upstream `roots/list` requests answer with the right
   * peer's filesystem-roots cache. Static / non-MCP backends ignore it.
   */
  invoke(toolName: string, args: Record<string, unknown>, env: Env, peerFp?: string): Promise<CallToolResult>;
  /**
   * Optional pre-`tools/list` hook for backends with Derived schemas
   * (ADR-0006). The MCP edge calls this on every backend before
   * aggregating `tools/list`; static backends omit it. Should be cheap on
   * the hot path: implementations cache with a TTL and dedupe concurrent
   * calls. Errors are swallowed — Asserted catalog stays as fallback.
   */
  refreshTools?(env: Env): Promise<void>;
  /**
   * Optional cache metadata from the backend's last refresh (SEP-2549 /
   * cloister-db6ac8). For proxy backends this is whatever the UPSTREAM's
   * tools/list declared; the MCP edge merges across backends by taking the
   * MINIMUM ttlMs — serving one backend's entries past the freshness it
   * declared is a correctness bug — and never widens cacheScope beyond
   * "private". Backends without an opinion omit the method.
   */
  cacheMeta?(): { ttlMs?: number; cacheScope?: "public" | "private" } | undefined;
  /**
   * The content-origin set for what this backend ingests (ADR-0065 phase 2,
   * threat model §21). Optional — a backend that serves only content cloister
   * itself composed has no ingress and omits it.
   *
   * A property of the BACKEND, not of a call: an `mcpProxy` always dials the
   * same operator-declared endpoint, so the origin does not vary per invocation
   * and does not need to ride the `invoke()` return (which is the tool's
   * result, and threading provenance through it would put a trust fact in a
   * channel MCP defines for the tool's output).
   *
   * What it means is narrow, deliberately: cloister dialled THIS ENDPOINT. It is
   * not a claim about the bytes returned. An upstream that itself relays content
   * has origins of its own, and until it propagates them cloister's set is
   * incomplete — which must present as origin-asserted, never as attestation of
   * the part cloister never saw (§21.1).
   */
  contentOrigin?(env: Env): OriginSet;
}

export class JsonRpcInvocationError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
    this.name = "JsonRpcInvocationError";
  }
}

/**
 * A `tools/call` result, as MCP 2026-07-28 defines `CallToolResult`: the
 * tool's content, its structured result, and whether it failed. A backend
 * returns one, and the edge writes it as the JSON-RPC result, adding the fields
 * that describe cloister's own response: `resultType`, and `_meta`'s
 * `serverInfo`.
 */
export interface CallToolResult {
  content: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
  [field: string]: unknown;
}

/**
 * The result of a tool whose value cloister composes (the bead store's, the
 * bead-create orchestrator's): the value as one JSON text, as the edge has
 * always written it. No value is `null`.
 */
export function valueResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value ?? null, null, 2) }] };
}

/**
 * The result of a tool cloister serves that ran and failed: its words, with
 * `isError` set. MCP has a failure that originates from the tool reported so,
 * inside the result, and not as a protocol error, so the model reads it and
 * can correct itself (`CallToolResult.isError`, MCP 2026-07-28).
 */
export function toolErrorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/**
 * An MCP upstream's `tools/call` result, as cloister forwards it: whole, once
 * MCP's schema holds it. A refusal names `who` answered.
 *
 * - `resultType` must be `complete`. A server on a revision before 2026-07-28
 *   leaves it out, and MCP has a client read that as complete. Cloister carries
 *   no interim result, so it refuses one rather than pass it on as final.
 * - The `_meta` keys MCP reserves describe the upstream's response to cloister
 *   (its `serverInfo`), not the tool's output, so they are dropped and the edge
 *   writes cloister's own. A key MCP does not reserve is the upstream's to
 *   name, and is kept.
 * - Everything else is forwarded as the upstream wrote it: every content block,
 *   `structuredContent`, `isError`, and a field a later revision adds, which
 *   MCP's schema admits.
 */
export function upstreamToolResult(who: string, result: unknown): CallToolResult {
  if (!isRecord(result)) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} answered tools/call with no result object`);
  }
  const { resultType, _meta, ...rest } = result;
  if (resultType !== undefined && resultType !== "complete") {
    throw new JsonRpcInvocationError(
      INTERNAL_ERROR,
      `${who} answered tools/call with resultType ${JSON.stringify(resultType)}, and cloister forwards a complete result only`,
    );
  }
  const refusal = definitionRefusal("CallToolResult", { ...result, resultType: "complete" }, "result");
  if (refusal !== undefined) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who}'s tools/call result is not one MCP defines: ${refusal}`);
  }
  const kept = isRecord(_meta) ? Object.entries(_meta).filter(([key]) => !isReservedMetaKey(key)) : [];
  return { ...(rest as CallToolResult), ...(kept.length > 0 ? { _meta: Object.fromEntries(kept) } : {}) };
}

/**
 * `result`, once MCP's schema holds it: what the edge writes. A backend's
 * result that MCP does not define is cloister's fault, so it is refused as an
 * internal error rather than sent to a client that would misread it.
 */
export function writtenToolResult(result: CallToolResult): CallToolResult {
  const refusal = definitionRefusal("CallToolResult", { ...result, resultType: result.resultType ?? "complete" }, "result");
  if (refusal !== undefined) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `the tool's result is not one MCP defines: ${refusal}`);
  }
  return result;
}

/** A text content block: `{ type: "text", text }`. */
export function isTextBlock(block: unknown): block is { type: "text"; text: string } {
  return isRecord(block) && block.type === "text" && typeof block.text === "string";
}

/** The text a result writes: its text blocks, one per line. */
export function textOf(result: CallToolResult): string {
  return result.content.filter(isTextBlock).map((block) => block.text).join("\n");
}

/**
 * The most of a text the gateway did not write that one of its answers
 * quotes, in code points: an upstream's own words, or what a refusal says of
 * a client's message.
 */
export const MAX_QUOTED_TEXT = 2000;

/**
 * `text`, cut to `MAX_QUOTED_TEXT` code points and marked so when it is
 * longer. An upstream's own sentence is usually the remedy ("start with
 * --path", "run init"), and what is wrong with a client's message is what
 * the client needs to know, so a refusal passes either on, bounded, so a
 * runaway upstream or a message written to be refused cannot fill a
 * response. Cut by code point, so no character is split.
 */
export function boundedQuote(text: string): string {
  const points = Array.from(text);
  return points.length > MAX_QUOTED_TEXT ? `${points.slice(0, MAX_QUOTED_TEXT).join("")}… (truncated)` : text;
}

/**
 * The most of a refusing upstream's body a refusal reads, in bytes: one code
 * point more than `MAX_QUOTED_TEXT`, each at the four bytes UTF-8 writes the
 * widest in, and the three of a byte order mark, which the decode drops.
 * However the bytes before the bound are written, they decode to more than
 * `MAX_QUOTED_TEXT` code points, a character the bound cuts in two left
 * out, so a body cut there is cut again, by code point, by
 * `boundedQuote`.
 */
export const MAX_UPSTREAM_BYTES = (MAX_QUOTED_TEXT + 1) * 4 + 3;

/**
 * What a refusal passes on of `res`, an upstream's answer that cloister
 * refuses: the text of its body, read by the Encoding standard's UTF-8 decode,
 * which fetch's `text()` is defined by (a byte order mark dropped, a byte that
 * is not UTF-8 replaced), bounded (`boundedQuote`). No more than
 * `MAX_UPSTREAM_BYTES` of the body are read, and then the rest of its stream
 * is cancelled, so a runaway upstream's body is never held whole; what is
 * passed on is what reading the whole body would pass on. A body that fails
 * as it is read is said to have failed.
 */
export async function upstreamBodyText(res: Response): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let room = MAX_UPSTREAM_BYTES;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return boundedQuote(text + decoder.decode());
      if (value.byteLength > room) {
        // The bound falls in this chunk. What fits is decoded as the middle of
        // a stream, so a character the bound cuts in two is held back, and
        // the rest is not read.
        text += decoder.decode(value.subarray(0, room), { stream: true });
        await reader.cancel();
        return boundedQuote(text);
      }
      room -= value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    return `its body failed as it was read: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * The refusal of a call whose upstream answered `res`, whose status is not
 * 2xx: an internal error naming the status, and what the body says
 * (`upstreamBodyText`). `who` names the upstream, as the message begins.
 */
export async function upstreamHttpRefusal(who: string, res: Response): Promise<JsonRpcInvocationError> {
  const text = await upstreamBodyText(res);
  const status = `${who} returned HTTP ${res.status}`;
  return new JsonRpcInvocationError(INTERNAL_ERROR, text === "" ? status : `${status}: ${text}`);
}

/**
 * The code MCP's schema fixes for the error it names (`fixedCodes`,
 * src/mcp-error-codes.ts): the revision the gateway speaks, MCP 2026-07-28.
 * Every code the gateway writes that the schema defines is read here, and
 * lint:mcp-error-codes refuses one written as a number. A definition that
 * fixes no code, or more than one, is not an error this reads, so the module
 * refuses to load rather than guess.
 */
function schemaCode(name: keyof typeof mcpSchema.$defs): number {
  const codes = fixedCodes(mcpSchema.$defs[name]);
  const [code] = codes;
  if (codes.length !== 1 || code === undefined) {
    throw new Error(`MCP's schema fixes ${codes.length} codes for ${name}, where the gateway reads one`);
  }
  return code;
}

/**
 * MCP's code for parameters a receiver refuses: in a call, an unknown tool or
 * arguments the tool does not take (`InvalidParamsError`, MCP 2026-07-28).
 */
export const INVALID_PARAMS = schemaCode("InvalidParamsError");

/** MCP's code for a receiver's own failure (`InternalError`). */
export const INTERNAL_ERROR = schemaCode("InternalError");

/** JSON-RPC's code for a request that is not JSON (`ParseError`). */
export const PARSE_ERROR = schemaCode("ParseError");

/** JSON-RPC's code for JSON that is not a request (`InvalidRequestError`). */
export const INVALID_REQUEST = schemaCode("InvalidRequestError");

/** JSON-RPC's code for a method the receiver does not have (`MethodNotFoundError`). */
export const METHOD_NOT_FOUND = schemaCode("MethodNotFoundError");

/**
 * MCP's code for a request whose HTTP headers disagree with its body, or
 * lack a header it requires, answered with HTTP 400 (`HeaderMismatchError`).
 */
export const HEADER_MISMATCH = schemaCode("HeaderMismatchError");

/**
 * MCP's code for a request in a protocol version the server does not
 * support, answered with HTTP 400 and the versions it does, as `data`
 * (`UnsupportedProtocolVersionError`).
 */
export const UNSUPPORTED_PROTOCOL_VERSION = schemaCode("UnsupportedProtocolVersionError");

/**
 * The codes an upstream's JSON-RPC error keeps at the edge: an unknown tool or
 * arguments the tool refuses, and the upstream's own failure. Each says of the
 * client's call what it says of the call cloister made for it.
 */
const KEPT_CODES: ReadonlySet<number> = new Set([INVALID_PARAMS, INTERNAL_ERROR]);

/**
 * The refusal an upstream's JSON-RPC `error` is, as the edge writes it. It is
 * held to MCP's `Error` first: an integer code and a message. A kept code
 * (`KEPT_CODES`) is passed on. Every other code becomes the edge's internal
 * error, which names it: JSON-RPC's other codes and MCP's own describe the
 * request cloister made, not the client's request to cloister, and a code
 * from -32000 to -32019 is the upstream's own, in the range where cloister
 * writes its lease refusals (`src/routes/lease-middleware.ts`). The message is
 * the upstream's, bounded (`boundedQuote`), after `who`, which names
 * the upstream. The error's `data` is not carried: the edge writes a code and
 * a message.
 */
export function upstreamRpcRefusal(who: string, error: unknown): JsonRpcInvocationError {
  const problems = definitionProblems("Error", error, "error");
  if (problems.length > 0) {
    return new JsonRpcInvocationError(INTERNAL_ERROR, `${who} answered with an error MCP does not define: ${problems.join("; ")}`);
  }
  const { code, message } = error as { code: number; message: string };
  const text = boundedQuote(message);
  return KEPT_CODES.has(code)
    ? new JsonRpcInvocationError(code, `${who} refused the call: ${text}`)
    : new JsonRpcInvocationError(INTERNAL_ERROR, `${who} refused the call with error ${code}: ${text}`);
}

/**
 * Something a request is sent through: a service binding, a Durable Object's
 * stub, or the platform's `fetch`.
 */
export interface RequestTarget {
  fetch(request: Request): Promise<Response>;
}

/**
 * A call of the tool `name` with `args`, made of `who` as MCP's `tools/call`:
 * one JSON-RPC request, POSTed to `url` through `target`. Its answer is read
 * as every backend reads an MCP upstream's (ADR-0015, amended 2026-12-21 and
 * 2026-12-22):
 *
 * - a request `target` does not deliver is `who` unreachable, `-32603`;
 * - an HTTP status other than 2xx is `upstreamHttpRefusal`'s;
 * - a body that is not a JSON object is refused, `-32603`;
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
  const request = new Request(url, {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/call", params: { name, arguments: args } }),
  });
  let res: Response;
  try {
    res = await target.fetch(request);
  } catch (error) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} unreachable: ${errorText(error)}`);
  }
  if (!res.ok) throw await upstreamHttpRefusal(who, res);
  let body: unknown;
  try {
    body = await res.json();
  } catch (error) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} answered with a body that is not JSON: ${errorText(error)}`);
  }
  if (!isRecord(body)) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} answered with JSON that is not a JSON-RPC response`);
  }
  if (body.error !== undefined) throw upstreamRpcRefusal(who, body.error);
  return upstreamToolResult(who, body.result);
}

/** What a caught value says: an error's message, or the value as text. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether MCP reserves the `_meta` key `key`: the second label of its prefix
 * is `modelcontextprotocol` or `mcp`, so `io.modelcontextprotocol/` and
 * `dev.mcp/` are reserved and `com.example.mcp/` is not (MCP 2026-07-28,
 * `MetaObject`).
 */
export function isReservedMetaKey(key: string): boolean {
  const slash = key.indexOf("/");
  if (slash === -1) return false;
  const second = key.slice(0, slash).split(".")[1];
  return second === "modelcontextprotocol" || second === "mcp";
}

/**
 * Each way `value` is not MCP's definition `name`, one line each, by where:
 * the path into it, or `whole` for the value itself. The tests hold the
 * edge's own answers to MCP's definitions with it (`test/contracts.test.ts`).
 */
export function definitionProblems(name: string, value: unknown, whole: string): string[] {
  const parsed = mcpDefinition(name).safeParse(value);
  return parsed.success ? [] : issueLines(parsed.error, whole);
}

/**
 * What a refusal of `value` says when MCP's definition `name` does not hold
 * it: the first problem, as `definitionProblems` words it, and how many more
 * there are; `undefined` when the definition holds it. The value is one the
 * gateway did not write (a client's message, an upstream's or a backend's
 * answer), and a problem's line can be many times longer than what it is
 * about: `"a":1` in a map of objects (`clientCapabilities.experimental`) is
 * six bytes, and its line, which names its path, over a hundred. So a
 * refusal names the first, bounded (`boundedQuote`), and only the first is
 * formatted: naming each would write a response many times the size of the
 * value. A value the definition refuses has a problem, so `first` is one;
 * the message zod writes stands in for the type's sake.
 */
export function definitionRefusal(name: string, value: unknown, whole: string): string | undefined {
  const parsed = mcpDefinition(name).safeParse(value);
  if (parsed.success) return undefined;
  const [first, ...rest] = parsed.error.issues;
  const line = boundedQuote(first === undefined ? `${whole}: ${parsed.error.message}` : issueLine(first, whole));
  return rest.length === 0 ? line : `${line} (and ${rest.length} more)`;
}

/** The kinds of message MCP's schema defines a client sending: a request and a notification. */
export type ClientMessageKind = "ClientRequest" | "ClientNotification";

/**
 * The definition MCP's schema gives the message of `kind` a client sends for
 * `method`: the member of `ClientRequest` or `ClientNotification` whose
 * `method` is that text, or `undefined` when the schema defines none for it.
 */
export function clientMessageDefinition(kind: ClientMessageKind, method: string): string | undefined {
  return clientMessages[kind].get(method);
}

/**
 * Each problem zod found, one line each: where it is (a dotted path, or
 * `whole` for the value itself) and what it is.
 */
export function issueLines(error: z.ZodError, whole: string): string[] {
  return error.issues.map((issue) => issueLine(issue, whole));
}

function issueLine(issue: z.ZodError["issues"][number], whole: string): string {
  return `${issue.path.length > 0 ? issue.path.join(".") : whole}: ${issue.message}`;
}

const builtDefinitions = new Map<string, z.ZodType>();

/**
 * MCP's definition `name`, read from MCP's own schema for the revision the edge
 * speaks (vendored from the ley-line-open release cloister pins,
 * `gen/vendor-llo-spec.mjs`), and built on first use, so a request that reads
 * none does not pay for it.
 */
function mcpDefinition(name: string): z.ZodType {
  let built = builtDefinitions.get(name);
  if (built === undefined) {
    built = z.fromJSONSchema({
      $schema: mcpSchema.$schema,
      $defs: mcpSchema.$defs,
      $ref: `#/$defs/${name}`,
    } as Parameters<typeof z.fromJSONSchema>[0]);
    builtDefinitions.set(name, built);
  }
  return built;
}

/**
 * Each member of `kind`, by the `method` it names: the definitions its `anyOf`
 * refers to, or, with no `anyOf`, the one member it is (2026-07-28 defines one
 * notification a client sends). A member that names no `method` text, a
 * method two members name, or a reference to anything but a definition, is
 * not one this reads, so the module refuses to load rather than guess, as
 * `schemaCode` does.
 */
function membersByMethod(kind: ClientMessageKind): ReadonlyMap<string, string> {
  type Node = { $ref?: string; anyOf?: Node[]; properties?: { method?: { const?: unknown } } };
  const definitions = mcpSchema.$defs as unknown as Record<string, Node | undefined>;
  const union = definitions[kind];
  if (union === undefined) throw new Error(`MCP's schema defines no ${kind}`);
  const names = union.anyOf === undefined
    ? [kind]
    : union.anyOf.map((member) => {
        const name = member.$ref?.startsWith("#/$defs/") ? member.$ref.slice("#/$defs/".length) : undefined;
        if (name === undefined || definitions[name] === undefined) {
          throw new Error(`a member of MCP's ${kind} refers to ${JSON.stringify(member.$ref)}, which is no definition`);
        }
        return name;
      });
  const members = new Map<string, string>();
  for (const name of names) {
    const method = definitions[name]?.properties?.method?.const;
    if (typeof method !== "string") throw new Error(`MCP's ${name}, a member of ${kind}, names no method`);
    const named = members.get(method);
    if (named !== undefined) throw new Error(`MCP's ${named} and ${name}, members of ${kind}, both name ${JSON.stringify(method)}`);
    members.set(method, name);
  }
  return members;
}

const clientMessages: Record<ClientMessageKind, ReadonlyMap<string, string>> = {
  ClientRequest:      membersByMethod("ClientRequest"),
  ClientNotification: membersByMethod("ClientNotification"),
};

/** Whether `value` is a JSON object: neither null nor an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
