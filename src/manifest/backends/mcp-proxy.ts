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
 *   - `stripPrefix`     — prefix stripped from tool names before forwarding
 *                         `tools/call`. Empty ⇒ no stripping.
 *   - `requiresSession` — when true, perform MCP Streamable HTTP `initialize`
 *                         handshake on first contact and send the captured
 *                         `Mcp-Session-Id` on every subsequent request.
 *                         Required for mark3labs/mcp-go servers (mache, rsry)
 *                         which validate session-id format on every request.
 *   - `protocolMode`    — ADR-0015 Phase 2 / cloister-a35fdb. Per-upstream
 *                         protocol selector. Values:
 *                           - "current" / "" (default): legacy 2025-11-25
 *                              lifecycle. `initialize` + (optional) sessions.
 *                           - "next":    sessionless (SEP-2575 + SEP-2567).
 *                              Per-request `MCP-Protocol-Version` header +
 *                              inline `_meta` block. No `initialize`. No
 *                              `Mcp-Session-Id`. Capability introspection
 *                              uses `server/discover`.
 *                           - "auto":    try sessionless first; on a 400
 *                              `UnsupportedProtocolVersionError` from the
 *                              upstream, cache that fact and fall back to
 *                              legacy for the lifetime of the binding.
 *
 * Forwards `tools/call` JSON-RPC verbatim to the upstream MCP HTTP endpoint
 * (after stripping `stripPrefix` from the name), and the upstream's result
 * back whole, once MCP's schema holds it (`upstreamToolResult`): every
 * content block, `structuredContent`, and `isError`, which MCP has the model
 * read, so a tool's own failure reaches the caller as the tool wrote it. A
 * JSON-RPC error is the upstream's refusal of the call, and is passed on as one.
 *
 * Fetch-injection pattern: tests pass a stub fetcher; production uses the
 * global `fetch` wrapped to preserve `this` binding under workerd. The
 * Service-binding code path resolves the upstream `Fetcher` from `env`
 * inside the request resolver — tests that drive the URL-var path
 * (leaving `serviceBinding` unset, or passing an `env` without a
 * matching Fetcher) keep their existing fetch-injection behavior.
 */

import { z } from "zod";

import { fetchedOrigin } from "../../wire/origin.ts";
import type { OriginSet } from "../../wire/origin.ts";
import type { Env, JsonRpcResponse, McpTool } from "../../types.ts";
import { addressed, bindingEndpoint, bindingText } from "../../core-env.ts";
import {
  INTERNAL_ERROR,
  JsonRpcInvocationError,
  METHOD_NOT_FOUND,
  upstreamHttpRefusal,
  upstreamRpcRefusal,
  upstreamToolResult,
  type CallToolResult,
  type ToolBackend,
} from "../../backends.ts";
import { logEvent } from "../../obs/log.ts";
import type { HttpForwardBackend } from "../types.ts";
import { toolsFromSpecs } from "../spec.ts";
import { ANONYMOUS_PEER, getRoots } from "../../routes/roots-state.ts";

type FetchFn = typeof fetch;

/**
 * MCP Lifecycle §3.1 `initialize` response shape. Validated at the wire
 * boundary so the rest of `doInitialize` works with parsed, typed data —
 * no `as JsonRpcResponse` casts hiding malformed upstream responses.
 *
 * `.passthrough()` on both layers because:
 *  - SDK upstreams add extra envelope fields (e.g., `_meta`)
 *  - the spec only fixes the named fields; extras are permitted
 *
 * Anything not in `result` shape (or `result` missing entirely) falls back
 * to the "no version negotiation possible" branch — same as pre-Phase-1
 * behavior, just no longer silently mis-typed.
 */
const InitializeResultSchema = z.object({
  protocolVersion: z.string().optional(),
  capabilities:    z.record(z.string(), z.unknown()).optional(),
  serverInfo:      z.object({
    name:    z.string().optional(),
    version: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();

const InitializeResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id:      z.union([z.number(), z.string(), z.null()]),
  result:  InitializeResultSchema.optional(),
  error:   z.unknown().optional(),
}).passthrough();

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
  tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;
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
 * + SEP §3 Obligation 5): the declaration must be non-empty. Cloister is a
 * proxy aggregating upstreams — it does not consume sampling / elicitation
 * primitives, so the positively-asserted bits are its proxy identity and
 * the roots it answers from the per-peer cache. The sessionless revision
 * declares none (`sessionlessMeta`).
 *
 * NOTE: this is intentionally a minimal proxy declaration. When cloister
 * grows the ability to surface upstream sampling / elicitation to the
 * external client, declare those capabilities here.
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

/**
 * The members of a request's `_meta` that MCP's RequestMetaObject names
 * (2026-07-28): the revision, which MUST match the `MCP-Protocol-Version`
 * header, the client's capabilities, both required, and who the client is.
 */
const META_PROTOCOL_VERSION_KEY     = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const META_CLIENT_INFO_KEY          = "io.modelcontextprotocol/clientInfo";

/**
 * Common Accept header — Streamable HTTP servers (mark3labs/mcp-go) require
 * both formats; legacy stateless servers (LLO) ignore it. Sending both is
 * always correct.
 */
const ACCEPT_HEADER = "application/json, text/event-stream";

/**
 * Per-upstream protocol-mode resolved at construction time. `"current"`
 * keeps the legacy lifecycle. `"next"` flips us into sessionless. `"auto"`
 * tries sessionless first and caches a sticky fallback if the upstream
 * returns `UnsupportedProtocolVersionError`.
 */
type ProtocolMode = "current" | "next" | "auto";

/**
 * A single JSON-RPC message read off an upstream Streamable HTTP response.
 * Responses carry `result` or `error`; requests carry `method`. Notifications
 * (from the server) carry `method` without an `id`. We discriminate on the
 * presence of `method` — anything with `method` is a server-initiated
 * request or notification; anything else is a response to an outgoing call.
 */
interface JsonRpcStreamMessage {
  jsonrpc?: "2.0";
  id?:     number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?:  { code: number; message: string; data?: unknown };
}

export class McpProxyToolBackend implements ToolBackend {
  private readonly spec: HttpForwardBackend;

  private readonly handlesPrefix: string;

  private readonly fetchImpl: FetchFn;

  private readonly assertedTools: McpTool[];

  private readonly assertedNames: Set<string>;

  /**
   * Resolved claim set from `spec.claims`. When non-empty, drives both the
   * derived-cache filter (only matching upstream tools are stored) and the
   * `handles()` routing decision. When empty, the backend falls back to
   * `handlesPrefix`-based filtering (legacy single-backend-per-upstream
   * shape). Per cloister-8ede3f.
   */
  private readonly claims: ReadonlySet<string>;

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

  private readonly protocolMode: ProtocolMode;

  /**
   * Sticky downgrade flag for `protocolMode === "auto"`. Once an upstream
   * has rejected the sessionless protocol with
   * `UnsupportedProtocolVersionError`, we remember the fact for the
   * lifetime of the binding so we don't keep paying the failed-request
   * cost on every refresh. Cleared only at process restart (cloister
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
    this.protocolMode = normalizeProtocolMode(spec.protocolMode);
    this.claims        = new Set(spec.claims ?? []);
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
   * ADR-0065 phase 2 / threat model §21 — the endpoint cloister dials for this
   * backend, as a cloister-vouched origin.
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
      return [fetchedOrigin(`cloister:service-binding/${this.spec.serviceBinding}`)];
    }
    const url = bindingText(env, this.spec.urlBinding);
    return url === undefined ? [] : [fetchedOrigin(url)];
  }

  tools(): McpTool[] {
    if (!this.spec.dynamicTools) return this.assertedTools;

    const out = [...this.assertedTools];
    for (const [upstreamName, tool] of this.derivedByUpstreamName) {
      // Don't re-prefix already-prefixed upstream names: an upstream that
      // emits `lsp_hover` behind `handlesPrefix="lsp_"` must surface as
      // `lsp_hover`, not `lsp_lsp_hover`. Per cloister-8ede3f.
      const advertisedName = upstreamName.startsWith(this.handlesPrefix)
        ? upstreamName
        : this.handlesPrefix + upstreamName;
      if (this.assertedNames.has(advertisedName)) continue;
      out.push({ ...tool, name: advertisedName });
    }
    return out;
  }

  handles(toolName: string): boolean {
    // Claim-aware routing (cloister-8ede3f): an explicit `claims` set
    // takes precedence over prefix matching. The upstream name may
    // arrive bare or already-prefixed — we check both, so a backend that
    // declares `claims=["lsp_hover"]` correctly owns the advertised
    // `lsp_hover` (already-prefixed) AND the raw upstream name during
    // dispatch (when `stripPrefix` is empty).
    if (this.claims.size > 0) {
      if (this.claims.has(toolName)) return true;
      const stripPrefix = this.spec.stripPrefix ?? "";
      if (stripPrefix !== "" && toolName.startsWith(stripPrefix)) {
        return this.claims.has(toolName.slice(stripPrefix.length));
      }
      return false;
    }
    if (this.handlesPrefix !== "") return toolName.startsWith(this.handlesPrefix);
    if (this.assertedNames.has(toolName)) return true;
    return this.derivedByUpstreamName.has(toolName);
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
   * are static; `auto` flips to `current` after a sessionless probe is
   * rejected with `UnsupportedProtocolVersionError`.
   */
  private effectiveMode(): "current" | "next" {
    if (this.protocolMode === "current") return "current";
    if (this.protocolMode === "next")    return "next";
    return this.sessionlessDowngraded ? "current" : "next";
  }

  /**
   * Common per-request headers. In `next` mode every request carries
   * `MCP-Protocol-Version` (SEP-2575) and never `Mcp-Session-Id`
   * (SEP-2567). In `current` mode behavior matches the pre-Phase-2
   * implementation: session header is sent when `requiresSession` is set
   * and we have a session id.
   */
  private requestHeaders(): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      "Accept":       ACCEPT_HEADER,
    };
    if (this.effectiveMode() === "next") {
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
   * result (InputRequiredResult), which the proxy does not answer yet, so it
   * declares no optional capability: an empty object, which MCP reads as a
   * client that supports none.
   */
  private sessionlessMeta(): Record<string, unknown> {
    return {
      [META_PROTOCOL_VERSION_KEY]:    SESSIONLESS_PROTOCOL_VERSION,
      [META_CLIENT_CAPABILITIES_KEY]: {},
      [META_CLIENT_INFO_KEY]:         CLOISTER_INFO,
    };
  }

  /**
   * Decorate a JSON-RPC params object with `_meta` when in sessionless
   * mode. No-op in legacy mode. Pure helper — does not mutate `base`.
   */
  private withMeta<T extends Record<string, unknown> | undefined>(base: T): T | Record<string, unknown> {
    if (this.effectiveMode() !== "next") return base;
    return { ...(base ?? {}), _meta: this.sessionlessMeta() };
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

      const innerReq = {
        jsonrpc: "2.0" as const,
        id:      0,
        method:  "tools/list",
        params:  this.withMeta(undefined as undefined) as Record<string, unknown>,
      };
      const res = await this.postJson(up, innerReq);
      if (!res.ok) throw await upstreamHttpRefusal("upstream tools/list", res);
      this.captureListing(await jsonRpcAnswer("upstream tools/list", res));
      return;
    }

    // Legacy path — initialize handshake (when requiresSession set), then
    // tools/list.
    const list = async (): Promise<Response> => {
      if (this.spec.requiresSession) await this.ensureSession(up);
      return this.postJson(up, { jsonrpc: "2.0" as const, id: 0, method: "tools/list" });
    };
    let res = await list();
    // 400/404 with requiresSession ⇒ session expired. Reset and retry once.
    if (res.status >= 400 && this.spec.requiresSession) {
      await res.body?.cancel();
      this.sessionId = null;
      res = await list();
    }
    if (!res.ok) throw await upstreamHttpRefusal("upstream tools/list", res);
    this.captureListing(await jsonRpcAnswer("upstream tools/list", res));
  }

  /** Store the tools a `tools/list` answer lists, or throw the refusal it is. */
  private captureListing(answer: JsonRpcResponse): void {
    if (answer.error !== undefined) throw upstreamRpcRefusal("upstream tools/list", answer.error);
    this.captureDerivedTools(answer.result);
  }

  /**
   * Build the standard JSON-POST init with the current per-protocol
   * headers and dispatch it through the upstream transport. Wraps the
   * init-shape so the Service-binding and URL-var code paths share one
   * shape.
   */
  private postJson(up: Upstream, body: unknown): Promise<Response> {
    // Mcp-Method / Mcp-Name (SEP-2243) are DERIVED from the body at the one
    // choke point that sends it — never set independently. That is the
    // header/body-agreement rule cloister enforces inbound (cloister-da49a6):
    // emitting anything else here would make cloister the lying intermediary
    // its own edge rejects.
    const headers = this.requestHeaders();
    const rpc = body as { method?: unknown; params?: { name?: unknown } };
    if (typeof rpc?.method === "string") {
      headers["Mcp-Method"] = rpc.method;
      if (typeof rpc.params?.name === "string") {
        headers["Mcp-Name"] = rpc.params.name;
      }
    }
    return up.fetch({
      method:  "POST",
      headers,
      body:    JSON.stringify(body),
    });
  }

  /**
   * Pull `tools` out of a JSON-RPC `tools/list` result and store them in
   * the Derived cache (advertised under the prefix). A result that lists no
   * tools is refused, and the cache stays as it was: `tools()` returns the
   * Asserted fallback until a listing succeeds.
   *
   * Filtering precedence (cloister-8ede3f):
   *   1. `claims` non-empty   → keep only upstream tools whose name is
   *                              in the claim set.
   *   2. `handlesPrefix` set  → keep only upstream tools that start
   *                              with the prefix (legacy mache-shape).
   *   3. otherwise            → keep everything (legacy claim-all,
   *                              single-backend-per-upstream).
   *
   * Restricting the stored map keeps the derived cache small in the
   * multi-backend-per-upstream shape (P3 resolver) where each backend
   * sees the same upstream `tools/list` but owns a disjoint slice.
   */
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

    const next = new Map<string, McpTool>();
    for (const t of upstreamResult.tools) {
      if (typeof t.name !== "string" || t.name === "") continue;
      if (!this.claimsUpstreamName(t.name)) continue;
      next.set(t.name, {
        name:        t.name,
        description: typeof t.description === "string" ? t.description : "",
        inputSchema: (t.inputSchema as McpTool["inputSchema"]) ?? {
          type: "object", properties: {}, required: [],
        },
      });
    }
    this.derivedByUpstreamName = next;
    this.fetchedAt = Date.now();
  }

  /**
   * Decide whether this backend claims a given upstream tool name. Used
   * by `captureDerivedTools` to shrink the per-backend cache to the
   * subset of upstream tools the backend owns. Per cloister-8ede3f.
   *
   * Precedence:
   *   1. `claims` non-empty            → claim only matching names.
   *   2. `handlesPrefix` non-empty AND
   *      `stripPrefix` empty           → claim only names that already
   *                                       carry the prefix (LSP shape:
   *                                       upstream is `lsp_*`, no strip).
   *   3. otherwise                     → claim everything. Covers the
   *                                       mache shape (upstream is bare,
   *                                       `stripPrefix=handlesPrefix`)
   *                                       and the empty-everything single-
   *                                       backend-per-upstream legacy.
   */
  private claimsUpstreamName(upstreamName: string): boolean {
    if (this.claims.size > 0) return this.claims.has(upstreamName);
    const stripPrefix = this.spec.stripPrefix ?? "";
    if (this.handlesPrefix !== "" && stripPrefix === "") {
      return upstreamName.startsWith(this.handlesPrefix);
    }
    return true;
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
    const innerReq = {
      jsonrpc: "2.0" as const,
      id:      0,
      method:  "server/discover",
      params:  this.withMeta(undefined as undefined) as Record<string, unknown>,
    };
    const res = await this.postJson(up, innerReq);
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
      id:      0,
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
    const res = await up.fetch({
      method:  "POST",
      headers: { "Content-Type": "application/json", "Accept": ACCEPT_HEADER },
      body:    JSON.stringify(innerReq),
    });
    if (!res.ok) throw await upstreamHttpRefusal("upstream initialize", res);
    // ── Step 2: validate the initialize response body ───────────────────
    //
    // Wire-level schema check before trusting any field. Drain-and-ignore
    // on parse failure preserves pre-Phase-1 behavior (upstreams that
    // respond with empty bodies still work — they just skip the version
    // check and rely on the assertion fallback at line ~150).
    const rawText = await res.text().catch(() => "");
    let rawJson: unknown = null;
    try { rawJson = rawText.length ? JSON.parse(rawText) : null; } catch { rawJson = null; }
    const parsed = rawJson === null ? null : InitializeResponseSchema.safeParse(rawJson);
    const result = parsed && parsed.success ? parsed.data.result ?? null : null;

    // Version negotiation — ADR-0015 Phase 1 / SEP §3 Obligation 2.
    // Cloister speaks exactly one legacy version today; any mismatch is
    // an "unreachable" condition, NOT a silent fallback. Throwing here
    // aborts ensureSession; the session is unusable and downstream
    // callers see the throw, which is the explicit failure mode we want.
    if (result?.protocolVersion && result.protocolVersion !== LEGACY_PROTOCOL_VERSION) {
      throw new JsonRpcInvocationError(
        INTERNAL_ERROR,
        `upstream protocolVersion mismatch: got ${result.protocolVersion}, expected ${LEGACY_PROTOCOL_VERSION}`,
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
    const initializedHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      "Accept":       ACCEPT_HEADER,
    };
    if (this.sessionId) initializedHeaders["Mcp-Session-Id"] = this.sessionId;
    const notifyRes = await up.fetch({
      method:  "POST",
      headers: initializedHeaders,
      body:    JSON.stringify({
        jsonrpc: "2.0" as const,
        method:  "notifications/initialized",
        // No `id` field — this is a notification, not a request.
        // Notifications in MCP carry params (optional) but no id.
        // mark3labs/mcp-go and the spec both treat presence of `id`
        // as marking a request, not a notification.
      }),
    });
    // A server that accepts a notification answers 202 Accepted with no
    // body (some answer 200 with an empty one), and one that cannot accept
    // it answers an HTTP error status (MCP's Streamable HTTP transport). A
    // refusal leaves the session uninitialized, so the handshake fails with
    // it. An accepted answer's body is let go of unread, so the connection
    // is freed.
    if (!notifyRes.ok) throw await upstreamHttpRefusal("upstream notifications/initialized", notifyRes);
    await notifyRes.body?.cancel();
  }

  async invoke(
    toolName: string,
    args: Record<string, unknown>,
    env: Env,
    peerFp?: string,
  ): Promise<CallToolResult> {
    const up = this.resolveUpstream(env);
    if (!up) throw this.noUpstream(`route ${this.handlesPrefix}* calls`);

    const stripPrefix = this.spec.stripPrefix ?? "";
    const wireName = stripPrefix && toolName.startsWith(stripPrefix)
      ? toolName.slice(stripPrefix.length)
      : toolName;

    const params: Record<string, unknown> = { name: wireName, arguments: args };
    if (this.effectiveMode() === "next") {
      params._meta = this.sessionlessMeta();
    }

    const innerReq = {
      jsonrpc: "2.0" as const,
      id:      0,
      method:  "tools/call",
      params,
    };

    const tryCall = async (): Promise<Response> => {
      if (this.effectiveMode() === "current" && this.spec.requiresSession) {
        await this.ensureSession(up);
      }
      return this.postJson(up, innerReq);
    };

    let res: Response;
    try {
      res = await tryCall();
      // 400 in sessionless mode under "auto" is treated as the protocol-
      // downgrade signal. We swap to current-spec and retry once with the
      // legacy lifecycle. In "next" mode (no auto fallback configured)
      // the error surfaces as an upstream HTTP failure.
      if (
        !res.ok && res.status >= 400
        && this.effectiveMode() === "next"
        && this.protocolMode === "auto"
      ) {
        await res.body?.cancel();
        this.sessionlessDowngraded = true;
        res = await tryCall();
      }
      if (!res.ok && res.status >= 400 && this.effectiveMode() === "current" && this.spec.requiresSession) {
        // Let go of the refusal's body, reset the session, retry once.
        // Catches mache restarts and upstream session-table evictions
        // without surfacing the blip.
        await res.body?.cancel();
        this.sessionId = null;
        res = await tryCall();
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new JsonRpcInvocationError(INTERNAL_ERROR, `upstream unreachable: ${msg}`);
    }

    if (!res.ok) throw await upstreamHttpRefusal("upstream", res);

    // Read the upstream response as a multi-message JSON-RPC stream. The
    // upstream MAY return a single `application/json` body (legacy fast
    // path) or `text/event-stream` interleaving reverse-RPC requests
    // before the actual `tools/call` response. We drive the loop until
    // we see a response message whose `id` matches the outgoing request
    // id (which we fix as 0 above); reverse-RPC requests are answered
    // inline on a separate POST to the same upstream URL.
    let body: JsonRpcResponse | null = null;
    try {
      for await (const msg of readJsonRpcStream(res)) {
        if (typeof msg.method === "string") {
          // Server-initiated message. If it has an `id`, it's a request
          // (reverse-RPC) that expects a response. Without an `id`, it's
          // a notification — log and ignore today (cloister doesn't have
          // primitives that consume upstream notifications yet).
          if (msg.id !== undefined && msg.id !== null) {
            await this.handleReverseRpc(
              { jsonrpc: "2.0", id: msg.id, method: msg.method, params: msg.params },
              up,
              peerFp ?? ANONYMOUS_PEER,
            );
          }
          continue;
        }
        if (msg.id === 0) {
          body = {
            jsonrpc: "2.0",
            id:      msg.id,
            ...(msg.result !== undefined ? { result: msg.result } : {}),
            ...(msg.error  !== undefined ? { error:  msg.error  } : {}),
          };
          break;
        }
        // Unmatched id (rare — server replying to a different request).
        // Ignore and continue reading the stream.
      }
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      throw new JsonRpcInvocationError(INTERNAL_ERROR, `upstream response stream failed: ${m}`);
    }
    if (!body) {
      throw new JsonRpcInvocationError(INTERNAL_ERROR, "upstream closed stream without responding");
    }

    if (body.error !== undefined) throw upstreamRpcRefusal("upstream", body.error);

    return upstreamToolResult("upstream", body.result);
  }

  /**
   * Handle an upstream-initiated reverse-RPC request. Today the only
   * supported method is `roots/list` (MCP 2025-06-18 §Client Features →
   * Roots): the upstream is asking "what filesystem roots is the calling
   * peer authorizing me to operate on?". We answer from the per-peer
   * `RootsState` cache populated by external `initialize` /
   * `notifications/roots/list_changed`.
   *
   * Anything else surfaces as a `-32601 method not found` so the upstream
   * doesn't hang waiting for a response.
   *
   * The response is POSTed as a separate request on the same upstream
   * URL (same session header in legacy mode) per the MCP Streamable HTTP
   * bidirectional pattern. We fire-and-await but do not consume the
   * server's response to the reverse-RPC POST (it should be 202 / empty).
   */
  private async handleReverseRpc(
    msg:    { jsonrpc: "2.0"; id: number | string; method: string; params?: unknown },
    up:     Upstream,
    peerFp: string,
  ): Promise<void> {
    let result: unknown;
    let error: { code: number; message: string } | undefined;
    if (msg.method === "roots/list") {
      const state = getRoots(peerFp);
      result = { roots: state?.roots ?? [] };
    } else {
      error = { code: METHOD_NOT_FOUND, message: `method not found: ${msg.method}` };
    }
    const response: JsonRpcResponse = error
      ? { jsonrpc: "2.0", id: msg.id, error }
      : { jsonrpc: "2.0", id: msg.id, result };
    try {
      const replyRes = await up.fetch({
        method:  "POST",
        headers: this.requestHeaders(),
        body:    JSON.stringify(response),
      });
      // A server that cannot accept the answer says so with an HTTP error
      // status (MCP's Streamable HTTP transport), which is recorded; the
      // outer `tools/call` goes on, so its own outcome is what the client
      // reads. An accepted answer's body is let go of unread.
      if (replyRes.ok) {
        await replyRes.body?.cancel();
      } else {
        logEvent("warn", {
          target: "mcp_proxy", op: "answer_reverse_rpc", outcome: "refused",
          ...this.upstreamFields(), method: msg.method, err: await upstreamHttpRefusal("upstream", replyRes),
        });
      }
    } catch (error) {
      // Reverse-RPC replies are best-effort: if the upstream really needs
      // the response it will time out its own waiter, and the outer
      // `tools/call` is not aborted over a reply that failed. Nothing else
      // says it did, so it is recorded.
      logEvent("warn", {
        target: "mcp_proxy", op: "answer_reverse_rpc", outcome: "failed",
        ...this.upstreamFields(), method: msg.method, err: error,
      });
    }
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
   * ClientNotification is `notifications/cancelled` alone), and the proxy
   * declares no roots on it, so an upstream it speaks that revision to is
   * told nothing.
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
    if (this.effectiveMode() === "current" && this.spec.requiresSession) {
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
      const res = await up.fetch({
        method:  "POST",
        headers: this.requestHeaders(),
        body:    JSON.stringify({ jsonrpc: "2.0", method: "notifications/roots/list_changed" }),
      });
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

/**
 * The JSON-RPC response an upstream's 2xx answer to a request of cloister's
 * holds, read as JSON. An answer that cannot be read as JSON, or whose JSON is
 * not an object, is refused, naming why. `who` names the request, as the
 * refusal begins.
 */
async function jsonRpcAnswer(who: string, res: Response): Promise<JsonRpcResponse> {
  let answer: unknown;
  try {
    answer = await res.json();
  } catch (error) {
    throw new JsonRpcInvocationError(
      INTERNAL_ERROR,
      `${who} answered with a body that cannot be read as JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} answered with JSON that is not a JSON-RPC response`);
  }
  return answer as JsonRpcResponse;
}

/**
 * Read JSON-RPC messages off an upstream MCP Streamable HTTP response.
 *
 *   - `application/json` content-type: the body is a single JSON-RPC
 *     envelope (or batch). Yield each envelope once and end.
 *   - `text/event-stream` content-type: parse Server-Sent Events. Each
 *     event with a `data:` payload is JSON-parsed and yielded.
 *   - Other / missing content-type: best-effort JSON parse on the body
 *     text. Backward-compat with upstreams that don't set the header.
 *
 * Parser is intentionally minimal — workerd has no built-in EventSource
 * server-side, and the upstream side of MCP only uses the `data:` field
 * (no `id:` / `event:` / `retry:` semantics). Lines starting with `:`
 * are SSE comments and ignored. Records are terminated by a blank line
 * (consecutive LF or CRLF).
 */
async function* readJsonRpcStream(res: Response): AsyncGenerator<JsonRpcStreamMessage> {
  const ctype = (res.headers.get("content-type") ?? "").toLowerCase();

  if (ctype.includes("text/event-stream")) {
    if (!res.body) return;
    const reader  = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (value) buf += decoder.decode(value, { stream: true });
        // Flush complete events. SSE record separator is a blank line
        // (CRLF/LF + CRLF/LF). Normalize CRLF -> LF first so the split
        // pattern is uniform.
        buf = buf.replace(/\r\n/g, "\n");
        let sep: number;
        while ((sep = buf.indexOf("\n\n")) >= 0) {
          const rec = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          const payload = extractSseData(rec);
          if (payload === null) continue;
          try {
            yield JSON.parse(payload) as JsonRpcStreamMessage;
          } catch {
            // Malformed SSE payload — skip to the next event rather
            // than aborting the whole stream. The outer caller will
            // raise if no matched response ever arrives.
          }
        }
        if (done) {
          // Trailing record without a final blank line — flush it too.
          const trailing = buf.trim();
          if (trailing.length > 0) {
            const payload = extractSseData(trailing);
            if (payload !== null) {
              try { yield JSON.parse(payload) as JsonRpcStreamMessage; } catch { /* skip */ }
            }
          }
          return;
        }
      }
    } finally {
      // Best-effort release; if the consumer broke out of the loop
      // early we want the underlying connection to free up.
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }

  // JSON-only (or unknown) fast path — single body. The MCP spec
  // permits both single envelopes and batches; we yield each item of a
  // batch separately so the dispatch loop above can treat both shapes
  // uniformly.
  let text = "";
  try { text = await res.text(); } catch { return; }
  if (text === "") return;
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { return; }
  if (Array.isArray(parsed)) {
    for (const m of parsed) yield m as JsonRpcStreamMessage;
    return;
  }
  yield parsed as JsonRpcStreamMessage;
}

/**
 * Pull the joined `data:` payload from a single SSE event record.
 * Per the SSE spec, a record may carry multiple `data:` lines; they
 * concatenate with a single LF between them. Returns null if the
 * record has no `data:` field (e.g. a keep-alive comment).
 */
function extractSseData(record: string): string | null {
  const lines = record.split("\n");
  const parts: string[] = [];
  for (const line of lines) {
    if (line.startsWith(":")) continue;          // comment
    if (line.startsWith("data:")) {
      // The spec strips a single leading space after the colon, if any.
      let v = line.slice(5);
      if (v.startsWith(" ")) v = v.slice(1);
      parts.push(v);
    }
    // Other SSE fields (event:, id:, retry:) are ignored — MCP doesn't
    // use them.
  }
  if (parts.length === 0) return null;
  return parts.join("\n");
}

/**
 * Normalize the `protocolMode` field. Accepts the three documented values
 * and treats anything else (including empty string and unset) as
 * `"current"` — schema-evolution safe (older manifests + future-but-typo'd
 * values both land on legacy behavior). Adding a new mode here is a
 * deliberate schema change, not a stringly-typed footgun.
 */
function normalizeProtocolMode(value: string | undefined): ProtocolMode {
  if (value === "next" || value === "auto") return value;
  return "current";
}

