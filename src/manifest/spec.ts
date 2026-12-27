/**
 * Helpers for converting spec types from the manifest into runtime types.
 *
 * The manifest carries `inputSchemaJson` as a string (capnp doesn't model
 * JSON Schema natively); the runtime needs `inputSchema` as a parsed
 * `McpTool['inputSchema']`. Convert once at startup.
 */

import type { McpTool } from "../types.ts";
import type { Backend, HttpForwardBackend, McpToolSpec } from "./types.ts";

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

/**
 * How an `mcpProxy` backend names the tools its upstream lists, and which
 * calls are its own (ADR-0006, amended 2026-12-23).
 *
 * A call is sent upstream with the backend's `stripPrefix` removed, so a tool
 * the upstream lists as `u` is listed as `stripPrefix + u`: the name a call of
 * it is sent back by, and one no other tool of the upstream is listed under.
 * The tools the backend lists are the ones it claims: those its `claims` names,
 * or, with none, each whose name it lists starts with its prefix, as every
 * name a backend lists does (`src/manifest/check.ts`).
 *
 * A call is the backend's when it names a tool the backend declares, or one it
 * lists when its upstream lists it, whether or not the upstream has yet: a
 * call can reach a gateway that has not asked the upstream for its tools, and
 * the upstream answers a name it does not serve.
 */
export class ProxyToolNames {
  private readonly prefix: string;
  private readonly strip: string;
  private readonly claimed: ReadonlySet<string>;
  private readonly declared: ReadonlySet<string>;
  private readonly dynamic: boolean;

  constructor(handlesPrefix: string, spec: HttpForwardBackend) {
    this.prefix   = handlesPrefix;
    this.strip    = spec.stripPrefix ?? "";
    this.claimed  = new Set(spec.claims ?? []);
    this.declared = new Set(spec.tools.map(t => t.name));
    this.dynamic  = spec.dynamicTools === true;
  }

  /** Whether the backend lists the tool its upstream lists as `upstreamName`. */
  claims(upstreamName: string): boolean {
    if (this.claimed.size > 0) return this.claimed.has(upstreamName);
    return this.listed(upstreamName).startsWith(this.prefix);
  }

  /** The name the backend lists the tool its upstream lists as `upstreamName` under. */
  listed(upstreamName: string): string {
    return this.strip + upstreamName;
  }

  /** The name a call of `name` is sent upstream by: `name`, its `stripPrefix` removed. */
  upstreamName(name: string): string {
    return name.startsWith(this.strip) ? name.slice(this.strip.length) : name;
  }

  /** Whether a call of `name` is the backend's. */
  handles(name: string): boolean {
    if (this.declared.has(name)) return true;
    return this.dynamic && name.startsWith(this.strip) && this.claims(this.upstreamName(name));
  }

  /**
   * The names the backend can list: those it declares, those its claims are
   * listed under, and, with no claims, every name under both its prefix and
   * its `stripPrefix`, which is every name under the longer of the two when
   * one begins the other, and no name when neither does.
   */
  listable(): ListableNames {
    if (!this.dynamic) return { names: this.declared };
    if (this.claimed.size > 0) {
      return { names: new Set([...this.declared, ...[...this.claimed].map(c => this.listed(c))]) };
    }
    if (this.strip.startsWith(this.prefix)) return { names: this.declared, under: this.strip };
    if (this.prefix.startsWith(this.strip)) return { names: this.declared, under: this.prefix };
    return { names: this.declared };
  }
}

/**
 * The names a backend can list, whatever its upstream lists (ADR-0006, amended
 * 2026-12-23): each of `names`, and every name under `under`, when there is
 * one. The declaration's check refuses two backends whose names meet, so a
 * name is one backend's: `tools/list` lists one tool under it, and a call of
 * it reaches that tool.
 */
export interface ListableNames {
  readonly names: ReadonlySet<string>;
  readonly under?: string;
}

/** Whether `name` is one of `names`. */
export function canList(names: ListableNames, name: string): boolean {
  return names.names.has(name) || (names.under !== undefined && name.startsWith(names.under));
}

/**
 * The tool the edge runs itself for a call its lease gate admits, whichever
 * backend declares it, and attests with the bead it writes
 * (src/routes/bead-create-orchestrator.ts).
 */
export const ORCHESTRATED_TOOL = "bead_create";

/** The names `backend` can list, whatever its kind. */
export function listableNames(backend: Backend): ListableNames {
  if ("mcpProxy" in backend.kind) {
    return new ProxyToolNames(backend.handlesPrefix, backend.kind.mcpProxy).listable();
  }
  return { names: new Set(backendTools(backend).map(t => t.name)) };
}
