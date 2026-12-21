/**
 * Generic Durable-Object-backed ToolBackend, parameterized by spec.
 *
 * Spec fields (from manifest/cloister.capnp):
 *   - `binding`  — name of the DurableObjectNamespace binding
 *   - `keyArg`   — name of the tool argument used to derive the DO instance
 *                  (e.g. "repo", "session_id")
 *   - `tools`    — full McpTool list this backend advertises
 *
 * Dispatch: forward the JSON-RPC inner call to the DO; unwrap result;
 * convert errors to JsonRpcInvocationError.
 *
 * Tool prefix matching uses the manifest's `handlesPrefix` (set at
 * construction by the runtime registry).
 */

import type { Env, JsonRpcRequest, JsonRpcResponse, McpTool } from "../../types.ts";
import { bindingNamed } from "../../core-env.ts";
import { JsonRpcInvocationError, type ToolBackend } from "../../backends.ts";
import type { DoBackend } from "../types.ts";
import { toolsFromSpecs } from "../spec.ts";

export class DurableObjectToolBackend implements ToolBackend {
  private readonly spec: DoBackend;

  private readonly handlesPrefix: string;

  private readonly toolList: McpTool[];

  private readonly toolNames: Set<string>;

  constructor(spec: DoBackend, handlesPrefix: string) {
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
    const ns = bindingNamed(env, this.spec.binding);
    if (!isNamespace(ns)) {
      throw new JsonRpcInvocationError(
        -32603,
        `manifest: env has no Durable Object namespace bound as "${this.spec.binding}"`,
      );
    }
    const key = String(args[this.spec.keyArg] ?? "");
    if (!key) {
      throw new JsonRpcInvocationError(
        -32602,
        `${this.spec.keyArg} is required for ${this.handlesPrefix}* tools`,
      );
    }

    const stub = ns.get(ns.idFromName(key));
    const innerReq: JsonRpcRequest = {
      jsonrpc: "2.0", method: toolName, params: args, id: 0,
    };
    const res = await stub.fetch(new Request("https://internal/", {
      method:  "POST",
      body:    JSON.stringify(innerReq),
      headers: { "Content-Type": "application/json" },
    }));
    const body = await res.json<JsonRpcResponse>();
    if (body.error) {
      throw new JsonRpcInvocationError(body.error.code, body.error.message);
    }
    return body.result;
  }
}

/** Whether `value` is a Durable Object namespace: what the backend calls `idFromName` and `get` on. */
function isNamespace(value: unknown): value is DurableObjectNamespace {
  return typeof value === "object" && value !== null &&
    typeof (value as { idFromName?: unknown }).idFromName === "function" &&
    typeof (value as { get?: unknown }).get === "function";
}
