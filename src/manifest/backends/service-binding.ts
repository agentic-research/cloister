/**
 * Generic service-binding ToolBackend — for MCP tools whose upstream is
 * another workerd Worker exposed via a Fetcher binding.
 *
 * Same wire shape as McpProxyToolBackend (POST tools/call JSON-RPC, and the
 * upstream's result forwarded whole), made and read as every backend makes a
 * `tools/call` (`upstreamToolCall`), but the upstream is a workerd `Fetcher`,
 * so the call goes through the service-binding RPC path with no network hop. The request is
 * addressed to `/mcp` at the binding (`addressed`): workerd sends its URL's
 * authority as its `Host`, so it names the authority the gateway's host dials
 * the binding at, `localhost` for a Worker in the same workerd (ADR-0075 §18).
 */

import type { Env, McpTool } from "../../types.ts";
import { addressed, bindingEndpoint } from "../../core-env.ts";
import {
  INTERNAL_ERROR,
  JsonRpcInvocationError,
  type CallToolResult,
  type ToolBackend,
} from "../../backends.ts";
import { upstreamToolCall } from "../../mcp-client.ts";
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
        INTERNAL_ERROR,
        `manifest: env has no service bound as "${this.spec.binding}"`,
      );
    }
    return upstreamToolCall("upstream", fetcher, addressed(env, this.spec.binding, "/mcp"), toolName, args);
  }
}
