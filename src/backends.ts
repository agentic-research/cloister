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
 * The result of a tool whose value cloister composes (a Durable Object's, the
 * bead-create orchestrator's): the value as one JSON text, as the edge has
 * always written it. No value is `null`.
 */
export function valueResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value ?? null, null, 2) }] };
}

/**
 * An MCP upstream's `tools/call` result, as cloister forwards it: whole, once
 * MCP's schema holds it.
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
export function upstreamToolResult(result: unknown): CallToolResult {
  if (!isRecord(result)) {
    throw new JsonRpcInvocationError(-32603, "upstream answered tools/call with no result object");
  }
  const { resultType, _meta, ...rest } = result;
  if (resultType !== undefined && resultType !== "complete") {
    throw new JsonRpcInvocationError(
      -32603,
      `upstream answered tools/call with resultType ${JSON.stringify(resultType)}, and cloister forwards a complete result only`,
    );
  }
  const problems = callToolResultProblems({ ...result, resultType: "complete" });
  if (problems.length > 0) {
    throw new JsonRpcInvocationError(-32603, `upstream's tools/call result is not one MCP defines: ${problems.join("; ")}`);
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
  const problems = callToolResultProblems({ ...result, resultType: result.resultType ?? "complete" });
  if (problems.length > 0) {
    throw new JsonRpcInvocationError(-32603, `the tool's result is not one MCP defines: ${problems.join("; ")}`);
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

/** The most of an upstream's own words a refusal passes on, in code points. */
export const MAX_UPSTREAM_TEXT = 2000;

/**
 * `text`, cut to `MAX_UPSTREAM_TEXT` code points and marked so when it is
 * longer. An upstream's own sentence is usually the remedy ("start with
 * --path", "run init"), so a refusal passes it on, bounded, so a runaway
 * upstream cannot fill a response. Cut by code point, so no character is
 * split.
 */
export function boundedUpstreamText(text: string): string {
  const points = Array.from(text);
  return points.length > MAX_UPSTREAM_TEXT ? `${points.slice(0, MAX_UPSTREAM_TEXT).join("")}… (truncated)` : text;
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

/** Each way `result` is not MCP's `CallToolResult`, one line each. */
function callToolResultProblems(result: unknown): string[] {
  const parsed = callToolResultSchema().safeParse(result);
  if (parsed.success) return [];
  return parsed.error.issues.map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "result"}: ${issue.message}`);
}

let callToolResult: z.ZodType | undefined;

/**
 * MCP's `CallToolResult`, read from MCP's own schema for the revision the edge
 * speaks (vendored from the ley-line-open release cloister pins,
 * `gen/vendor-llo-spec.mjs`), and built on first use, so a request that calls
 * no tool does not pay for it.
 */
function callToolResultSchema(): z.ZodType {
  callToolResult ??= z.fromJSONSchema({
    $schema: mcpSchema.$schema,
    $defs: mcpSchema.$defs,
    $ref: "#/$defs/CallToolResult",
  } as Parameters<typeof z.fromJSONSchema>[0]);
  return callToolResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
