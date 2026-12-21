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
import { JsonRpcInvocationError, toolTextValue } from "../../backends.ts";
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

const TEXT_DECODER = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });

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
 * Makes `call` through `send` and returns the value the edge writes back.
 *
 * The request carries a capnp `ToolCall` whose `argumentsJson` is the
 * arguments' canonical JSON, and the companion answers with a capnp
 * `ToolResult` (ADR-0005, amended 2026-04-30). A result of one text is that
 * text's value (`toolTextValue`), as every backend kind returns one; any other
 * is its content, each item's bytes written in base64, so the edge's JSON
 * keeps them.
 *
 * A failure is a `JsonRpcInvocationError`: -32603 when the companion cannot be
 * reached, refuses the request, or answers with no `ToolResult`, and -32000,
 * with the upstream's own message, when the result is an error.
 */
export async function callThroughCompanion(send: CompanionSend, call: CompanionCall): Promise<unknown> {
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

  if (result.isError) {
    throw new JsonRpcInvocationError(-32000, errorMessageFromContent(result.content, call.toolName));
  }

  const [first] = result.content;
  if (result.content.length === 1 && first?.kind === "text") return toolTextValue(first.text);
  return result.content.map(contentToJsonShape);
}

/**
 * An error result's message: the first text item's, the `error` of the JSON
 * object it holds when it holds one, else the text itself; a generic one when
 * no item is text.
 */
function errorMessageFromContent(content: readonly Content[], toolName: string): string {
  for (const c of content) {
    if (c.kind === "text") {
      const parsed = tryJsonParse(c.text);
      if (parsed && typeof parsed === "object" && "error" in (parsed as object)) {
        return String((parsed as { error: unknown }).error);
      }
      return c.text;
    }
  }
  return `tool ${toolName} failed`;
}

function tryJsonParse(s: string): unknown {
  try { return JSON.parse(s); } catch { return undefined; }
}

function contentToJsonShape(c: Content): unknown {
  switch (c.kind) {
    case "text":     return { type: "text", text: c.text };
    case "binary":   return { type: "image", data: base64Encode(c.binary.data), mimeType: c.binary.mimeType };
    case "resource": return { type: "resource", text: TEXT_DECODER.decode(c.resource), bytes: base64Encode(c.resource) };
  }
}
