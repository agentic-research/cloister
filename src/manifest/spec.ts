/**
 * Helpers for converting spec types from the manifest into runtime types.
 *
 * The manifest carries `inputSchemaJson` as a string (capnp doesn't model
 * JSON Schema natively); the runtime needs `inputSchema` as a parsed
 * `McpTool['inputSchema']`. Convert once at startup.
 */

import type { McpTool } from "../types.ts";
import type { Backend, McpToolSpec } from "./types.ts";

export function toolFromSpec(spec: McpToolSpec): McpTool {
  let inputSchema: McpTool["inputSchema"];
  try {
    inputSchema = JSON.parse(spec.inputSchemaJson) as McpTool["inputSchema"];
  } catch (e) {
    throw new Error(
      `manifest: tool "${spec.name}" has invalid inputSchemaJson: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
  return {
    name:        spec.name,
    description: spec.description,
    inputSchema,
  };
}

export function toolsFromSpecs(specs: readonly McpToolSpec[]): McpTool[] {
  return specs.map(toolFromSpec);
}

/**
 * The tools a backend declares, whatever its kind: each kind holds them as
 * `tools`. The manifest's checks read them (`src/manifest/check.ts`), and so
 * do the documents that list what the gateway serves (`src/routes/well-known.ts`,
 * `src/routes/well-known-identity.ts`). A kind the gateway's types add fails
 * to compile here until it is read, so no reader lists none of its tools.
 */
export function backendTools(backend: Backend): readonly McpToolSpec[] {
  const k = backend.kind;
  if ("durableObject"  in k) return k.durableObject.tools;
  if ("mcpProxy"       in k) return k.mcpProxy.tools;
  if ("serviceBinding" in k) return k.serviceBinding.tools;
  if ("udsForward"     in k) return k.udsForward.tools;
  if ("leylineNet"     in k) return k.leylineNet.tools;
  const unread: never = k;
  throw new TypeError(`manifest: backend "${backend.name}" has no kind the gateway reads: ${JSON.stringify(unread)}`);
}

/**
 * The tools a backend declares, and which calls are its own: a call of a tool
 * it declares, and no other. The backend kinds whose tools are all declared in
 * the manifest hold theirs here (`durableObject`, `serviceBinding`,
 * `leylineNet`, `udsForward`). A backend's prefix names its tools, since each
 * starts with it (`src/manifest/check.ts`), and claims no name it does not
 * declare: `tools/list` advertises the declared tools alone, so a call of
 * another is of a tool the client was never offered, which the edge refuses as
 * unknown (ADR-0002, amended 2026-12-22). `mcpProxy` also reads its upstream's
 * tools and its claims, so it decides for itself.
 */
export class DeclaredTools {
  /** The tools, as `tools/list` advertises them. */
  readonly list: McpTool[];

  private readonly names: ReadonlySet<string>;

  constructor(specs: readonly McpToolSpec[]) {
    this.list = toolsFromSpecs(specs);
    this.names = new Set(this.list.map(t => t.name));
  }

  /** Whether a call of `toolName` is the backend's. */
  handles(toolName: string): boolean {
    return this.names.has(toolName);
  }
}
