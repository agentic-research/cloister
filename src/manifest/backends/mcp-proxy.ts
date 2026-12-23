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

import { contentType, type ContentType } from "../../wire/media-type.ts";
import { fetchedOrigin } from "../../wire/origin.ts";
import type { OriginSet } from "../../wire/origin.ts";
import type { Env, JsonRpcResponse, McpTool } from "../../types.ts";
import { addressed, bindingEndpoint, bindingText } from "../../core-env.ts";
import {
  INTERNAL_ERROR,
  JsonRpcInvocationError,
  METHOD_NOT_FOUND,
  boundedQuote,
  definitionRefusal,
  isRecord,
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
import { streamEvents, type StreamEvent } from "./event-stream.ts";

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
 * The id of every request cloister makes of an upstream. Each is the one
 * request of the POST that carries it, so its answer is told by the POST,
 * and the id says only which response in an event stream is the answer.
 */
const REQUEST_ID = 0;

/**
 * A JSON-RPC message an upstream sent in an event stream, once MCP's schema
 * holds it (`JSONRPCMessage`): a request (a `method` and an `id`), a
 * notification (a `method` alone), or a response.
 */
interface StreamedMessage {
  jsonrpc: "2.0";
  /** MCP's `RequestId`: a string or an integer, never null. */
  id?:     string | number;
  method?: string;
  params?: Record<string, unknown>;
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
        id:      REQUEST_ID,
        method:  "tools/list",
        params:  this.withMeta(undefined as undefined) as Record<string, unknown>,
      };
      const res = await this.postJson(up, innerReq);
      if (!res.ok) throw await upstreamHttpRefusal("upstream tools/list", res);
      this.captureListing(await this.answer("upstream tools/list", res, up, ANONYMOUS_PEER));
      return;
    }

    // Legacy path — initialize handshake (when requiresSession set), then
    // tools/list.
    const list = async (): Promise<Response> => {
      if (this.spec.requiresSession) await this.ensureSession(up);
      return this.postJson(up, { jsonrpc: "2.0" as const, id: REQUEST_ID, method: "tools/list" });
    };
    let res = await list();
    // 400/404 with requiresSession ⇒ session expired. Reset and retry once.
    if (res.status >= 400 && this.spec.requiresSession) {
      await res.body?.cancel();
      this.sessionId = null;
      res = await list();
    }
    if (!res.ok) throw await upstreamHttpRefusal("upstream tools/list", res);
    this.captureListing(await this.answer("upstream tools/list", res, up, ANONYMOUS_PEER));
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
      id:      REQUEST_ID,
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
    const res = await up.fetch({
      method:  "POST",
      headers: { "Content-Type": "application/json", "Accept": ACCEPT_HEADER },
      body:    JSON.stringify(innerReq),
    });
    if (!res.ok) throw await upstreamHttpRefusal("upstream initialize", res);
    // ── Step 2: read the answer ─────────────────────────────────────────
    //
    // As every answer is read (`answer`): a refusal is the upstream's, and a
    // result must name the protocol version the upstream chose.
    const answer = await this.answer("upstream initialize", res, up, ANONYMOUS_PEER);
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
      id:      REQUEST_ID,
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

    // The answer is read as every answer is (`answer`): one JSON object, or
    // an event stream in which the upstream's requests of cloister are
    // answered as they come, for the peer the call is made for.
    const body = await this.answer("upstream", res, up, peerFp ?? ANONYMOUS_PEER);
    if (body.error !== undefined) throw upstreamRpcRefusal("upstream", body.error);

    return upstreamToolResult("upstream", body.result);
  }

  /**
   * The JSON-RPC response `res`, an upstream's 2xx answer to a request of
   * cloister's, holds, read as MCP's Streamable HTTP transport has a server
   * answer a request (MCP 2025-11-25, Transports, "Sending Messages to the
   * Server"). Its Content-Type, read by the MIME grammar (`contentType`),
   * says which of the two ways the transport has it answered:
   *
   * - `application/json`: one JSON object, the response (`jsonAnswer`);
   * - `text/event-stream`: a stream of events (`streamedAnswer`), which
   *   holds the response.
   *
   * Any other media type, or none, is refused, naming it, and the body is
   * let go of unread. `who` names the request, as each refusal begins; the
   * upstream's requests in an event stream are answered for `peerFp`.
   */
  private async answer(who: string, res: Response, up: Upstream, peerFp: string): Promise<JsonRpcResponse> {
    const type = contentType(res.headers);
    if (type.kind === "media" && type.essence === "application/json") {
      let message: unknown;
      try {
        message = await res.json();
      } catch (error) {
        throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} answered with a body that cannot be read as JSON: ${errorText(error)}`);
      }
      return jsonAnswer(who, message);
    }
    if (type.kind === "media" && type.essence === "text/event-stream") return this.streamedAnswer(who, res, up, peerFp);
    await res.body?.cancel();
    throw new JsonRpcInvocationError(
      INTERNAL_ERROR,
      `${who} answered with ${typeText(type)}, where MCP's Streamable HTTP has a server answer a request with application/json or text/event-stream`,
    );
  }

  /**
   * The response an upstream's event stream holds: the stream read as HTML
   * reads one (`streamEvents`), each `message` event's data one JSON-RPC
   * message (`streamedMessage`), until the response (`responseTo`). Before
   * it, the upstream's requests are answered as they come
   * (`handleReverseRpc`), and its notifications are not read: cloister
   * passes none on. An event whose data is empty holds no message: it is the
   * event MCP has a server prime a stream with, which gives a client an
   * event ID to resume from. An event of another type is not a message:
   * `EventSource` dispatches it to that type's listeners, and MCP writes its
   * messages as `message` events.
   *
   * Once the response is read, the rest of the stream is not: it is
   * cancelled, which lets the connection go (MCP has the upstream end the
   * stream there). A stream that ends before the response, or fails, is
   * refused. Cloister resumes no stream: MCP lets a client that lost one ask
   * for it again from its last event ID, so a refusal names that ID when the
   * stream set one.
   */
  private async streamedAnswer(who: string, res: Response, up: Upstream, peerFp: string): Promise<JsonRpcResponse> {
    const reader = (res.body ?? new ReadableStream<Uint8Array>({ start: (controller) => controller.close() })).getReader();
    const events = streamEvents(reader);
    let ended = false;
    try {
      for (;;) {
        let next: IteratorResult<StreamEvent, string>;
        try {
          next = await events.next();
        } catch (error) {
          ended = true;
          throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who}'s event stream failed as it was read: ${errorText(error)}`);
        }
        if (next.done === true) {
          ended = true;
          const resume = next.value === ""
            ? ""
            : `; its last event ID was ${boundedQuote(JSON.stringify(next.value))}, and cloister resumes no stream`;
          throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} ended its event stream before it answered${resume}`);
        }
        const event = next.value;
        if (event.type !== "message" || event.data === "") continue;
        const message = streamedMessage(who, event.data);
        if (message.method !== undefined) {
          if (message.id !== undefined) {
            await this.handleReverseRpc({ jsonrpc: "2.0", id: message.id, method: message.method, params: message.params }, up, peerFp);
          }
          continue;
        }
        return responseTo(who, message as JsonRpcResponse);
      }
    } finally {
      if (!ended) await this.letGo(reader);
    }
  }

  /**
   * Cancel what is left of an upstream's answer, which cloister does not
   * read, so the connection is let go. The answer is read by then, so a
   * cancel that fails does not change it, and is recorded.
   */
  private async letGo(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    try {
      await reader.cancel();
    } catch (error) {
      logEvent("warn", { target: "mcp_proxy", op: "let_go_of_answer", outcome: "failed", ...this.upstreamFields(), err: error });
    }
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
 * What MCP's schema refuses of `message`, a JSON-RPC message an upstream
 * sent, or `undefined` when the definition it is held to holds it. That is
 * the one JSON-RPC's own members say the message is: a request has a
 * `method` and an `id`, a notification a `method` alone, and a response an
 * `error` or else a `result`. A result that names no `resultType` is read as
 * `complete`, as MCP has a client read the result of a server of an earlier
 * revision, which writes none.
 */
function messageRefusal(message: Record<string, unknown>): string | undefined {
  if ("method" in message) {
    return definitionRefusal("id" in message ? "JSONRPCRequest" : "JSONRPCNotification", message, "message");
  }
  if ("error" in message) return definitionRefusal("JSONRPCErrorResponse", message, "message");
  const read = isRecord(message.result) && message.result.resultType === undefined
    ? { ...message, result: { ...message.result, resultType: "complete" } }
    : message;
  return definitionRefusal("JSONRPCResultResponse", read, "message");
}

/**
 * `message`, an upstream's `application/json` answer, read as the response
 * it must be: a JSON object that is no request or notification, which MCP's
 * schema defines (`messageRefusal`), to the request's id (`responseTo`).
 */
function jsonAnswer(who: string, message: unknown): JsonRpcResponse {
  if (!isRecord(message) || "method" in message) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} answered with JSON that is not a JSON-RPC response`);
  }
  const refusal = messageRefusal(message);
  if (refusal !== undefined) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} answered with a JSON-RPC response MCP does not define: ${refusal}`);
  }
  return responseTo(who, message as unknown as JsonRpcResponse);
}

/**
 * `response`, a JSON-RPC response an upstream sent, read as the answer to
 * the request of cloister's: its id is the request's (`REQUEST_ID`), or it
 * has none, as an error says it could not read the request's (MCP's schema
 * leaves an error's id out then). A response to any other request is no
 * answer to this one, and is refused.
 */
function responseTo(who: string, response: JsonRpcResponse): JsonRpcResponse {
  if (response.id !== undefined && response.id !== REQUEST_ID) {
    throw new JsonRpcInvocationError(
      INTERNAL_ERROR,
      `${who} answered request ${REQUEST_ID} with the response to request ${boundedQuote(JSON.stringify(response.id))}`,
    );
  }
  return response;
}

/**
 * The data of a `message` event in an upstream's event stream, read as the
 * one JSON-RPC message MCP's transport writes in each: a JSON object, which
 * MCP's schema defines (`messageRefusal`). Anything else is refused, rather
 * than passed over: it says the upstream does not speak the transport.
 */
function streamedMessage(who: string, data: string): StreamedMessage {
  let message: unknown;
  try {
    message = JSON.parse(data);
  } catch (error) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} sent an event whose data is not JSON: ${errorText(error)}`);
  }
  if (!isRecord(message)) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} sent an event whose data is JSON that is not a JSON-RPC message`);
  }
  const refusal = messageRefusal(message);
  if (refusal !== undefined) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, `${who} sent a JSON-RPC message MCP does not define: ${refusal}`);
  }
  return message as unknown as StreamedMessage;
}

/** What a refusal says of an answer's Content-Type. */
function typeText(type: ContentType): string {
  if (type.kind === "absent") return "no Content-Type";
  if (type.kind === "unread") return `the Content-Type ${boundedQuote(JSON.stringify(type.value))}, which is no MIME type`;
  return `the media type ${boundedQuote(type.essence)}`;
}

/** What a caught value says: an error's message, or the value as text. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

