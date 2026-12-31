/**
 * Generic HTTP-forwarding ToolBackend, parameterized by spec.
 *
 * Spec fields (`HttpForwardBackend`, manifest/cluster.capnp):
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
 *   - `vaultService`    — in place of those two, the name of the vault service
 *                         that makes each request to the upstream, with the
 *                         credential the upstream asks for
 *                         (`vaulted-upstream.ts`, ADR-0092).
 *   - `tools`           — Asserted catalog (overrides Derived on collision)
 *   - `dynamicTools`    — when true, fetch `tools/list` from upstream, every
 *                         page of it, and merge with Asserted (ADR-0006).
 *                         Cached with 60s TTL.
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
 *                         Required for a server that keeps sessions (mache,
 *                         rosary), which refuses a request that names none.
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
 * matching Fetcher) keep their existing fetch-injection behavior. A backend
 * that names a vault service is given the gateway's vault instead, and none of
 * its requests goes through the fetcher.
 */

import * as z from "zod";

import { isRecord, ownMember } from "../../wire/json-object.ts";
import type { OriginSet } from "../../wire/origin.ts";
import type { Env, JsonRpcResponse, McpTool } from "../../types.ts";
import {
  CLOISTER_INFO,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  JsonRpcInvocationError,
  META_CLIENT_CAPABILITIES_KEY,
  META_PROTOCOL_VERSION_KEY,
  SESSIONLESS_PROTOCOL_VERSION,
  answersInput,
  boundedQuote,
  definitionRefusal,
  httpRefusal,
  missingCapabilityRefusal,
  missingClientCapability,
  upstreamBodyText,
  upstreamCallResult,
  upstreamHttpRefusal,
  upstreamRpcRefusal,
  type CallContext,
  type ClientInput,
  type RequestContext,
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
import type { AfterAnswer } from "../../router.ts";
import type { HttpForwardBackend, ProtocolMode } from "../types.ts";
import { ProxyToolNames, toolsFromSpecs } from "../spec.ts";
import { ANONYMOUS_PEER, getRoots } from "../../routes/roots-state.ts";
import { SHARED_ASK_MS, SharedAsk } from "./shared-ask.ts";
import { boundWay, type MadeFor, type Upstream, type UpstreamWay } from "./upstream.ts";
import { NotSent, vaultedWay, type BackendVault } from "./vaulted-upstream.ts";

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

/** One page of an upstream's `tools/list`. */
interface ToolsPage {
  /** Each entry, read by MCP's Tool before the gateway lists it (`listedTool`). */
  readonly entries: readonly unknown[];
  /** Until when the upstream says the page is fresh, where it says so. */
  readonly freshUntil?: number;
  /** The cursor the next page is asked for by, empty where this one is the last. */
  readonly next: string;
}

/**
 * The page `result` holds, which an upstream has just answered `tools/list`
 * with. A result that lists no tools is refused.
 *
 * MCP has a page that others may follow give the cursor the next is asked for
 * by, as text (`nextCursor`). One that gives none is the last, and so is one
 * that gives null or the empty text, which a server that writes every member of
 * a result writes for one it has no value for. Any other value says that there
 * is more and not how to ask for it, so it is refused.
 */
function toolsPage(result: unknown): ToolsPage {
  const entries = ownMember(result, "tools");
  if (!Array.isArray(entries)) {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, "upstream tools/list answered with a result that lists no tools");
  }
  const next = ownMember(result, "nextCursor") ?? "";
  if (typeof next !== "string") {
    throw new JsonRpcInvocationError(INTERNAL_ERROR, "upstream tools/list answered with a nextCursor that is not text");
  }
  // MCP's CacheableResult has a `ttlMs` be whole milliseconds, and never negative.
  const ttlMs = ownMember(result, "ttlMs");
  const says = typeof ttlMs === "number" && Number.isSafeInteger(ttlMs) && ttlMs >= 0;
  return { entries, next, ...(says ? { freshUntil: Date.now() + ttlMs } : {}) };
}

const DERIVED_TTL_MS = 60_000;

/** Legacy MCP-spec wire version (`initialize` lifecycle). */
const LEGACY_PROTOCOL_VERSION = "2024-11-05";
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

/** A session with the upstream, by the id it gave, or by none: an upstream that keeps no sessions gives none, and is not greeted again. */
interface Session {
  readonly id: string | null;
}

/**
 * What a request to the upstream goes by: who it is made for, the revision it
 * is written for and, on the legacy one, the session it is sent in, where the
 * declaration asks for one.
 */
interface Terms {
  readonly madeFor: MadeFor;
  readonly mode: Revision;
  readonly session?: Session;
}

/** An upstream's answer, and what the request it answers went by. */
interface Asked {
  readonly res: Response;
  readonly terms: Terms;
}

export class McpProxyToolBackend implements ToolBackend {
  private readonly spec: HttpForwardBackend;

  private readonly handlesPrefix: string;

  /**
   * How each request reaches the upstream, by the way the declaration gives.
   * Each refresh or invoke resolves the upstream from its `env`, and then
   * sends each request with who it is made for (`Upstream`, `upstream.ts`),
   * whether the bytes go through a workerd Service binding, the global
   * `fetch()` of the URL a variable holds, or the vault.
   */
  private readonly way: UpstreamWay;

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

  /** The listing of the upstream's tools, which each client's `tools/list` needs. */
  private readonly listing = new SharedAsk<void>("the upstream listed no tools");

  /** Whether the last listing begun has listed no tools, when each `tools/list` that finds none in flight begins another. */
  private listingFailed = false;

  /**
   * The session requests are sent in, when `requiresSession` is set. Null until
   * one is opened (`openSession`). One the upstream refused a request in stays
   * until another is open, so a peer that cannot have one opened takes none
   * from the others' calls.
   *
   * Always null in sessionless mode (SEP-2567 removed sessions).
   */
  private session: Session | null = null;

  /** The opening of a session, which each client's calls need. */
  private readonly opening = new SharedAsk<Session>("the upstream opened no session");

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
    vault?: BackendVault,
  ) {
    this.spec = spec;
    this.handlesPrefix = handlesPrefix;
    this.way = "vaultService" in spec ? vaultedWay(spec.vaultService, vault) : boundWay(spec, fetchImpl);
    this.assertedTools = toolsFromSpecs(spec.tools);
    this.assertedNames = new Set(this.assertedTools.map(t => t.name));
    this.protocolMode = spec.protocolMode;
    this.names         = new ProxyToolNames(handlesPrefix, spec);
  }

  /**
   * ADR-0065 phase 2 / threat model §21 — the origins of what this backend's
   * upstream answers: the endpoint cloister asks, which it vouches for, and
   * the sources that endpoint does not name (`upstreamOrigins`).
   *
   * Every way is operator-declared and none is caller-steerable (§21.2): the
   * service-binding name, the URL var and the vault service all come from the
   * declaration, and no tool argument reaches any. lint:binding-parity holds
   * each binding on the deployment path that binds it, as the kind it is read
   * as (ADR-0090 §8, amended 2026-12-09).
   *
   * Returns an EMPTY set when there is no upstream to ask: a backend that
   * cannot dial has ingested nothing, and an empty set derives origin-unknown
   * rather than asserting a source that was never contacted.
   */
  contentOrigin(env: Env): OriginSet {
    return this.way.origins(env);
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

  async refreshTools(env: Env, { peerFp, ctx }: RequestContext): Promise<void> {
    if (!this.spec.dynamicTools) return;
    if (Date.now() - this.fetchedAt < DERIVED_TTL_MS) return;

    const list = (): Promise<void> => {
      // Every client shares a listing, and none can have one that succeeds
      // asked for again in the minute it is kept, so it is made for the
      // backend. One that failed is asked for again by each client that comes,
      // so it is made for that one's peer (ADR-0092 §4).
      const madeFor: MadeFor = this.listingFailed && peerFp !== ANONYMOUS_PEER ? { peerFp } : "backend";
      this.listingFailed = true; // until the upstream has listed its tools
      return this.fetchUpstreamTools(env, madeFor, ctx);
    };
    // A listing that fails leaves the tools as they were (the asserted ones
    // alone, until one succeeds), and is recorded with why: the client's
    // tools/list is answered all the same, so nothing else says it failed.
    try {
      await this.shared(this.listing, list, ctx);
    } catch (error) {
      logEvent("warn", { target: "mcp_proxy", op: "list_tools", outcome: "failed", ...this.upstreamFields(), err: error });
    }
  }

  /**
   * What comes of the ask in flight in `asks` or, when there is none, of `ask`,
   * begun for the client's request that `ctx` is of. The vault holds each
   * request to the budget of whom it is made for, so one that waited on an ask
   * refused for another's begins its own.
   */
  private async shared<T>(asks: SharedAsk<T>, ask: () => Promise<T>, ctx: AfterAnswer): Promise<T> {
    for (;;) {
      let own = false;
      try {
        return await asks.outcome(() => { own = true; return ask(); }, ctx);
      } catch (error) {
        if (own || !(error instanceof NotSent)) throw error;
      }
    }
  }

  /**
   * What names this backend's upstream in a record: its prefix, and the
   * bindings or the vault service it is declared to reach the upstream
   * through, by name. The address a binding holds is never written.
   */
  private upstreamFields(): Record<string, string> {
    return { prefix: this.handlesPrefix, ...this.way.named };
  }

  /**
   * The refusal of what needs the upstream when none resolves. It names what
   * is not bound, so an operator can tell what wasn't wired; `cannot` says
   * what could not be done.
   */
  private noUpstream(cannot: string): JsonRpcInvocationError {
    return new JsonRpcInvocationError(INTERNAL_ERROR, `manifest: ${this.way.missing} — cannot ${cannot}`);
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
   * The headers of a request that goes by `terms`. On `next` every request
   * carries `MCP-Protocol-Version` (SEP-2575) and never `Mcp-Session-Id`
   * (SEP-2567). On `current` it carries the id of the session it is sent in,
   * where the upstream gave one.
   */
  private requestHeaders({ mode, session }: Terms): Record<string, string> {
    const h = messageHeaders();
    if (mode === "next") h["MCP-Protocol-Version"] = SESSIONLESS_PROTOCOL_VERSION;
    else if (session?.id) h["Mcp-Session-Id"] = session.id;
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
   * List the upstream's tools, every page of them, and store them
   * (`captureDerivedTools`; ADR-0006, amended 2026-12-31). A listing that fails
   * throws why: no upstream bound, a request that got no answer, a refusal
   * (`upstreamHttpRefusal`, `upstreamRpcRefusal`), an answer that is not a
   * JSON-RPC response with a list of tools (`toolsPage`), or pages that do not
   * end.
   */
  private async fetchUpstreamTools(env: Env, madeFor: MadeFor, ctx: AfterAnswer): Promise<void> {
    const up = this.way.upstream(env);
    if (!up) throw this.noUpstream(`list ${this.handlesPrefix}* tools`);
    // No request waits for a listing longer (`SharedAsk`).
    const waitedUntil = Date.now() + SHARED_ASK_MS;

    // Sessionless path — no initialize handshake, no session header.
    // `server/discover` is the SEP-2575 catalog-introspection RPC; we
    // call it as a sanity check (its response carries the upstream's
    // supportedVersions + capabilities, which we ignore today but will
    // surface through `/.well-known/mcp-registry/` once Phase 3 lands).
    // Then we POST `tools/list` with the same per-request `_meta`.
    let mode = this.effectiveMode();
    if (mode === "next" && !(await this.doDiscover(up, { madeFor, mode }))) {
      // `auto` alone: a sticky downgrade.
      this.sessionlessDowngraded = true;
      mode = "current";
    }

    const pages: ToolsPage[] = [];
    const given = new Set<string>();
    let cursor = "";
    do {
      if (Date.now() >= waitedUntil) {
        throw new JsonRpcInvocationError(INTERNAL_ERROR, `upstream tools/list had not given its last page in ${SHARED_ASK_MS / 1000} s`);
      }
      const page = await this.fetchToolsPage(up, madeFor, mode, ctx, cursor);
      // A cursor is a place in the listing, so one that comes again leads back
      // to a page that is read already.
      if (given.has(page.next)) {
        throw new JsonRpcInvocationError(INTERNAL_ERROR, "upstream tools/list answered with a nextCursor it had given before, so its pages do not end");
      }
      pages.push(page);
      given.add(page.next);
      cursor = page.next;
    } while (cursor !== "");
    this.captureDerivedTools(pages);
  }

  /** The page of the upstream's `tools/list` that `cursor` asks for, or its first where `cursor` is empty. */
  private async fetchToolsPage(up: Upstream, madeFor: MadeFor, mode: Revision, ctx: AfterAnswer, cursor: string): Promise<ToolsPage> {
    const from = cursor === "" ? undefined : { cursor };
    const { res, terms } = await this.ask(up, madeFor, mode, ctx, {
      jsonrpc: "2.0", id: REQUEST_ID, method: "tools/list",
      params: mode === "next" ? { _meta: this.sessionlessMeta(), ...from } : from,
    });
    if (!res.ok) throw await upstreamHttpRefusal("upstream tools/list", res);
    // Every client is listed these tools, so none has roots to tell of here.
    const answer = await this.answer("upstream tools/list", res, up, terms, ANONYMOUS_PEER);
    if (answer.error !== undefined) throw upstreamRpcRefusal("upstream tools/list", answer.error);
    return toolsPage(answer.result);
  }

  /**
   * POST `message` to the upstream with the headers `terms` give it
   * (`requestHeaders`), written as every message of cloister's that names a
   * method is (`messageInit`, src/mcp-client.ts), for whom `terms` name.
   */
  private postJson(up: Upstream, terms: Terms, message: ClientMessage): Promise<Response> {
    return up.fetch(messageInit(message, this.requestHeaders(terms)), terms.madeFor);
  }

  /**
   * The upstream's answer to `message`, a request made for `madeFor` on the
   * revision `mode` names. An upstream that refuses one sent in a session may
   * have let go of the session, as one does that starts again or drops the
   * oldest, so it is asked once more in another, and the caller is spared the
   * blip.
   */
  private async ask(up: Upstream, madeFor: MadeFor, mode: Revision, ctx: AfterAnswer, message: ClientMessage): Promise<Asked> {
    let terms: Terms = mode === "next" ? { madeFor, mode } : await this.legacyTerms(up, madeFor, ctx);
    let res = await this.postJson(up, terms, message);
    if (res.status >= 400 && terms.session !== undefined) {
      await res.body?.cancel();
      terms = await this.legacyTerms(up, madeFor, ctx, terms.session);
      res = await this.postJson(up, terms, message);
    }
    return { res, terms };
  }

  /**
   * What a request made for `madeFor` on the legacy revision goes by. Where the
   * declaration asks for a session, that is the one held, unless it is
   * `refused`, the one the upstream refused the request in, and else one opened
   * for `madeFor`, whose request needs it.
   */
  private async legacyTerms(up: Upstream, madeFor: MadeFor, ctx: AfterAnswer, refused?: Session): Promise<Terms> {
    if (!this.spec.requiresSession) return { madeFor, mode: "current" };
    const session = this.session !== null && this.session !== refused
      ? this.session
      : await this.shared(this.opening, () => this.openSession(up, madeFor), ctx);
    return { madeFor, mode: "current", session };
  }

  /**
   * Until when the upstream says its last listing is fresh (SEP-2549 /
   * cloister-db6ac8): the earliest any page of it says. Undefined where none
   * says: silence is not a claim.
   */
  private freshUntil: number | undefined;

  /**
   * What is left of that time. The gateway keeps a listing for a minute
   * whatever its upstream says of it, so a client can be given it at any age.
   */
  listingTtlMs(): number | undefined {
    return this.freshUntil === undefined ? undefined : Math.max(0, this.freshUntil - Date.now());
  }

  /**
   * Store the tools `pages`, a whole listing, lists in the Derived cache, by
   * upstream name. Until a listing succeeds `tools()` returns the Asserted
   * fallback. Each entry is stored as `listedTool` reads it, and one it
   * refuses, or whose name another entry of the listing also gives, is left
   * out and recorded with why.
   *
   * The entries stored are the ones the backend claims
   * (`ProxyToolNames.claims`): those its `claims` names or, with none, each
   * whose listed name starts with its prefix. So in the
   * multi-backend-per-upstream shape (P3 resolver), where each backend sees
   * the same upstream `tools/list`, each stores its own slice.
   */
  private captureDerivedTools(pages: readonly ToolsPage[]): void {
    const listed = pages.flatMap((page) => page.entries);

    // A call is routed by its tool's name, so a name the listing gives two
    // entries names neither: which of them the upstream runs is its own.
    const listings = new Map<string, number>();
    for (const entry of listed) {
      const name = entryName(entry);
      if (name !== undefined) listings.set(name, (listings.get(name) ?? 0) + 1);
    }

    const next = new Map<string, McpTool>();
    // Each problem once, with the entries it left out, by place and name: a
    // problem's words can be many times the size of the entry they are about.
    const leftOut = new Map<string, Array<{ index: number; name?: string }>>();
    listed.forEach((entry, index) => {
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
    const said = pages.flatMap(({ freshUntil }) => freshUntil ?? []);
    this.freshUntil = said.length > 0 ? Math.min(...said) : undefined;
    this.fetchedAt = Date.now();
    this.listingFailed = false;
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
  private async doDiscover(up: Upstream, terms: Terms): Promise<boolean> {
    const res = await this.postJson(up, terms, {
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
   * MCP Streamable HTTP `initialize` handshake, made for `madeFor`: the
   * session it opens, by the upstream's `Mcp-Session-Id` response header. Once
   * the upstream has taken the whole handshake, the session is held for
   * every request that needs one. Those that need one at once share one
   * handshake (`opening`).
   *
   * Legacy-only — sessionless mode skips this entirely.
   */
  private async openSession(up: Upstream, madeFor: MadeFor): Promise<Session> {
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
    // The request asks for a session, so it is sent in none. What is sent
    // after it goes in the one its answer names.
    const res = await this.postJson(up, { madeFor, mode: "current" }, innerReq);
    if (!res.ok) throw await upstreamHttpRefusal("upstream initialize", res);
    const session: Session = { id: res.headers.get("mcp-session-id") || null };
    const terms: Terms = { madeFor, mode: "current", session };
    // ── Step 2: read the answer ─────────────────────────────────────────
    //
    // As every answer is read (`answer`): a refusal is the upstream's, and a
    // result must name the protocol version the upstream chose. Every peer's
    // calls may be sent in the session, so no peer has roots to tell of here,
    // whoever it is opened for.
    const answer = await this.answer("upstream initialize", res, up, terms, ANONYMOUS_PEER);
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
    // aborts the handshake; the session is unusable and downstream
    // callers see the throw, which is the explicit failure mode we want.
    if (result.data.protocolVersion !== LEGACY_PROTOCOL_VERSION) {
      throw new JsonRpcInvocationError(
        INTERNAL_ERROR,
        `upstream protocolVersion mismatch: got ${boundedQuote(result.data.protocolVersion)}, expected ${LEGACY_PROTOCOL_VERSION}`,
      );
    }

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
    //
    // No `id` field — this is a notification, not a request. Notifications
    // in MCP carry params (optional) but no id. mark3labs/mcp-go and the
    // spec both treat presence of `id` as marking a request, not a
    // notification.
    const notifyRes = await this.postJson(up, terms, { jsonrpc: "2.0", method: "notifications/initialized" });
    // A server that accepts a notification answers 202 Accepted with no
    // body (some answer 200 with an empty one), and one that cannot accept
    // it answers an HTTP error status (MCP's Streamable HTTP transport). A
    // refusal leaves the session uninitialized, so the handshake fails with
    // it. An accepted answer's body is let go of unread, so the connection
    // is freed.
    if (!notifyRes.ok) throw await upstreamHttpRefusal("upstream notifications/initialized", notifyRes);
    await notifyRes.body?.cancel();
    // The upstream has the whole handshake, so other requests may be sent in
    // the session.
    this.session = session;
    return session;
  }

  /** Carried where the upstream is spoken to on the sessionless revision, which defines the result that asks (`invoke`). */
  readonly carriesInput = true;

  async invoke(
    toolName: string,
    args: Record<string, unknown>,
    env: Env,
    { peerFp, ctx, input }: CallContext,
  ): Promise<ToolResult> {
    const up = this.way.upstream(env);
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
    let asked = await this.sendCall(up, mode, call, input, { peerFp }, ctx);
    if (mode === "next" && asked.res.status >= 400) {
      const text = await upstreamBodyText(asked.res);
      const missing = missingClientCapability(asked.res.status, text);
      if (missing !== undefined) throw missingCapabilityRefusal("upstream", missing, input);
      // Under "auto" any other refusal is the protocol-downgrade signal: the
      // call is made once more with the legacy lifecycle. In "next" mode (no
      // auto fallback configured) it surfaces as an upstream HTTP failure, and
      // so does one of a call that brings answers: the upstream asked for
      // them, in a result only the sessionless revision has.
      if (this.protocolMode !== "auto" || answersInput(input)) throw httpRefusal("upstream", asked.res.status, text);
      this.sessionlessDowngraded = true;
      mode = "current";
      asked = await this.sendCall(up, mode, call, input, { peerFp }, ctx);
    }

    const { res, terms } = asked;
    if (!res.ok) throw await upstreamHttpRefusal("upstream", res);

    // The answer is read as every answer is (`answer`): one JSON object, or
    // an event stream in which the upstream's requests of cloister are
    // answered as they come, for the peer the call is made for.
    const body = await this.answer("upstream", res, up, terms, peerFp);
    if (body.error !== undefined) throw upstreamRpcRefusal("upstream", body.error);

    return upstreamCallResult("upstream", body.result, mode === "next" ? input : undefined);
  }

  /**
   * `call`, made for `madeFor` on the revision `mode` names. On the sessionless
   * one it says what the client can be asked for, and carries what the client
   * answers; the legacy one has neither. A request that gets no answer throws
   * what kept it from one, and one that was never sent, why.
   */
  private async sendCall(
    up: Upstream,
    mode: Revision,
    call: { name: string; arguments: Record<string, unknown> },
    input: ClientInput | undefined,
    madeFor: MadeFor,
    ctx: AfterAnswer,
  ): Promise<Asked> {
    const { capabilities, ...answers } = input ?? { capabilities: {} };
    const params = mode === "next" ? { ...call, ...answers, _meta: this.sessionlessMeta(capabilities) } : call;
    try {
      return await this.ask(up, madeFor, mode, ctx, { jsonrpc: "2.0", id: REQUEST_ID, method: "tools/call", params });
    } catch (e) {
      if (e instanceof NotSent) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      throw new JsonRpcInvocationError(INTERNAL_ERROR, `upstream unreachable: ${msg}`);
    }
  }

  /**
   * The JSON-RPC response `res`, an upstream's 2xx answer to a request of
   * cloister's, holds, read as every answer of an upstream's is
   * (`readAnswer`, src/mcp-client.ts). Each request the upstream makes of
   * cloister in an event stream is answered as it comes, by the terms the
   * request of cloister's went by and for `peerFp`, whose roots an upstream may
   * ask for (`handleReverseRpc`).
   */
  private answer(who: string, res: Response, up: Upstream, terms: Terms, peerFp: string): Promise<JsonRpcResponse> {
    return readAnswer(who, res, (request) => this.handleReverseRpc(request, up, terms, peerFp), this.record());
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
   * `notifications/roots/list_changed`. Inside a request that serves every
   * peer there is no calling peer, as in a call no lease names one for.
   *
   * Anything else surfaces as a `-32601 method not found` (`methodNotFound`)
   * so the upstream doesn't hang waiting for a response.
   *
   * The response is POSTed on its own to the same upstream, by the terms of the
   * request the upstream is answering (in its session, on the legacy revision),
   * as MCP's Streamable HTTP has a client send one (`sendResponse`,
   * src/mcp-client.ts), which records an upstream that does not accept it.
   */
  private async handleReverseRpc(request: ServerRequest, up: Upstream, terms: Terms, peerFp: string): Promise<void> {
    const response: JsonRpcResponse = request.method === "roots/list"
      ? { jsonrpc: "2.0", id: request.id, result: { roots: getRoots(peerFp)?.roots ?? [] } }
      : methodNotFound(request);
    await sendResponse("upstream", request, response, (init) => up.fetch(init, terms.madeFor), this.requestHeaders(terms), this.record());
  }

  /**
   * Send `notifications/roots/list_changed` to the upstream, a notification,
   * which no answer is written to. The edge calls this when the external
   * client says its roots changed, once it has accepted that notification,
   * under the request's `waitUntil` (`fanOutRootsListChanged`,
   * src/routes/mcp.ts). It is made for `peerFp`, the peer whose roots changed,
   * and so is a session it finds none of.
   *
   * An upstream that cannot be told (none bound, no session, no answer, or
   * a refusal) is recorded, since nothing else says it was not told.
   *
   * The sessionless revision defines no such notification (2026-07-28's
   * ClientNotification is `notifications/cancelled` alone): a server on it
   * asks for the roots in a call that needs them, so an upstream the proxy
   * speaks that revision to is told nothing.
   */
  async notifyRootsChanged(env: Env, { peerFp, ctx }: RequestContext): Promise<void> {
    if (this.effectiveMode() === "next") return;
    const up = this.way.upstream(env);
    if (!up) {
      logEvent("warn", {
        target: "mcp_proxy", op: "notify_roots_changed", outcome: "failed", ...this.upstreamFields(),
        err: this.noUpstream(`tell the upstream of ${this.handlesPrefix}* tools that the roots changed`),
      });
      return;
    }
    try {
      const terms = await this.legacyTerms(up, { peerFp }, ctx);
      const res = await this.postJson(up, terms, { jsonrpc: "2.0", method: "notifications/roots/list_changed" });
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
