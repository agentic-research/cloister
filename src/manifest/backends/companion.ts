/**
 * The gateway's way to the companion (ADR-0005), for the two backend kinds
 * that reach a tool through it, `udsForward` and `leylineNet`: the connection,
 * resolved once (`companionSender`), and the one call both make through it
 * (`callThroughCompanion`). The two differ only in what they hand these: the
 * companion URL a Cloudflare deployment names (below), the `upstreamId` a call
 * is tagged with, and the headers that ask the companion for a socket.
 *
 * One name per connection (ADR-0075 §13). The gateway reads its connection to
 * the companion as `COMPANION`, the env row cluster.toml binds to that
 * connection on cloister-router, and the config `cloister cluster generate`
 * renders for the gateway's host binds the same name as a service binding,
 * generated from that connection (ADR-0075 §14, ADR-0090 §2). workerd dials a service binding's address itself, so the
 * request is not subject to the Worker's `globalOutbound`. The Worker's own
 * `fetch()` is: config.capnp gives it `internet`, which allows public
 * addresses only, so a loopback URL is refused there
 * (`connect() blocked by restrictPeers()`).
 *
 * Cloudflare has no `external` services, so wrangler.toml declares no binding
 * and the gateway reaches the companion over HTTP through a URL var:
 * `COMPANION_URL` for `udsForward`, the backend's `companionUrlBinding` for
 * `leylineNet`. The binding wins when both are present, as `mcpProxy`'s
 * `serviceBinding` wins over its `urlBinding`.
 */

import type { Env } from "../../types.ts";
import { addressed } from "../../core-env.ts";
import { JsonRpcInvocationError, type CallToolResult } from "../../backends.ts";
import { canonical, type CanonicalValue } from "../../storage/canonical.ts";
import { base64Encode } from "../../wire/base64.ts";
import { encodeToolCall } from "../../wire/tool-call.ts";
import { decodeToolResult, type Content, type ToolResult } from "../../wire/tool-result.ts";

/** The env row, and the binding, that names the gateway's connection to the companion. */
export const COMPANION_BINDING = "COMPANION";

/**
 * The path a request through the binding is sent to: the one a declared
 * companion URL ends in (`COMPANION_URL` in wrangler.toml), so the companion
 * sees the same request line on both paths. workerd routes the request by the
 * binding and sends its URL's authority as its `Host`, so the URL names the
 * authority the gateway's host dials the companion at (`addressed`,
 * ADR-0075 §18).
 */
const BINDING_REQUEST_PATH = "/mcp";

/** Sends one request to the companion. */
export type CompanionSend = (init: RequestInit) => Promise<Response>;

/**
 * How to reach the companion from `env`: the `COMPANION` binding when it is a
 * Fetcher, else `url`, the companion URL the calling backend read. Null when
 * neither is configured.
 */
export function companionSender(
  env: Env,
  url: string | undefined,
  fetchImpl: typeof fetch,
): CompanionSend | null {
  const binding = env.COMPANION;
  if (binding && typeof binding.fetch === "function") {
    const at = addressed(env, COMPANION_BINDING, BINDING_REQUEST_PATH);
    return (init) => binding.fetch(new Request(at, init));
  }
  if (url === undefined) return null;
  return (init) => fetchImpl(url, init);
}

/** The error a backend raises when `companionSender` found nothing to send through. */
export function companionUnconfigured(urlBinding: string): string {
  return `neither the ${COMPANION_BINDING} binding nor ${urlBinding} is configured`;
}

/** The content type of a request whose body is a capnp `ToolCall`. */
const TOOL_CALL_CONTENT_TYPE = "application/x-capnp; type=ToolCall";

/** How much of a refusing companion's body its refusal passes on. */
const REFUSAL_SNIPPET_CHARS = 200;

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
 * A failure of the call itself is a `JsonRpcInvocationError` -32603: the
 * companion cannot be reached, refuses the request, or answers with no
 * `ToolResult`, or with an item MCP does not define.
 */
export async function callThroughCompanion(send: CompanionSend, call: CompanionCall): Promise<CallToolResult> {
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
    throw new JsonRpcInvocationError(-32603, `companion unreachable: ${msg}`);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const snippet = body.length > REFUSAL_SNIPPET_CHARS ? body.slice(0, REFUSAL_SNIPPET_CHARS) + "…" : body;
    throw new JsonRpcInvocationError(
      -32603,
      snippet ? `companion HTTP ${res.status}: ${snippet}` : `companion HTTP ${res.status}`,
    );
  }

  let respBytes: Uint8Array;
  try {
    respBytes = new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new JsonRpcInvocationError(-32603, `companion returned non-binary body: ${msg}`);
  }

  let result: ToolResult;
  try {
    result = decodeToolResult(respBytes);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new JsonRpcInvocationError(-32603, `companion response not valid capnp ToolResult: ${msg}`);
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
    throw new JsonRpcInvocationError(-32603, `companion's resource item is not the UTF-8 JSON of a resource's contents: ${msg}`);
  }
}
