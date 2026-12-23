/**
 * leyline-net ToolBackend — wires the capnp codec into the cloister↔companion
 * IPC seam.
 *
 * Per ADR-0005 + its 2026-04-30 amendment: the cloister↔companion hop is
 * IPC over loopback HTTP, NOT full leyline-net wire. The HTTP body is a
 * plain capnp `ToolCall` going out, plain capnp `ToolResult` coming back.
 * No Manifest envelope, no AEAD, no signing — those guarantees live at
 * cloister-companion's egress face (companion↔backend), where bytes
 * actually traverse a network.
 *
 * The call is the one `udsForward` makes (`callThroughCompanion`,
 * `companion.ts`): the arguments as canonical JSON in a `ToolCall`, and the
 * value of the `ToolResult` the companion answers with surfaced to the MCP
 * edge. What this kind hands it is the `upstreamId` the backend declares,
 * which names the upstream the companion forwards to, and the companion URL
 * a Cloudflare deployment names, `env[companionUrlBinding]`; under workerd
 * the `COMPANION` binding is used first (ADR-0075 §13).
 */

import type { Env, McpTool } from "../../types.ts";
import { INTERNAL_ERROR, JsonRpcInvocationError, type CallToolResult, type ToolBackend } from "../../backends.ts";
import type { LeylineNetBackend } from "../types.ts";
import { DeclaredTools } from "../spec.ts";
import { callThroughCompanion, companionSender, companionUnconfigured } from "./companion.ts";
import { bindingText } from "../../core-env.ts";

type FetchFn = typeof fetch;

export class LeylineNetToolBackend implements ToolBackend {
  private readonly spec: LeylineNetBackend;
  private readonly handlesPrefix: string;
  private readonly fetchImpl: FetchFn;
  private readonly declared: DeclaredTools;

  constructor(
    spec: LeylineNetBackend,
    handlesPrefix: string,
    fetchImpl: FetchFn = (input, init) => fetch(input, init),
  ) {
    this.spec = spec;
    this.handlesPrefix = handlesPrefix;
    this.fetchImpl = fetchImpl;
    this.declared = new DeclaredTools(spec.tools);
  }

  tools(): McpTool[] { return this.declared.list; }

  handles(toolName: string): boolean { return this.declared.handles(toolName); }

  async invoke(
    toolName: string,
    args: Record<string, unknown>,
    env: Env,
  ): Promise<CallToolResult> {
    const send = companionSender(env, bindingText(env, this.spec.companionUrlBinding), this.fetchImpl);
    if (!send) {
      throw new JsonRpcInvocationError(
        INTERNAL_ERROR,
        `manifest: ${companionUnconfigured(this.spec.companionUrlBinding)} — cannot route ${this.handlesPrefix || toolName}* calls`,
      );
    }
    return callThroughCompanion(send, { upstreamId: this.spec.upstreamId, toolName, args });
  }
}
