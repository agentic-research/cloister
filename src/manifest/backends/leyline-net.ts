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
import { JsonRpcInvocationError, type ToolBackend } from "../../backends.ts";
import type { LeylineNetBackend } from "../types.ts";
import { toolsFromSpecs } from "../spec.ts";
import { callThroughCompanion, companionSender, companionUnconfigured } from "./companion.ts";
import { bindingText } from "../../core-env.ts";

type FetchFn = typeof fetch;

export class LeylineNetToolBackend implements ToolBackend {
  private readonly spec: LeylineNetBackend;
  private readonly handlesPrefix: string;
  private readonly fetchImpl: FetchFn;
  private readonly toolList: McpTool[];
  private readonly toolNames: Set<string>;

  constructor(
    spec: LeylineNetBackend,
    handlesPrefix: string,
    fetchImpl: FetchFn = (input, init) => fetch(input, init),
  ) {
    this.spec = spec;
    this.handlesPrefix = handlesPrefix;
    this.fetchImpl = fetchImpl;
    this.toolList = toolsFromSpecs(spec.tools);
    this.toolNames = new Set(this.toolList.map(t => t.name));
  }

  tools(): McpTool[] { return this.toolList; }

  /** Empty prefix → exact-match; non-empty → prefix-match. */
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
    const send = companionSender(env, bindingText(env, this.spec.companionUrlBinding), this.fetchImpl);
    if (!send) {
      throw new JsonRpcInvocationError(
        -32603,
        `manifest: ${companionUnconfigured(this.spec.companionUrlBinding)} — cannot route ${this.handlesPrefix || toolName}* calls`,
      );
    }
    return callThroughCompanion(send, { upstreamId: this.spec.upstreamId, toolName, args });
  }
}
