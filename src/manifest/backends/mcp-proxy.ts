/**
 * Generic HTTP-forwarding ToolBackend, parameterized by spec.
 *
 * Spec fields (from manifest/cloister.capnp):
 *   - `urlBinding`      — name of the text-var binding holding the upstream URL
 *   - `serviceBinding`  — name of a workerd `Fetcher` Service binding that
 *                         resolves to this upstream. When non-empty AND the
 *                         env binding is a Fetcher, the runtime calls
 *                         `env[serviceBinding].fetch(...)` instead of
 *                         `fetch(env[urlBinding] + path)`. This is the
 *                         workerd-native shape (config.capnp `external =
 *                         (address = "...", http = ())` + a `service`
 *                         binding on the Worker); it sidesteps the
 *                         catch-all `internet` egress and keeps that ACL
 *                         tight (`["public"]`, no loopback). Empty / unset
 *                         falls back to the URL-var path. Per
 *                         cloister-b65a20.
 *   - `tools`           — Asserted catalog (overrides Derived on collision)
 *   - `dynamicTools`    — when true, fetch `tools/list` from upstream and
 *                         merge with Asserted (ADR-0006). Cached with 60s TTL.
 *   - `stripPrefix`     — removed from a tool's name before `tools/call` is
 *                         forwarded, so an upstream tool is listed with it
 *                         added (`ProxyToolNames`, src/manifest/spec.ts;
 *                         ADR-0006, amended 2026-12-23). Empty ⇒ neither.
 *   - `claims`          — the upstream tools the backend lists, by their
 *                         upstream names. Empty ⇒ each whose listed name
 *                         starts with the backend's prefix.
 *   - `requiresSession` — when true, perform MCP Streamable HTTP `initialize`
 *                         handshake on first contact and send the captured
 *                         `Mcp-Session-Id` on every subsequent request.
 *                         Required for mark3labs/mcp-go servers (mache, rsry)
 *                         which validate session-id format on every request.
 *   - `protocolMode`    — ADR-0015 Phase 2 / cloister-a35fdb. Per-upstream
 *                         protocol selector, one of the modes the schema's
 *                         `ProtocolMode` holds (amended 2026-12-23):
 *                           - "current" (the schema's default): legacy
 *                              2025-11-25 lifecycle. `initialize` +
 *                              (optional) sessions.
 *                           - "next":    sessionless (SEP-2575 + SEP-2567).
 *                              Per-request `MCP-Protocol-Version` header +
 *                              inline `_meta` block. No `initialize`. No
 *                              `Mcp-Session-Id`. Capability introspection
 *                              uses `server/discover`.
 *                           - "auto":    "next" first, and "current" for the
 *                              lifetime of the binding once the upstream
 *                              refuses `server/discover` or a call, unless
 *                              only a sessionless server gives the refusal
 *                              (`invoke`; amended 2026-12-26).
 *
 * Forwards `tools/call` JSON-RPC verbatim to the upstream MCP HTTP endpoint
 * (after stripping `stripPrefix` from the name), and the upstream's result
 * back whole, once MCP's schema holds it (`upstreamCallResult`): every
 * content block, `structuredContent`, and `isError`, which MCP has the model
 * read, so a tool's own failure reaches the caller as the tool wrote it. A
 * JSON-RPC error is the upstream's refusal of the call, and is passed on as one.
 *
 * On the sessionless revision a tool may ask its client for input before its
 * call can end (`InputRequiredResult`). The proxy tells the upstream what the
 * client of the call can be asked for, passes what the tool asks on, and the
 * client's answers back (ADR-0015, amended 2026-12-26).
 *
 * Fetch-injection pattern: tests pass a stub fetcher; production uses the
 * global `fetch` wrapped to preserve `this` binding under workerd. The
 * Service-binding code path resolves the upstream `Fetcher` from `env`
 * inside the request resolver — tests that drive the URL-var path
 * (leaving `serviceBinding` unset, or passing an `env` without a
 * matching Fetcher) keep their existing fetch-injection behavior.
 */

import { z } from "zod";

import { upstreamOrigins } from "../../wire/origin.ts";
import type { OriginSet } from "../../wire/origin.ts";
import type { Env, JsonRpcResponse, McpTool } from "../../types.ts";
import { addressed, bindingEndpoint, bindingText } from "../../core-env.ts";
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  JsonRpcInvocationError,
  META_CLIENT_CAPABILITIES_KEY,
  META_PROTOCOL_VERSION_KEY,
  answersInput,
  boundedQuote,
  definitionRefusal,
  httpRefusal,
  isRecord,
  missingCapabilityRefusal,
  missingClientCapability,
  upstreamBodyText,
  upstreamCallResult,
  upstreamHttpRefusal,
  upstreamRpcRefusal,
  type CallContext,
  type ClientInput,
  type ToolBackend,
  type ToolResult,
} from "../../backends.ts";
import {
  REQUEST_ID,
  messageHeaders,
  messageInit,
  methodNotFound,
  readAnswer,
  sendResponse,
  type ClientMessage,
  type ServerRequest,
  type UpstreamRecord,
} from "../../mcp-client.ts";
import { logEvent } from "../../obs/log.ts";
import type { HttpForwardBackend, ProtocolMode } from "../types.ts";
import { ProxyToolNames, toolsFromSpecs } from "../spec.ts";
import { ANONYMOUS_PEER, getRoots } from "../../routes/roots-state.ts";

type FetchFn = typeof fetch;

/**
 * What cloister reads of the result an upstream answers `initialize` with:
 * the protocol version it chose, which every revision's `InitializeResult`
 * requires. The other members (`capabilities`, `serverInfo`, and a field a
 * later revision adds) are the upstream's, and cloister reads none of them,
 * so they are not held here. MCP's vendored schema is the sessionless
 * revision's, which defines no `initialize`, so this is the one definition
 * the proxy states by hand.
 */
const InitializeResultSchema = z.looseObject({
  protocolVersion: z.string(),
});

/**
 * What the gateway does with each member of MCP's Tool that an upstream lists
 * (ADR-0006, amended 2026-12-23): writes it as listed, or withholds it, for
 * the reason beside it. A member MCP's Tool does not define is not written.
 * `test/manifest/mcp-proxy-dynamic.test.ts` holds the keys to the members the
 * vendored schema's Tool defines, so one a later schema adds fails the test
 * until it is one or the other.
 */
export const LISTED_TOOL_MEMBERS = {
  name:         "written",
  title:        "written",
  description:  "written",
  inputSchema:  "written",
  outputSchema: "written",
  // Hints of what the tool does (whether it only reads, whether it destroys),
  // which MCP says a client never makes a tool-use decision from when the
  // server is not one it trusts. A client that trusts the gateway would act
  // on the upstream's as if the gateway made them.
  annotations:  "withheld",
  // A client fetches an icon from where its `src` points, which MCP says
  // should be the server's domain or a trusted one, and the gateway is the
  // server the client sees.
  icons:        "withheld",
  // The upstream's own metadata, in the member where the gateway writes its own.
  _meta:        "withheld",
} as const satisfies Record<string, "written" | "withheld">;

/**
 * The tool the gateway lists for one entry of an upstream's `tools/list`
 * result: the members it writes (`LISTED_TOOL_MEMBERS`), as the entry lists
 * them, held to MCP's Tool definition, from the vendored schema; or why the
 * entry is left out, as `definitionRefusal` words it. A client reads a
 * listing whole, and one entry that is not MCP's can fail it, so an entry is
 * left out alone. One whose name is empty is left out too: a call is routed
 * by its tool's name.
 */
export function listedTool(entry: unknown): { tool: McpTool } | { refused: string } {
  const tool = isRecord(entry) ? writtenMembers(entry) : entry;
  const refusal = definitionRefusal("Tool", tool, "tool");
  if (refusal !== undefined) return { refused: refusal };
  const read = tool as McpTool;
  return read.name === "" ? { refused: "name: is empty" } : { tool: read };
}

/** The members of `entry` the gateway writes, each one the entry lists. */
function writtenMembers(entry: Record<string, unknown>): Record<string, unknown> {
  const written: Record<string, unknown> = {};
  for (const [member, kept] of Object.entries(LISTED_TOOL_MEMBERS)) {
    if (kept === "written" && Object.hasOwn(entry, member)) written[member] = entry[member];
  }
  return written;
}

/** The name an entry of a listing gives, when it is an object whose name is text. */
function entryName(entry: unknown): string | undefined {
  return isRecord(entry) && typeof entry.name === "string" ? entry.name : undefined;
}

/**
 * Per-request upstream transport. The runtime resolves one of these from
 * `env` at the start of each refresh/invoke; downstream code calls
 * `up.fetch(init)` and gets a Response regardless of whether bytes flow
 * through a workerd Service binding (`env[serviceBinding].fetch`) or the
 * global `fetch()` keyed by a URL var.
 *
 * URL-var path: `fetch(init)` calls `this.fetchImpl(env[urlBinding], init)`
 * — same call shape as before this refactor, so existing test stubs that
 * read `init?.method` / `init?.body` keep working without changes.
 *
 * Service-binding path: `fetch(init)` constructs a `Request` for `/mcp`
 * at the binding (`addressed`) and dispatches via
 * `env[serviceBinding].fetch(req)`. The binding decides where the request
 * goes, and workerd sends the URL's authority as its `Host`, so the URL
 * names the authority the gateway's host dials the binding at (ADR-0075 §18).
 */
interface Upstream {
  fetch: (init: RequestInit) => Promise<Response>;
}

interface UpstreamToolsListResult {
  /** Each entry, read by MCP's Tool before the gateway lists it (`listedTool`). */
  tools: unknown[];
}

const DERIVED_TTL_MS = 60_000;

/** Legacy MCP-spec wire version (`initialize` lifecycle). */
const LEGACY_PROTOCOL_VERSION = "2024-11-05";
/** Sessionless wire version (SEP-2575). Provisional — see mcp.ts. */
const SESSIONLESS_PROTOCOL_VERSION = "2026-07-28";
const CLOISTER_INFO    = { name: "cloister", version: "0.1.0" } as const;
/**
 * Client capabilities cloister-the-MCP-client declares to upstreams on the
 * legacy revision, in the `initialize` params. Phase 1 obligation (ADR-0015
 * + SEP §3 Obligation 5): the declaration must be non-empty. The
 * positively-asserted bits are cloister's proxy identity and the roots it
 * answers from the per-peer cache. One handshake serves every client's
 * calls, so it declares no client's own: a server of this revision asks for
 * an elicitation or a sampling inside a call it has not answered, and the
 * proxy answers neither. On the sessionless revision each call declares what
 * its own client can be asked for (`sessionlessMeta`).
 */
const CLOISTER_CLIENT_CAPABILITIES = {
  // Marker bit so the upstream's empty-capabilities check sees a non-empty
  // capabilities block. The exact key name is informational; the spec
  // mandates "declare what you support", and what cloister supports
  // intrinsically is the proxy-aggregation pattern.
  experimental: { proxy: true },
  // MCP roots primitive (spec 2025-06-18, §Client Features → Roots):
  // cloister-as-client answers upstream `roots/list` reverse-RPCs from
  // the per-peer cache populated by external `initialize` /
  // `notifications/roots/list_changed`. `listChanged: true` lets the
  // upstream subscribe to invalidation events; cloister fans them out
  // from the external `notifications/roots/list_changed` handler. See
  // src/routes/roots-state.ts + `handleReverseRpc`/`notifyRootsChanged`
  // below for the integration points.
  roots: { listChanged: true },
} as const;

/** The member of a request's `_meta` that says who the client is (MCP's RequestMetaObject, 2026-07-28), which it need not carry. */
const META_CLIENT_INFO_KEY = "io.modelcontextprotocol/clientInfo";

/** The revision a request is written for: MCP 2025-11-25, or 2026-07-28. */
type Revision = Exclude<ProtocolMode, "auto">;

export class McpProxyToolBackend implements ToolBackend {
  private readonly spec: HttpForwardBackend;

  private readonly handlesPrefix: string;

  private readonly fetchImpl: FetchFn;

  private readonly assertedTools: McpTool[];

  private readonly assertedNames: Set<string>;

  /**
   * How the backend names its upstream's tools, and which calls are its own:
   * which upstream tools it lists, under what names, the upstream name a call
   * is sent by, and whether a call is the backend's (ADR-0006, amended
   * 2026-12-23).
   */
  private readonly names: ProxyToolNames;

  private derivedByUpstreamName = new Map<string, McpTool>();

  private fetchedAt = 0;

  private toolsInflight: Promise<void> | null = null;

  /**
   * Captured session-id from the upstream's `initialize` response, when
   * `requiresSession` is set. Null until `ensureSession()` succeeds, or
   * after a 4xx invalid-session response invalidates it.
   *
   * Always null in sessionless mode (SEP-2567 removed sessions). The
   * dispatch path consults `effectiveMode()` before using this field.
   */
  private sessionId: string | null = null;

  private sessionInflight: Promise<void> | null = null;

  /**
   * The backend's mode, as its declaration states it. `"current"` keeps the
   * legacy lifecycle. `"next"` flips us into sessionless. `"auto"` tries
   * sessionless first and falls back for good (`sessionlessDowngraded`).
   */
  private readonly protocolMode: ProtocolMode;

  /**
   * Sticky downgrade flag for `protocolMode === "auto"`: set once the
   * upstream refuses `server/discover` (`doDiscover`) or a call, but for a
   * refusal that only a sessionless server gives (`invoke`). We remember it
   * for the lifetime of the binding so we don't keep paying the
   * failed-request cost. Cleared only at process restart (cloister
   * lifecycle).
   */
  private sessionlessDowngraded = false;

  constructor(
    spec: HttpForwardBackend,
    handlesPrefix: string,
    fetchImpl: FetchFn = (input, init) => fetch(input, init),
  ) {
    this.spec = spec;
    this.handlesPrefix = handlesPrefix;
    this.fetchImpl = fetchImpl;
    this.assertedTools = toolsFromSpecs(spec.tools);
    this.assertedNames = new Set(this.assertedTools.map(t => t.name));
    this.protocolMode = spec.protocolMode;
    this.names         = new ProxyToolNames(handlesPrefix, spec);
  }

  /**
   * Resolve the upstream transport for this request. When the manifest
   * declares a non-empty `serviceBinding` AND the env binding is a
   * workerd `Fetcher` (duck-typed by the presence of `.fetch`), return
   * the Service-binding transport: the URL of `/mcp` at the binding
   * (`addressed`) plus a fetcher that delegates to `binding.fetch(req)`. Otherwise fall back
   * to the URL-var path — `env[urlBinding]` resolves to a real upstream
   * URL and bytes flow through `this.fetchImpl`. Returns null when
   * neither route is configured (binding empty AND URL var empty).
   */
  private resolveUpstream(env: Env): Upstream | null {
    const endpoint = bindingEndpoint(env, this.spec.serviceBinding);
    if (endpoint !== undefined && this.spec.serviceBinding !== undefined) {
      const url = addressed(env, this.spec.serviceBinding, "/mcp");
      return {
        fetch: (init) => endpoint.fetch(new Request(url, init)),
      };
    }
    const url = bindingText(env, this.spec.urlBinding);
    if (url === undefined) return null;
    return {
      // URL-var path — same call shape as the pre-cloister-b65a20
      // implementation so existing fetch-injection tests are unchanged.
      fetch: (init) => this.fetchImpl(url, init),
    };
  }

  /**
   * ADR-0065 phase 2 / threat model §21 — the origins of what this backend's
   * upstream answers: the endpoint cloister asks, which it vouches for, and
   * the sources that endpoint does not name (`upstreamOrigins`).
   *
   * Both routes are operator-declared and neither is caller-steerable (§21.2):
   * the service-binding name and the URL var both come from the declaration,
   * and no tool argument reaches either. lint:binding-parity holds each on the
   * deployment path that binds it, as the kind it is read as (ADR-0090 §8,
   * amended 2026-12-09).
   *
   * The service-binding route reports the BINDING, not the URL the fetch is
   * addressed to. That URL's authority is where the gateway's host dials the
   * binding in one placement (ADR-0075 §18), and `localhost` in another, so it
   * says where this placement reached the peer, not what the peer is; the
   * binding is the name the declaration gives the peer in every placement.
   *
   * Returns an EMPTY set when neither route resolves, matching `resolveUpstream`
   * returning null: a backend that cannot dial has ingested nothing, and an
   * empty set derives origin-unknown rather than asserting a source that was
   * never contacted.
   */
  contentOrigin(env: Env): OriginSet {
    if (bindingEndpoint(env, this.spec.serviceBinding)) {
      return upstreamOrigins(`cloister:service-binding/${this.spec.serviceBinding}`);
    }
    const url = bindingText(env, this.spec.urlBinding);
    return url === undefined ? [] : upstreamOrigins(url);
  }

  tools(): McpTool[] {
    if (!this.spec.dynamicTools) return this.assertedTools;

    const out = [...this.assertedTools];
    for (const [upstreamName, tool] of this.derivedByUpstreamName) {
      // Each under the name a call of it is sent back by: the backend's
      // stripPrefix, then the upstream's name.
      const name = this.names.listed(upstreamName);
      if (this.assertedNames.has(name)) continue;
      out.push({ ...tool, name });
    }
    return out;
  }

  /**
   * A call is the backend's when it names a tool the backend declares, or one
   * it lists when its upstream lists it, from the declaration alone: a call
   * can come before the backend has asked its upstream for its tools.
   */
  handles(toolName: string): boolean {
    return this.names.handles(toolName);
  }

  async refreshTools(env: Env): Promise<void> {
    if (!this.spec.dynamicTools) return;
    if (Date.now() - this.fetchedAt < DERIVED_TTL_MS) return;
    if (this.toolsInflight) return this.toolsInflight;

    // A listing that fails leaves the tools as they were (the asserted ones
    // alone, until one succeeds), and is recorded with why: the client's
    // tools/list is answered all the same, so nothing else says it failed.
    this.toolsInflight = this.fetchUpstreamTools(env)
      .catch((error: unknown) => {
        logEvent("warn", { target: "mcp_proxy", op: "list_tools", outcome: "failed", ...this.upstreamFields(), err: error });
      })
      .finally(() => { this.toolsInflight = null; });
    return this.toolsInflight;
  }

  /**
   * What names this backend's upstream in a record: its prefix and the
   * bindings it is declared to reach the upstream through, by name. The
   * address a binding holds is never written.
   */
  private upstreamFields(): Record<string, string> {
    return { prefix: this.handlesPrefix, serviceBinding: this.spec.serviceBinding ?? "", urlBinding: this.spec.urlBinding };
  }

  /**
   * The refusal of what needs the upstream when none resolves
   * (`resolveUpstream`). It names the bindings, so an operator can tell which
   * one wasn't wired; `cannot` says what could not be done.
   */
  private noUpstream(cannot: string): JsonRpcInvocationError {
    const bindingName = this.spec.serviceBinding ?? "";
    const missing = bindingName !== ""
      ? `neither service binding "${bindingName}" nor URL var "${this.spec.urlBinding}"`
      : `no URL var "${this.spec.urlBinding}"`;
    return new JsonRpcInvocationError(INTERNAL_ERROR, `manifest: ${missing} configured — cannot ${cannot}`);
  }

  /**
   * Resolve which wire protocol to speak right now. `current` and `next`
   * are static; `auto` is `next` until it falls back
   * (`sessionlessDowngraded`). A request is written for the one revision its
   * caller read here, whatever another call finds out meanwhile.
   */
  private effectiveMode(): Revision {
    switch (this.protocolMode) {
      case "current": return "current";
      case "next":    return "next";
      case "auto":    return this.sessionlessDowngraded ? "current" : "next";
      default: {
        // The declaration reader holds a mode to the schema's enum, and the
        // type to the same modes, so only a value that bypassed both lands
        // here. It is refused rather than read as one of the three.
        const unread: never = this.protocolMode;
        throw new TypeError(`mcpProxy: ${JSON.stringify(unread)} is no protocol mode the schema declares`);
      }
    }
  }

  /**
   * The headers of a request on the revision `mode` names. On `next` every
   * request carries `MCP-Protocol-Version` (SEP-2575) and never
   * `Mcp-Session-Id` (SEP-2567). On `current` behavior matches the
   * pre-Phase-2 implementation: session header is sent when
   * `requiresSession` is set and we have a session id.
   */
  private requestHeaders(mode: Revision): Record<string, string> {
    const h = messageHeaders();
    if (mode === "next") {
      h["MCP-Protocol-Version"] = SESSIONLESS_PROTOCOL_VERSION;
      return h;
    }
    if (this.spec.requiresSession && this.sessionId) {
      h["Mcp-Session-Id"] = this.sessionId;
    }
    return h;
  }

  /**
   * The `_meta` every request on the sessionless path carries, as MCP's
   * RequestMetaObject has it; legacy `tools/list` and `tools/call` requests
   * are unchanged. On 2026-07-28 a server asks its client for input inside a
   * result (InputRequiredResult), and the `capabilities` a call declares are
   * the ones its own client says it takes such a request for. A request the
   * proxy makes for itself, or for a client that has no such result, declares
   * none: an empty object, which MCP reads as a client that supports none.
   */
  private sessionlessMeta(capabilities: ClientInput["capabilities"] = {}): Record<string, unknown> {
    return {
      [META_PROTOCOL_VERSION_KEY]:    SESSIONLESS_PROTOCOL_VERSION,
      [META_CLIENT_CAPABILITIES_KEY]: capabilities,
      [META_CLIENT_INFO_KEY]:         CLOISTER_INFO,
    };
  }

  /**
   * List the upstream's tools and store them (`captureDerivedTools`). A
   * listing that fails throws why: no upstream bound, a request that got no
   * answer, a refusal (`upstreamHttpRefusal`, `upstreamRpcRefusal`), or an
   * answer that is not a JSON-RPC response with a list of tools.
   */
  private async fetchUpstreamTools(env: Env): Promise<void> {
    const up = this.resolveUpstream(env);
    if (!up) throw this.noUpstream(`list ${this.handlesPrefix}* tools`);

    // Sessionless path — no initialize handshake, no session header.
    // `server/discover` is the SEP-2575 catalog-introspection RPC; we
    // call it as a sanity check (its response carries the upstream's
    // supportedVersions + capabilities, which we ignore today but will
    // surface through `/.well-known/mcp-registry/` once Phase 3 lands).
    // Then we POST `tools/list` with the same per-request `_meta`.
    if (this.effectiveMode() === "next") {
      if (!(await this.doDiscover(up))) {
        // `auto` alone: a sticky downgrade. Re-enter via the current-spec path.
        this.sessionlessDowngraded = true;
        return this.fetchUpstreamTools(env);
      }

      const res = await this.postJson(up, "next", {
        jsonrpc: "2.0", id: REQUEST_ID, method: "tools/list", params: { _meta: this.sessionlessMeta() },
      });
      if (!res.ok) throw await upstreamHttpRefusal("upstream tools/list", res);
      this.captureListing(await this.answer("upstream tools/list", res, up, "next", ANONYMOUS_PEER));
      return;
    }

    // Legacy path — initialize handshake (when requiresSession set), then
    // tools/list.
    const list = async (): Promise<Response> => {
      if (this.spec.requiresSession) await this.ensureSession(up);
      return this.postJson(up, "current", { jsonrpc: "2.0", id: REQUEST_ID, method: "tools/list" });
    };
    let res = await list();
    // 400/404 with requiresSession ⇒ session expired. Reset and retry once.
    if (res.status >= 400 && this.spec.requiresSession) {
      await res.body?.cancel();
      this.sessionId = null;
      res = await list();
    }
    if (!res.ok) throw await upstreamHttpRefusal("upstream tools/list", res);
    this.captureListing(await this.answer("upstream tools/list", res, up, "current", ANONYMOUS_PEER));
  }

  /** Store the tools a `tools/list` answer lists, or throw the refusal it is. */
  private captureListing(answer: JsonRpcResponse): void {
    if (answer.error !== undefined) throw upstreamRpcRefusal("upstream tools/list", answer.error);
    this.captureDerivedTools(answer.result);
  }

  /**
   * POST `message` to the upstream with the headers of the revision `mode`
   * names (`requestHeaders`), written as every message of cloister's that
   * names a method is (`messageInit`, src/mcp-client.ts), through the
   * upstream transport, so the service-binding and URL-var paths send one
   * shape.
   */
  private postJson(up: Upstream, mode: Revision, message: ClientMessage): Promise<Response> {
    return up.fetch(messageInit(message, this.requestHeaders(mode)));
  }

  /**
   * Upstream cache metadata from the last tools/list (SEP-2549 /
   * cloister-db6ac8). Undefined until the upstream declares something —
   * silence is not a claim, and the edge treats a silent backend as
   * "no opinion" rather than letting it veto or widen the merge.
   */
  private upstreamCacheMeta: { ttlMs?: number; cacheScope?: "public" | "private" } | undefined;

  cacheMeta(): { ttlMs?: number; cacheScope?: "public" | "private" } | undefined {
    return this.upstreamCacheMeta;
  }

  /**
   * Pull `tools` out of a JSON-RPC `tools/list` result and store them in
   * the Derived cache, by upstream name. A result that lists no tools is
   * refused, and the cache stays as it was: `tools()` returns the Asserted
   * fallback until a listing succeeds. Each entry is stored as `listedTool`
   * reads it, and one it refuses, or whose name another entry also gives,
   * is left out and recorded with why.
   *
   * The entries stored are the ones the backend claims
   * (`ProxyToolNames.claims`): those its `claims` names or, with none, each
   * whose listed name starts with its prefix. So in the
   * multi-backend-per-upstream shape (P3 resolver), where each backend sees
   * the same upstream `tools/list`, each stores its own slice.
   */
  private captureDerivedTools(result: unknown): void {
    const upstreamResult = result as UpstreamToolsListResult | undefined;
    if (typeof upstreamResult !== "object" || upstreamResult === null || !Array.isArray(upstreamResult.tools)) {
      throw new JsonRpcInvocationError(INTERNAL_ERROR, "upstream tools/list answered with a result that lists no tools");
    }

    // CacheableResult fields, when the upstream sends them.
    const raw = result as { ttlMs?: unknown; cacheScope?: unknown };
    const ttlMs = typeof raw.ttlMs === "number" ? raw.ttlMs : undefined;
    const cacheScope = raw.cacheScope === "public" || raw.cacheScope === "private" ? raw.cacheScope : undefined;
    this.upstreamCacheMeta = ttlMs !== undefined || cacheScope !== undefined
      ? { ...(ttlMs !== undefined ? { ttlMs } : {}), ...(cacheScope !== undefined ? { cacheScope } : {}) }
      : undefined;

    // A call is routed by its tool's name, so a name the listing gives two
    // entries names neither: which of them the upstream runs is its own.
    const listings = new Map<string, number>();
    for (const entry of upstreamResult.tools) {
      const name = entryName(entry);
      if (name !== undefined) listings.set(name, (listings.get(name) ?? 0) + 1);
    }

    const next = new Map<string, McpTool>();
    // Each problem once, with the entries it left out, by place and name: a
    // problem's words can be many times the size of the entry they are about.
    const leftOut = new Map<string, Array<{ index: number; name?: string }>>();
    upstreamResult.tools.forEach((entry, index) => {
      const name = entryName(entry);
      // An entry whose name this backend does not claim is another's; one
      // whose name is not text is no backend's, so each records it.
      if (name !== undefined && !this.names.claims(name)) return;
      const read = name !== undefined && (listings.get(name) ?? 0) > 1
        ? { refused: "name: is listed more than once" }
        : listedTool(entry);
      if ("tool" in read) {
        next.set(read.tool.name, read.tool);
        return;
      }
      const entries = leftOut.get(read.refused) ?? [];
      entries.push({ index, ...(name === undefined ? {} : { name: boundedQuote(name) }) });
      leftOut.set(read.refused, entries);
    });
    // The client's tools/list is answered with the rest, so nothing else says
    // an entry was left out, or why.
    if (leftOut.size > 0) {
      const problems = [...leftOut].map(([problem, entries]) => ({ problem, entries }));
      logEvent("warn", { target: "mcp_proxy", op: "list_tools", outcome: "left_out", ...this.upstreamFields(), problems });
    }
    this.derivedByUpstreamName = next;
    this.fetchedAt = Date.now();
  }

  /**
   * Sessionless capability-introspection probe (SEP-2575). Answers true when
   * the upstream answered `server/discover` with a 2xx, whose body is let go
   * unread: cloister does not consume the result yet (ADR-0015 Phase 3
   * surfaces it in `/.well-known/mcp-registry/`). In `auto` mode a refusal
   * answers false, the trigger for the downgrade; in `next` mode it is
   * thrown. A request that got no answer throws in either: it says nothing
   * of the protocol the upstream speaks.
   */
  private async doDiscover(up: Upstream): Promise<boolean> {
    const res = await this.postJson(up, "next", {
      jsonrpc: "2.0", id: REQUEST_ID, method: "server/discover", params: { _meta: this.sessionlessMeta() },
    });
    if (res.ok) {
      await res.body?.cancel();
      return true;
    }
    if (this.protocolMode === "auto") {
      await res.body?.cancel();
      return false;
    }
    throw await upstreamHttpRefusal("upstream server/discover", res);
  }

  /**
   * MCP Streamable HTTP `initialize` handshake. Captures the
   * `Mcp-Session-Id` response header and stores it for subsequent calls.
   * Concurrent callers share an in-flight Promise.
   *
   * Legacy-only — sessionless mode skips this entirely.
   */
  private async ensureSession(up: Upstream): Promise<void> {
    if (this.sessionId !== null) return;
    if (this.sessionInflight) return this.sessionInflight;

    this.sessionInflight = this.doInitialize(up)
      .finally(() => { this.sessionInflight = null; });
    return this.sessionInflight;
  }

  private async doInitialize(up: Upstream): Promise<void> {
    // ── Step 1: initialize request ──────────────────────────────────────
    const innerReq = {
      jsonrpc: "2.0" as const,
      id:      REQUEST_ID,
      method:  "initialize",
      params:  {
        protocolVersion: LEGACY_PROTOCOL_VERSION,
        // ADR-0015 Phase 1 / SEP §3 Obligation 5: declare non-empty
        // client capabilities. A bare `{}` here is a spec violation; the
        // proxy advertises its proxy-aggregation marker so upstreams
        // can see they're being aggregated.
        capabilities:    CLOISTER_CLIENT_CAPABILITIES,
        clientInfo:      CLOISTER_INFO,
      },
    };
    // No session is held yet, so the request carries the headers every
    // message does, and none of a session's.
    const res = await up.fetch(messageInit(innerReq, messageHeaders()));
    if (!res.ok) throw await upstreamHttpRefusal("upstream initialize", res);
    // ── Step 2: read the answer ─────────────────────────────────────────
    //
    // As every answer is read (`answer`): a refusal is the upstream's, and a
    // result must name the protocol version the upstream chose.
    const answer = await this.answer("upstream initialize", res, up, "current", ANONYMOUS_PEER);
    if (answer.error !== undefined) throw upstreamRpcRefusal("upstream initialize", answer.error);
    const result = InitializeResultSchema.safeParse(answer.result);
    if (!result.success) {
      throw new JsonRpcInvocationError(
        INTERNAL_ERROR,
        `upstream initialize answered with a result that names no protocol version: ${boundedQuote(result.error.issues.map((issue) => `${issue.path.join(".") || "result"}: ${issue.message}`).join("; "))}`,
      );
    }

    // Version negotiation — ADR-0015 Phase 1 / SEP §3 Obligation 2.
    // Cloister speaks exactly one legacy version today; any mismatch is
    // an "unreachable" condition, NOT a silent fallback. Throwing here
    // aborts ensureSession; the session is unusable and downstream
    // callers see the throw, which is the explicit failure mode we want.
    if (result.data.protocolVersion !== LEGACY_PROTOCOL_VERSION) {
      throw new JsonRpcInvocationError(
        INTERNAL_ERROR,
        `upstream protocolVersion mismatch: got ${boundedQuote(result.data.protocolVersion)}, expected ${LEGACY_PROTOCOL_VERSION}`,
      );
    }

    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    // ── Step 3: notifications/initialized ───────────────────────────────
    //
    // MCP Lifecycle §3.1 step 3: after the initialize response, the
    // client MUST send `notifications/initialized` before any other RPC.
    // mark3labs/mcp-go enforces this — sending other requests before
    // the notification produces "Invalid session ID" errors (this was
    // the cloister-91e5d4 mache bug). ADR-0015 Phase 1 fix.
    //
    // Notifications carry no `id` (JSON-RPC §4.1.5) and expect no
    // response body. We POST-and-discard. Failures here are surfaced
    // as throws because the lifecycle MUST complete — if the upstream
    // can't accept the notification, subsequent calls will fail anyway
    // and we want to fail fast at the lifecycle boundary, not later in
    // a `tools/list` retry loop.
    const initializedHeaders = messageHeaders();
    if (this.sessionId) initializedHeaders["Mcp-Session-Id"] = this.sessionId;
    // No `id` field — this is a notification, not a request. Notifications
    // in MCP carry params (optional) but no id. mark3labs/mcp-go and the
    // spec both treat presence of `id` as marking a request, not a
    // notification.
    const notifyRes = await up.fetch(
      messageInit({ jsonrpc: "2.0", method: "notifications/initialized" }, initializedHeaders),
    );
    // A server that accepts a notification answers 202 Accepted with no
    // body (some answer 200 with an empty one), and one that cannot accept
    // it answers an HTTP error status (MCP's Streamable HTTP transport). A
    // refusal leaves the session uninitialized, so the handshake fails with
    // it. An accepted answer's body is let go of unread, so the connection
    // is freed.
    if (!notifyRes.ok) throw await upstreamHttpRefusal("upstream notifications/initialized", notifyRes);
    await notifyRes.body?.cancel();
  }

  /** Carried where the upstream is spoken to on the sessionless revision, which defines the result that asks (`invoke`). */
  readonly carriesInput = true;

  async invoke(
    toolName: string,
    args: Record<string, unknown>,
    env: Env,
    { peerFp, input }: CallContext = { peerFp: ANONYMOUS_PEER },
  ): Promise<ToolResult> {
    const up = this.resolveUpstream(env);
    if (!up) throw this.noUpstream(`route ${this.handlesPrefix}* calls`);

    const call = { name: this.names.upstreamName(toolName), arguments: args };

    // The revision the last attempt was made on, which says what its answer
    // means: another call may move the backend to the legacy one meanwhile.
    let mode = this.effectiveMode();
    if (mode === "current" && answersInput(input)) {
      throw new JsonRpcInvocationError(
        INVALID_PARAMS,
        "upstream is spoken to on the legacy revision of MCP, where no call answers a request for input",
      );
    }
    let res = await this.sendCall(up, mode, call, input);
    if (mode === "next" && res.status >= 400) {
      const text = await upstreamBodyText(res);
      const missing = missingClientCapability(res.status, text);
      if (missing !== undefined) throw missingCapabilityRefusal("upstream", missing, input);
      // Under "auto" any other refusal is the protocol-downgrade signal: the
      // call is made once more with the legacy lifecycle. In "next" mode (no
      // auto fallback configured) it surfaces as an upstream HTTP failure, and
      // so does one of a call that brings answers: the upstream asked for
      // them, in a result only the sessionless revision has.
      if (this.protocolMode !== "auto" || answersInput(input)) throw httpRefusal("upstream", res.status, text);
      this.sessionlessDowngraded = true;
      mode = "current";
      res = await this.sendCall(up, mode, call, input);
    }
    if (res.status >= 400 && this.spec.requiresSession) {
      // Only the legacy revision's refusal gets here. Let go of its body,
      // reset the session, retry once. Catches mache restarts and upstream
      // session-table evictions without surfacing the blip.
      await res.body?.cancel();
      this.sessionId = null;
      res = await this.sendCall(up, mode, call, input);
    }

    if (!res.ok) throw await upstreamHttpRefusal("upstream", res);

    // The answer is read as every answer is (`answer`): one JSON object, or
    // an event stream in which the upstream's requests of cloister are
    // answered as they come, for the peer the call is made for.
    const body = await this.answer("upstream", res, up, mode, peerFp);
    if (body.error !== undefined) throw upstreamRpcRefusal("upstream", body.error);

    return upstreamCallResult("upstream", body.result, mode === "next" ? input : undefined);
  }

  /**
   * One attempt at `call`, on the revision `mode` names. On the sessionless
   * one it says what the client can be asked for, and carries what the client
   * answers; the legacy one has neither. A request that gets no answer throws
   * what kept it from one.
   */
  private async sendCall(
    up: Upstream,
    mode: Revision,
    call: { name: string; arguments: Record<string, unknown> },
    input: ClientInput | undefined,
  ): Promise<Response> {
    const { capabilities, ...answers } = input ?? { capabilities: {} };
    const params = mode === "next" ? { ...call, ...answers, _meta: this.sessionlessMeta(capabilities) } : call;
    try {
      if (mode === "current" && this.spec.requiresSession) await this.ensureSession(up);
      return await this.postJson(up, mode, { jsonrpc: "2.0", id: REQUEST_ID, method: "tools/call", params });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new JsonRpcInvocationError(INTERNAL_ERROR, `upstream unreachable: ${msg}`);
    }
  }

  /**
   * The JSON-RPC response `res`, an upstream's 2xx answer to a request of
   * cloister's, holds, read as every answer of an upstream's is
   * (`readAnswer`, src/mcp-client.ts). Each request the upstream makes of
   * cloister in an event stream is answered as it comes, for `peerFp`
   * (`handleReverseRpc`).
   */
  private answer(who: string, res: Response, up: Upstream, mode: Revision, peerFp: string): Promise<JsonRpcResponse> {
    return readAnswer(who, res, (request) => this.handleReverseRpc(request, up, mode, peerFp), this.record());
  }

  /** What names this backend's upstream in a record of the proxy's. */
  private record(): UpstreamRecord {
    return { target: "mcp_proxy", ...this.upstreamFields() };
  }

  /**
   * Handle an upstream-initiated reverse-RPC request. Today the only
   * supported method is `roots/list` (MCP 2025-06-18 §Client Features →
   * Roots): the upstream is asking "what filesystem roots is the calling
   * peer authorizing me to operate on?". We answer from the per-peer
   * `RootsState` cache populated by external `initialize` /
   * `notifications/roots/list_changed`.
   *
   * Anything else surfaces as a `-32601 method not found` (`methodNotFound`)
   * so the upstream doesn't hang waiting for a response.
   *
   * The response is POSTed on its own to the same upstream, with the
   * headers of the revision the upstream is answering on (the session's on
   * the legacy one), as MCP's Streamable HTTP has a client send one
   * (`sendResponse`, src/mcp-client.ts), which records an upstream that does
   * not accept it.
   */
  private async handleReverseRpc(request: ServerRequest, up: Upstream, mode: Revision, peerFp: string): Promise<void> {
    const response: JsonRpcResponse = request.method === "roots/list"
      ? { jsonrpc: "2.0", id: request.id, result: { roots: getRoots(peerFp)?.roots ?? [] } }
      : methodNotFound(request);
    await sendResponse("upstream", request, response, (init) => up.fetch(init), this.requestHeaders(mode), this.record());
  }

  /**
   * Send `notifications/roots/list_changed` to the upstream, a notification,
   * which no answer is written to. The edge calls this when the external
   * client says its roots changed, once it has accepted that notification,
   * under the request's `waitUntil` (`fanOutRootsListChanged`,
   * src/routes/mcp.ts).
   *
   * An upstream that cannot be told (none bound, no session, no answer, or
   * a refusal) is recorded, since nothing else says it was not told.
   *
   * The sessionless revision defines no such notification (2026-07-28's
   * ClientNotification is `notifications/cancelled` alone): a server on it
   * asks for the roots in a call that needs them, so an upstream the proxy
   * speaks that revision to is told nothing.
   */
  async notifyRootsChanged(env: Env): Promise<void> {
    if (this.effectiveMode() === "next") return;
    const up = this.resolveUpstream(env);
    if (!up) {
      logEvent("warn", {
        target: "mcp_proxy", op: "notify_roots_changed", outcome: "failed", ...this.upstreamFields(),
        err: this.noUpstream(`tell the upstream of ${this.handlesPrefix}* tools that the roots changed`),
      });
      return;
    }
    if (this.spec.requiresSession) {
      // The upstream's session-table check will reject the notification
      // if we haven't gone through `initialize` yet. Best-effort: try to
      // ensure a session, and when even that fails the upstream cannot be
      // told, which is recorded.
      try {
        await this.ensureSession(up);
      } catch (error) {
        logEvent("warn", {
          target: "mcp_proxy", op: "notify_roots_changed", outcome: "failed", ...this.upstreamFields(), err: error,
        });
        return;
      }
    }
    try {
      const res = await this.postJson(up, "current", { jsonrpc: "2.0", method: "notifications/roots/list_changed" });
      if (res.ok) {
        await res.body?.cancel();
      } else {
        logEvent("warn", {
          target: "mcp_proxy", op: "notify_roots_changed", outcome: "refused",
          ...this.upstreamFields(), err: await upstreamHttpRefusal("upstream", res),
        });
      }
    } catch (error) {
      // The client has had its answer, so a failure is recorded rather
      // than passed on.
      logEvent("warn", {
        target: "mcp_proxy", op: "notify_roots_changed", outcome: "failed", ...this.upstreamFields(), err: error,
      });
    }
  }
}
