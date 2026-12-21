/**
 * Helpers for converting spec types from the manifest into runtime types.
 *
 * The manifest carries `inputSchemaJson` as a string (capnp doesn't model
 * JSON Schema natively); the runtime needs `inputSchema` as a parsed
 * `McpTool['inputSchema']`. Convert once at startup.
 */

import type { McpTool } from "../types.ts";
import type { McpToolSpec } from "./types.ts";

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
 * The tools a backend declares, and which calls are its own: with no prefix,
 * a call of a tool it declares; with one, a call of any name that starts with
 * it. The backend kinds whose tools are all declared in the manifest hold
 * theirs here (`durableObject`, `serviceBinding`, `leylineNet`, `udsForward`).
 * `mcpProxy` also reads its upstream's tools and its claims, so it decides for
 * itself.
 */
export class DeclaredTools {
  /** The tools, as `tools/list` advertises them. */
  readonly list: McpTool[];

  private readonly names: ReadonlySet<string>;

  private readonly prefix: string;

  constructor(specs: readonly McpToolSpec[], prefix: string) {
    this.list = toolsFromSpecs(specs);
    this.names = new Set(this.list.map(t => t.name));
    this.prefix = prefix;
  }

  /** Whether a call of `toolName` is the backend's. */
  handles(toolName: string): boolean {
    return this.prefix === "" ? this.names.has(toolName) : toolName.startsWith(this.prefix);
  }
}
