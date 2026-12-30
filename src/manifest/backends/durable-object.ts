/**
 * Generic Durable-Object-backed ToolBackend, parameterized by spec.
 *
 * Spec fields (`DoBackend`, manifest/cluster.capnp):
 *   - `binding`  — name of the DurableObjectNamespace binding
 *   - `keyArg`   — name of the tool argument used to derive the DO instance
 *                  (e.g. "repo", "session_id")
 *   - `tools`    — full McpTool list this backend advertises
 *
 * Dispatch: the call is MCP's `tools/call`, sent to the Durable Object the
 * key argument names, and its answer is read as every backend reads an MCP
 * upstream's (`upstreamToolCall`): the object's JSON-RPC error is its refusal
 * of the call, and its result, with `isError` where the tool failed, is
 * forwarded whole (ADR-0015, amended 2026-12-22).
 *
 * Which calls are its own is the rule of every backend whose tools are
 * declared (`DeclaredTools`, src/manifest/spec.ts): the tools it declares.
 */

import type { Env, McpTool } from "../../types.ts";
import { bindingNamed } from "../../core-env.ts";
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  JsonRpcInvocationError,
  type CallToolResult,
  type ToolBackend,
} from "../../backends.ts";
import { upstreamToolCall } from "../../mcp-client.ts";
import type { DoBackend } from "../types.ts";
import { DeclaredTools } from "../spec.ts";

/**
 * The URL a call to a Durable Object is made at. A stub delivers a request to
 * its object whatever the URL names, so it names no host: `.invalid` is
 * reserved for a name that resolves nowhere (RFC 2606 §2).
 */
const DURABLE_OBJECT_URL = "https://durable-object.invalid/";

export class DurableObjectToolBackend implements ToolBackend {
  private readonly spec: DoBackend;

  private readonly declared: DeclaredTools;

  constructor(spec: DoBackend) {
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
    const ns = bindingNamed(env, this.spec.binding);
    if (!isNamespace(ns)) {
      throw new JsonRpcInvocationError(
        INTERNAL_ERROR,
        `manifest: env has no Durable Object namespace bound as "${this.spec.binding}"`,
      );
    }
    // The key names the object the call goes to, so a call that names none is
    // refused here, by the argument's name, as the tool's schema refuses it.
    const key = args[this.spec.keyArg];
    if (typeof key !== "string" || key === "") {
      throw new JsonRpcInvocationError(
        INVALID_PARAMS,
        `${toolName}: invalid arguments: ${this.spec.keyArg}: a non-empty string is required, which names the Durable Object the call goes to`,
      );
    }
    return upstreamToolCall(this.spec.binding, ns.get(ns.idFromName(key)), DURABLE_OBJECT_URL, toolName, args);
  }
}

/** Whether `value` is a Durable Object namespace: what the backend calls `idFromName` and `get` on. */
function isNamespace(value: unknown): value is DurableObjectNamespace {
  return typeof value === "object" && value !== null &&
    typeof (value as { idFromName?: unknown }).idFromName === "function" &&
    typeof (value as { get?: unknown }).get === "function";
}
