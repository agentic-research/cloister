/**
 * The one call the gateway makes through a companion (ADR-0005), for the two
 * backend kinds that reach a tool through one, `udsForward` and `leylineNet`:
 * which companion a backend goes through (`companionOf`), and the call itself
 * (`callThroughCompanion`). The two kinds differ only in what they hand these:
 * the `upstreamId` a call is tagged with, and the headers that ask the
 * companion for a socket.
 *
 * A backend's declaration names its companion as an `mcpProxy` backend's names
 * its upstream (`boundUpstream`, `upstream.ts`), so the gateway's code knows no
 * companion by name (ADR-0005, amended 2026-12-27).
 */

import type { Env } from "../../types.ts";
import { INTERNAL_ERROR, JsonRpcInvocationError, upstreamHttpRefusal, type CallToolResult } from "../../backends.ts";
import { canonical, type CanonicalValue } from "../../storage/canonical.ts";
import { base64Encode } from "../../wire/base64.ts";
import { encodeToolCall } from "../../wire/tool-call.ts";
import { decodeToolResult, type Content, type ToolResult } from "../../wire/tool-result.ts";
import type { LeylineNetBackend, UdsForwardBackend } from "../types.ts";
import { boundUpstream, unboundUpstream, type Send } from "./upstream.ts";

/**
 * How to reach the companion `spec` names. When neither of its names is bound,
 * the refusal gives both; `cannot` says what could not be done.
 */
export function companionOf(env: Env, spec: UdsForwardBackend | LeylineNetBackend, fetchImpl: typeof fetch, cannot: string): Send {
  const send = boundUpstream(env, spec.companionBinding, spec.companionUrlBinding, fetchImpl);
  if (send !== null) return send;
  throw new JsonRpcInvocationError(
    INTERNAL_ERROR,
    `manifest: ${unboundUpstream(spec.companionBinding, spec.companionUrlBinding)} — cannot ${cannot}`,
  );
}

/** The content type of a request whose body is a capnp `ToolCall`. */
const TOOL_CALL_CONTENT_TYPE = "application/x-capnp; type=ToolCall";

/** Reads a resource item's bytes, which are UTF-8 JSON: invalid UTF-8 is refused, not replaced. */
const RESOURCE_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

/** One tool call made through the companion. */
export interface CompanionCall {
  /** The `ToolCall`'s `upstreamId`, the upstream as the companion names it. */
  readonly upstreamId: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  /** Headers besides the content type, which the companion reads to route the call. */
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Makes `call` through `send` and returns the tool's result.
 *
 * The request carries a capnp `ToolCall` whose `argumentsJson` is the
 * arguments' canonical JSON, and the companion answers with a capnp
 * `ToolResult` (ADR-0005, amended 2026-04-30), which mirrors MCP's
 * `CallToolResult`: each item is the MCP content block it stands for
 * (`contentBlock`), and `isError` is the tool's own failure, which MCP has the
 * model read, so it is passed on as the upstream set it.
 *
 * A failure of the call itself is a `JsonRpcInvocationError` whose code is
 * `INTERNAL_ERROR`: the companion cannot be reached, refuses the request, or
 * answers with no `ToolResult`, or with an item MCP does not define.
 */
export async function callThroughCompanion(send: Send, call: CompanionCall): Promise<CallToolResult> {
  // canonical() refuses a value JSON cannot carry: a function, a symbol, NaN
  // or Infinity.
  const requestBytes = encodeToolCall({
    upstreamId:    call.upstreamId,
    toolName:      call.toolName,
    argumentsJson: canonical(call.args as CanonicalValue),
  });

  // The body is a ToolCall whatever the call's headers say: `set` replaces a
  // header of the name in any case.
  const headers = new Headers(call.headers);
  headers.set("Content-Type", TOOL_CALL_CONTENT_TYPE);

  let res: Response;
  try {
    res = await send({ method: "POST", headers, body: requestBytes });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `companion unreachable: ${msg}`);
  }

  if (!res.ok) throw await upstreamHttpRefusal("companion", res);

  let respBytes: Uint8Array;
  try {
    respBytes = new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `companion returned non-binary body: ${msg}`);
  }

  let result: ToolResult;
  try {
    result = decodeToolResult(respBytes);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `companion response not valid capnp ToolResult: ${msg}`);
  }

  return {
    content: result.content.map(contentBlock),
    ...(result.isError ? { isError: true } : {}),
  };
}

/**
 * The MCP content block a `ToolResult` item stands for (wire/cloister.capnp):
 * a text is a text, a binary item an image, its data in base64, and a resource
 * item's bytes the UTF-8 JSON of an embedded resource's contents, its `uri`
 * and its `text` or `blob`.
 */
function contentBlock(c: Content): unknown {
  switch (c.kind) {
    case "text":     return { type: "text", text: c.text };
    case "binary":   return { type: "image", data: base64Encode(c.binary.data), mimeType: c.binary.mimeType };
    case "resource": return { type: "resource", resource: resourceContents(c.resource) };
  }
}

function resourceContents(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(RESOURCE_DECODER.decode(bytes));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `companion's resource item is not the UTF-8 JSON of a resource's contents: ${msg}`);
  }
}
