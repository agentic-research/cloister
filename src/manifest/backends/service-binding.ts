/**
 * Generic service-binding ToolBackend — for MCP tools whose upstream is
 * another workerd Worker exposed via a Fetcher binding.
 *
 * Same wire shape as McpProxyToolBackend (POST tools/call JSON-RPC, and the
 * upstream's result forwarded whole, `upstreamToolResult`), but the upstream
 * is a workerd `Fetcher`, so the call goes
 * through the service-binding RPC path with no network hop. The request is
 * addressed to `/mcp` at the binding (`addressed`): workerd sends its URL's
 * authority as its `Host`, so it names the authority the gateway's host dials
 * the binding at, `localhost` for a Worker in the same workerd (ADR-0075 §18).
 */

import type { Env, JsonRpcResponse, McpTool } from "../../types.ts";
import { addressed, bindingEndpoint } from "../../core-env.ts";
import {
  JsonRpcInvocationError,
  upstreamHttpRefusal,
  upstreamRpcRefusal,
  upstreamToolResult,
  type CallToolResult,
  type ToolBackend,
} from "../../backends.ts";
import type { ServiceBindingBackend } from "../types.ts";
import { DeclaredTools } from "../spec.ts";

export class ServiceBindingToolBackend implements ToolBackend {
  private readonly spec: ServiceBindingBackend;

  private readonly declared: DeclaredTools;

  constructor(spec: ServiceBindingBackend) {
    this.spec = spec;
    this.declared = new DeclaredTools(spec.tools);
  }

  tools(): McpTool[] { return this.declared.list; }

  handles(toolName: string): boolean { return this.declared.handles(toolName); }

  async invoke(
    toolName: string,
    args: Record<string, unknown>,
    env: Env,
  ): Promise<CallToolResult> {
    const fetcher = bindingEndpoint(env, this.spec.binding);
    if (!fetcher) {
      throw new JsonRpcInvocationError(
        -32603,
        `manifest: env has no service bound as "${this.spec.binding}"`,
      );
    }

    const innerReq = {
      jsonrpc: "2.0" as const,
      id: 0,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    };

    const res = await fetcher.fetch(new Request(addressed(env, this.spec.binding, "/mcp"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(innerReq),
    }));

    if (!res.ok) throw await upstreamHttpRefusal("upstream", res);

    let body: JsonRpcResponse;
    try {
      body = (await res.json()) as JsonRpcResponse;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new JsonRpcInvocationError(-32603, `upstream response not JSON: ${msg}`);
    }

    if (body.error !== undefined) throw upstreamRpcRefusal("upstream", body.error);

    return upstreamToolResult(body.result);
  }
}
