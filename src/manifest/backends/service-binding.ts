/**
 * Generic service-binding ToolBackend — for MCP tools whose upstream is
 * another workerd Worker exposed via a Fetcher binding.
 *
 * Same wire shape as McpProxyToolBackend (POST tools/call JSON-RPC, unwrap
 * MCP content), but the upstream is a workerd `Fetcher`, so the call goes
 * through the service-binding RPC path with no network hop. The request is
 * addressed to `/mcp` at the binding (`addressed`): workerd sends its URL's
 * authority as its `Host`, so it names the authority the gateway's host dials
 * the binding at, `localhost` for a Worker in the same workerd (ADR-0075 §18).
 */

import type { Env, JsonRpcResponse, McpTool } from "../../types.ts";
import { addressed, bindingEndpoint } from "../../core-env.ts";
import { JsonRpcInvocationError, type ToolBackend } from "../../backends.ts";
import type { ServiceBindingBackend } from "../types.ts";
import { toolsFromSpecs } from "../spec.ts";

interface UpstreamMcpResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

export class ServiceBindingToolBackend implements ToolBackend {
  private readonly spec: ServiceBindingBackend;

  private readonly handlesPrefix: string;

  private readonly toolList: McpTool[];

  private readonly toolNames: Set<string>;

  constructor(spec: ServiceBindingBackend, handlesPrefix: string) {
    this.spec = spec;
    this.handlesPrefix = handlesPrefix;
    this.toolList = toolsFromSpecs(spec.tools);
    this.toolNames = new Set(this.toolList.map(t => t.name));
  }

  tools(): McpTool[] { return this.toolList; }

  /**
   * Empty prefix → exact-match against advertised tool names.
   * Non-empty prefix → standard prefix match.
   */
  handles(toolName: string): boolean {
    return this.handlesPrefix === ""
      ? this.toolNames.has(toolName)
      : toolName.startsWith(this.handlesPrefix);
  }

  async invoke(
    toolName: string,
    args: Record<string, unknown>,
    env: Env,
  ): Promise<unknown> {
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

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const snippet = body.length > 200 ? body.slice(0, 200) + "…" : body;
      throw new JsonRpcInvocationError(
        -32603,
        snippet ? `upstream returned HTTP ${res.status}: ${snippet}` : `upstream returned HTTP ${res.status}`,
      );
    }

    let body: JsonRpcResponse;
    try {
      body = (await res.json()) as JsonRpcResponse;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new JsonRpcInvocationError(-32603, `upstream response not JSON: ${msg}`);
    }

    if (body.error) {
      throw new JsonRpcInvocationError(body.error.code, body.error.message);
    }

    const result = body.result as UpstreamMcpResult | undefined;
    if (!result || !Array.isArray(result.content) || result.content.length === 0) {
      throw new JsonRpcInvocationError(-32603, "upstream returned no MCP content");
    }

    const text = result.content[0]!.text ?? "";
    try {
      return text === "" ? null : JSON.parse(text);
    } catch {
      return text;
    }
  }
}
