/**
 * UDS-forwarding ToolBackend.
 *
 * Reaches the Unix-domain socket a request names. A Worker's JavaScript
 * cannot dial one directly — the runtime exposes HTTP fetch, service
 * bindings, DO RPC, and outbound TCP via `connect()`, but not `AF_UNIX`.
 * workerd itself dials a socket its config fixes, through an external
 * service whose address is `unix:<path>`; that is how the gateway reaches
 * the sockets its connections name (ADR-0075 §14), and such a binding
 * reaches that one socket. For a path chosen per request, per ADR-0005 (and
 * its 2026-04-30 amendment), the **cloister-companion** sidecar is the IPC
 * seam: cloister POSTs a capnp ToolCall over HTTP to companion, and
 * companion — a process with full kernel access — opens the actual UDS,
 * proxies the bytes, and returns the capnp ToolResult.
 *
 * The call is the one `LeylineNetToolBackend` makes (`callThroughCompanion`,
 * `companion.ts`), through the `COMPANION` binding under workerd and
 * `env.COMPANION_URL` on Cloudflare. What this kind hands it:
 *
 *   - an `upstreamId` that is the backend's tool-name prefix (or the tool's
 *     name when the prefix is empty); companion uses it as an opaque routing
 *     tag for logs;
 *   - two headers that tell companion this is a UDS transport rather than
 *     the default network-bound leyline-net path:
 *         X-Cloister-Transport: uds
 *         X-Cloister-Socket-Path: <socketPath>
 *     Companion routes by these headers to a local `connect("AF_UNIX",
 *     socketPath)` and forwards the ToolCall bytes to the backend.
 *
 * Companion ↔ UDS-backend bytes are **plain capnp** today (see
 * `docs/deployment/cluster-in-a-pod.md`: "capnp ToolCall over a Unix
 * Domain Socket, plain (no AEAD)"). Intra-pod UDS is inside the trust
 * boundary; AEAD on a same-host loopback hop within an apko image is
 * ceremony, not security. The full leyline-net wire (signed manifests +
 * AEAD) lives at companion↔off-platform-backend, where bytes actually
 * traverse a network.
 *
 * Why we don't need a `companionUrlBinding` field on the schema: the
 * cluster's companion endpoint is a singleton — one companion per
 * cloister-router. Reusing the well-known `COMPANION_URL` env binding
 * keeps the manifest's `UdsForwardBackend` shape unchanged (no schema
 * evolution needed) and matches how operators configure the leyline-net
 * path.
 */

import type { Env, McpTool } from "../../types.ts";
import { JsonRpcInvocationError, type ToolBackend } from "../../backends.ts";
import type { UdsForwardBackend } from "../types.ts";
import { toolsFromSpecs } from "../spec.ts";
import { callThroughCompanion, companionSender, companionUnconfigured } from "./companion.ts";
import { boundText } from "../../core-env.ts";

type FetchFn = typeof fetch;

export class UdsForwardToolBackend implements ToolBackend {
  private readonly spec: UdsForwardBackend;

  private readonly handlesPrefix: string;

  private readonly fetchImpl: FetchFn;

  private readonly toolList: McpTool[];

  private readonly toolNames: Set<string>;

  constructor(
    spec: UdsForwardBackend,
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
    // COMPANION_URL: the companion's URL, the Cloudflare path's way to it, one
    // per cluster (see the file header). Under workerd the `COMPANION` binding
    // is used first (`companion.ts`, ADR-0075 §13).
    const send = companionSender(env, boundText(env.COMPANION_URL), this.fetchImpl);
    if (!send) {
      throw new JsonRpcInvocationError(
        -32603,
        `manifest: ${companionUnconfigured("COMPANION_URL")} — cannot route ${this.handlesPrefix || toolName}* calls to UDS socket "${this.spec.socketPath}"`,
      );
    }

    // upstreamId is an opaque routing tag for companion logs. Using the
    // handlesPrefix (or toolName for empty-prefix backends) keeps each
    // backend distinguishable without adding a new schema field.
    const upstreamId = this.handlesPrefix !== "" ? this.handlesPrefix.replace(/_$/, "") : toolName;

    return callThroughCompanion(send, {
      upstreamId,
      toolName,
      args,
      headers: {
        "X-Cloister-Transport":   "uds",
        "X-Cloister-Socket-Path": this.spec.socketPath,
      },
    });
  }
}
