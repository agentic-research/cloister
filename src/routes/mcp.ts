/**
 * MCP edge route — JSON-RPC over POST /mcp, the one method it serves.
 *
 * Owns:
 *   - JSON-RPC lifecycle (initialize, ping, tools/list, tools/call)
 *   - each notification a client sends: accepted with 202, never answered
 *   - Sessionless protocol surface (SEP-2575 + SEP-2567): per-request
 *     `MCP-Protocol-Version` header + `_meta` block, `server/discover`.
 *     ADR-0015 Phase 2. No `subscriptions/listen`: see SERVER_CAPABILITIES.
 *   - tools/list aggregation across registered ToolBackends
 *   - tools/call dispatch to the first backend that handles(name)
 *   - every other method: 405, naming POST (`methodNotAllowed`)
 *
 * Does NOT own:
 *   - HTTP transport multiplexing (that is the Router's job)
 *   - any specific tool family — backends are passed in
 *
 * Dual-protocol support (ADR-0015 Phase 2 / cloister-a35fdb):
 *   The route detects protocol version per-request from the
 *   `MCP-Protocol-Version` HTTP header. Absent ⇒ legacy 2025-11-25
 *   lifecycle (current path: `initialize` + sessions). Present ⇒
 *   sessionless (SEP-2575): every request carries inline `_meta`
 *   clientInfo / clientCapabilities / protocolVersion, capability
 *   introspection is `server/discover`, no `initialize` is honored
 *   under sessionless mode.
 *
 *   The lease pipeline (ADR-0007) authenticates every request
 *   independently, so removing the `initialize` handshake does NOT
 *   weaken authentication — see docs/security/threat-model.md §6.
 */

import type { AfterAnswer, EdgeRoute } from "../router.ts";
import type { OriginSet } from "../wire/origin.ts";
import type { Env, JsonRpcId, JsonRpcNotification, JsonRpcRequest, JsonRpcResponse, McpTool } from "../types.ts";
import { okResponse, errResponse } from "../types.ts";
import {
  HEADER_MISMATCH,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  JsonRpcInvocationError,
  METHOD_NOT_FOUND,
  PARSE_ERROR,
  UNSUPPORTED_PROTOCOL_VERSION,
  clientMessageDefinition,
  definitionRefusal,
  isRecord,
  valueResult,
  writtenToolResult,
  type ToolBackend,
} from "../backends.ts";
import { pickAllowedOrigin } from "../cors.ts";
import { logEvent } from "../obs/log.ts";
import {
  gateAndVerify,
  leaseErrorResponse,
  type VerifiedLease,
} from "./lease-middleware.ts";
import { LEASE_ALONE, scopeOf, type LeaseNeed } from "./lease-scope.ts";
import {
  attachReceipt,
  buildEmissionContext,
} from "./receipt-emitter.ts";
import { runBeadCreateOrchestrator } from "./bead-create-orchestrator.ts";
import {
  ANONYMOUS_PEER,
  clearRoots,
  setCapability,
  setRoots,
  type Root,
} from "./roots-state.ts";
import { McpProxyToolBackend } from "../manifest/backends/mcp-proxy.ts";
import { bodyText } from "../wire/body-text.ts";
import { boundedBody } from "../wire/bounded-body.ts";

/**
 * The most bytes of a call's body the edge reads: the bound the MCP
 * TypeScript SDK's Streamable HTTP transport holds a request body to
 * (`DEFAULT_MAX_REQUEST_BODY_SIZE`, 4 MiB, `server/requestBody.js`), so a
 * client the SDK serves sends no larger call. The edge reads a body before
 * the lease is checked, since the lease signs it.
 */
export const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

/** What a body over the bound is answered with: the SDK's message, 413 and -32000. */
const PAYLOAD_TOO_LARGE = `Payload Too Large: Request body must not exceed ${MAX_REQUEST_BODY_BYTES} bytes`;


/**
 * Sessionless MCP protocol version — SEP-2575 + SEP-2567 path. Returned in
 * `server/discover` responses.
 *
 * This was provisional while SEP-2575 was in flight, alongside a
 * `2026-XX-XX` placeholder that in-flight peers had negotiated before the
 * spec shipped. The revision has now shipped, and LLO v0.13.0 derives all 21
 * method constants from the verified 2026-07-28 bytes (failing compilation on
 * a digest mismatch), so the placeholder no longer names anything real —
 * accepting it would only widen the inbound surface. Removed with its
 * transition test, per the removal condition recorded here.
 */
const SESSIONLESS_PROTOCOL_VERSION = "2026-07-28";

const SERVER_INFO = { name: "cloister", version: "0.1.0" } as const;

/**
 * HTTP header for per-request protocol-version negotiation (SEP-2575 +
 * SEP-2243 HTTP standardization). Presence flips the dispatch to the
 * sessionless path.
 */
const PROTOCOL_VERSION_HEADER = "mcp-protocol-version";

// ── Mcp-Method / Mcp-Name agreement (SEP-2243 / cloister-da49a6) ──────────
//
// MCP 2026-07-28 requires these headers on Streamable HTTP POST so
// intermediaries can route and meter without parsing bodies. Cloister's trust
// decisions derive from the SIGNED body — `canonicalRequestBytes` covers
// method+url+ts+nonce+body, and the headers are not in it — so here they are
// ADVISORY: if present they must agree with the body; disagreement rejects
// with the spec's HeaderMismatchError (`HEADER_MISMATCH`, -32020, read from
// MCP's schema) BEFORE the lease gate does any work. The seam
// this closes: a request ROUTED as one method but SCOPE-CHECKED as another
// (`requestNeed` reads the body). Absence is tolerated — the headers are
// a client obligation, and rejecting their absence buys no trust because the
// body is what's signed either way.
const MCP_METHOD_HEADER = "mcp-method";
const MCP_NAME_HEADER   = "mcp-name";

// ── What a request needs of a lease (interlace-spec 0.2.0-draft SCOPES.md §4) ──

/** The methods the edge serves, on either revision: `dispatch` answers each, and no other. */
type ServedMethod = "initialize" | "ping" | "server/discover" | "tools/list" | "tools/call";

/**
 * What each method the edge serves needs of a lease (SCOPES.md §4). A method
 * that acts on something a scope names needs that scope: `tools/call` calls
 * the tool its params name, for the repository its arguments name. Every
 * other method the edge serves acts on nothing a scope names, so a valid
 * lease is enough. `dispatch` answers the methods this table keys and no
 * other, and a method it answers that the table does not key fails to
 * compile there, so a method the edge comes to serve states its need here.
 */
const METHOD_NEEDS: { readonly [M in ServedMethod]: (params: unknown) => LeaseNeed } = {
  "initialize":      () => LEASE_ALONE,
  "ping":            () => LEASE_ALONE,
  "server/discover": () => LEASE_ALONE,
  "tools/list":      () => LEASE_ALONE,
  "tools/call":      toolCallNeed,
};

/** Whether the edge serves `method`, on either revision. */
function isServedMethod(method: string): method is ServedMethod {
  return Object.hasOwn(METHOD_NEEDS, method);
}

/**
 * What a request needs of a lease (SCOPES.md §4): its method's need, for a
 * method the edge serves, and a valid lease alone for any other, which the
 * edge answers not found, acting on nothing.
 */
export function requestNeed(method: string, params: unknown): LeaseNeed {
  return isServedMethod(method) ? METHOD_NEEDS[method](params) : LEASE_ALONE;
}

/**
 * What a `tools/call` needs (SCOPES.md §4): `tool:<name>:<repository>`, for
 * the tool its params name and the repository its arguments' `repo` names. A
 * call that names either by no text names every value at that place: its
 * component is "*", which only a scope with "*" there covers.
 */
function toolCallNeed(params: unknown): LeaseNeed {
  const name = isRecord(params) ? params.name : undefined;
  const args = isRecord(params) ? params.arguments : undefined;
  return scopeOf("tool", [name, isRecord(args) ? args.repo : undefined]);
}

/**
 * The `id` an answer carries. A request whose own the edge cannot read (a
 * body too large to read, or one that is not JSON) or that has none (a
 * notification) is answered on the legacy revision with JSON-RPC 2.0's
 * `null` (§5). MCP's 2026-07-28 schema has no null id: a RequestId is a
 * string or an integer, and an error response may leave its `id` out, so the
 * sessionless revision leaves it out (ADR-0015, amended 2026-12-23).
 */
function answerId(id: JsonRpcId | undefined, sessionless: boolean): JsonRpcId | undefined {
  if (id !== undefined && id !== null) return id;
  return sessionless ? undefined : null;
}

/** An answer the edge writes to a message it refuses before it dispatches: its body and HTTP status. */
interface Refusal {
  body:   JsonRpcResponse;
  status: number;
}

/**
 * A message the edge has read: a notification when it has no `id` member
 * (JSON-RPC 2.0 §4.1, `isNotification`), which no answer is written to, and
 * a request when it has one.
 */
type Message =
  | { kind: "request"; req: JsonRpcRequest }
  | { kind: "notification"; note: JsonRpcNotification };

/** A message the edge has read, or the answer that refuses it. */
type ReadMessage = Message | { kind: "refused"; refusal: Refusal };

/** Whether `parsed` is a notification as JSON-RPC 2.0 has it (§4.1): an object with no `id` member. */
function isNotification(parsed: unknown): boolean {
  return isRecord(parsed) && !Object.hasOwn(parsed, "id");
}

/** `parsed`, a message whose envelope the edge has read, as a request or a notification. */
function asMessage(parsed: unknown): Message {
  return isNotification(parsed)
    ? { kind: "notification", note: parsed as JsonRpcNotification }
    : { kind: "request", req: parsed as JsonRpcRequest };
}

/** The `id` of a message the edge has read: a request's own, and none for a notification. */
function messageId(message: Message): JsonRpcId | undefined {
  return message.kind === "request" ? message.req.id : undefined;
}

/** The method and params of a message the edge has read. */
function messageBody(message: Message): JsonRpcRequest | JsonRpcNotification {
  return message.kind === "request" ? message.req : message.note;
}

/**
 * Reject when Mcp-Method / Mcp-Name disagree with the (signed) body, which
 * the caller has read as a JSON-RPC message.
 * @returns an error envelope to send, or null when consistent.
 */
export function validateMcpHeaders(
  request: Request,
  message: Message,
  sessionless: boolean,
): Refusal | null {
  const req = messageBody(message);
  const mismatch = (header: string, got: string, bodyValue: string): Refusal => ({
    status: 400,
    body: errResponse(
      answerId(messageId(message), sessionless),
      HEADER_MISMATCH,
      `HeaderMismatchError: ${header} header ${JSON.stringify(got)} disagrees with body ${JSON.stringify(bodyValue)}`,
    ),
  });

  const headerMethod = request.headers.get(MCP_METHOD_HEADER);
  if (headerMethod !== null && headerMethod !== req.method) {
    return mismatch("Mcp-Method", headerMethod, req.method);
  }

  const headerName = request.headers.get(MCP_NAME_HEADER);
  if (headerName !== null) {
    const bodyName = (req.params as { name?: unknown } | undefined)?.name;
    if (typeof bodyName === "string" && headerName !== bodyName) {
      return mismatch("Mcp-Name", headerName, bodyName);
    }
  }
  return null;
}

/**
 * Per-request `_meta` key under which sessionless clients declare their
 * own protocol version. Must match the HTTP header. Spec-defined under
 * the `io.modelcontextprotocol` namespace.
 */
const META_PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
/** Result-side `_meta` key: server identity on every sessionless result (SEP-2575 SHOULD). */
const META_SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";

/**
 * Capabilities cloister-as-server advertises. In sessionless mode these
 * are returned in `server/discover`; in legacy mode they are returned in
 * the `initialize` response. `tools` is the primitive cloister always
 * surfaces; future primitives (resources, prompts) are added here when
 * implemented.
 *
 * They name no list-changed notification, and the gateway delivers none:
 * it implements no `subscriptions/listen`, the 2026-07-28 stream that
 * carries them, so the method is answered as any it does not implement,
 * with MCP's MethodNotFoundError. A client re-reads a list when the `ttlMs`
 * of its last answer says to (ADR-0015, amended 2026-12-23).
 */
const SERVER_CAPABILITIES = { tools: {} } as const;

/**
 * Sessionless-protocol error data envelope per SEP-2575.
 * `UnsupportedProtocolVersionError` is returned when a client requests a
 * protocol version not in the gateway's `supportedProtocolVersions`
 * advertisement.
 */
interface UnsupportedProtocolVersionData {
  supported: readonly string[];
  requested: string;
}

export class McpEdgeRoute implements EdgeRoute {
  private readonly backends: readonly ToolBackend[];

  /**
   * Set of protocol versions this gateway accepts on the sessionless
   * surface. Built from the manifest's `supportedProtocolVersions` field
   * (or the runtime default if absent).
   */
  private readonly supportedVersions: readonly string[];

  constructor(
    backends: readonly ToolBackend[],
    supportedVersions?: readonly string[],
  ) {
    this.backends = backends;
    assertNoDuplicateToolNames(backends);
    // Runtime default — manifest is authoritative when set, otherwise the
    // sessionless revision ALONE.
    //
    // cloister-55d31c: `2024-11-05` used to be advertised beside it. SEP-2567
    // deleted sessions and SEP-2575 replaced the handshake, so the session-based
    // lifecycle is legacy, and the decision on this substrate is no legacy
    // posture. Line ~352 validates the declared header against this list, so
    // dropping the entry is what makes a 2024-11-05 request actually rejected
    // rather than merely undocumented.
    //
    // This is a BREAKING change to the served edge, deliberately: a client
    // pinned to 2024-11-05 now gets UnsupportedProtocolVersionError. It is
    // recoverable per-deployment — `supportedVersions` from the manifest wins
    // over this default, so an operator who must serve a pinned client can
    // declare it. Only the default moved.
    //
    // NOT touched: src/manifest/backends/mcp-proxy.ts still sends 2024-11-05 in
    // its `initialize` to UPSTREAMS. That is not legacy posture, it is interop
    // with servers cloister does not control (mache + rosary are
    // mark3labs/mcp-go); removing it there would break the handshake, exactly
    // as with requiresSession.
    this.supportedVersions =
      supportedVersions && supportedVersions.length > 0
        ? supportedVersions
        : [SESSIONLESS_PROTOCOL_VERSION];
  }

  match(request: Request): boolean {
    return new URL(request.url).pathname === "/mcp";
  }

  /** What the edge does once it has answered, it does under `ctx.waitUntil` (`AfterAnswer`). */
  async handle(request: Request, env: Env, ctx: AfterAnswer): Promise<Response> {
    if (request.method === "POST") return this.handlePost(request, env, ctx);
    return methodNotAllowed(request, env);
  }

  private async handlePost(request: Request, env: Env, ctx: AfterAnswer): Promise<Response> {
    const allowOrigin = pickAllowedOrigin(request, env.ALLOWED_ORIGINS);
    const nowMs = Date.now();

    // The `MCP-Protocol-Version` HTTP header marks a sessionless client
    // (SEP-2575). It is read before the body, since a body the edge cannot
    // read is answered as the client's revision writes the answer
    // (`answerId`).
    const headerVersion = request.headers.get(PROTOCOL_VERSION_HEADER);
    const sessionless = headerVersion !== null;

    // Read the body ONCE, and before the gate: the lease verifies its bytes
    // as they arrived (interlace-spec 0.1.0 §3.2), and dispatch reads their
    // text, as `request.text()` reads it (`bodyText`). No more of it than
    // MAX_REQUEST_BODY_BYTES is read, and a body over that bound is refused
    // as the MCP TypeScript SDK refuses one. A request whose body the edge
    // cannot read has no id it can answer with.
    const read = await boundedBody(request, MAX_REQUEST_BODY_BYTES);
    if (read.kind === "tooLarge") {
      return Response.json(errResponse(answerId(undefined, sessionless), -32000, PAYLOAD_TOO_LARGE), {
        status: 413,
        headers: { "Access-Control-Allow-Origin": allowOrigin },
      });
    }
    const body = read.bytes;
    const text = bodyText(body);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // lint-allow-silent: JSON.parse throws only a SyntaxError, for text that is not JSON, which PARSE_ERROR names (JSON-RPC 2.0 §5.1).
      return Response.json(errResponse(answerId(undefined, sessionless), PARSE_ERROR, "parse error"), {
        status: 400,
        headers: { "Access-Control-Allow-Origin": allowOrigin },
      });
    }

    // ── What the message is (ADR-0015, amended 2026-12-23) ───────────────
    //
    // Read BEFORE the lease gate: a message the edge cannot answer, or whose
    // routing headers lie about its body, must not cause any gate work, need
    // derivation, or counter writes (threat model §13.11). It is read as the
    // client's revision has it: the sessionless one by MCP's schema, every
    // method it defines by its definition whether the gateway serves it or
    // not, so an answer before the gate says nothing of what the gateway
    // serves; the legacy one by JSON-RPC 2.0.
    const message = headerVersion === null
      ? readLegacyMessage(request, parsed)
      : this.readSessionlessMessage(request, parsed, headerVersion);
    if (message.kind === "refused") {
      return Response.json(message.refusal.body, {
        status:  message.refusal.status,
        headers: { "Access-Control-Allow-Origin": allowOrigin },
      });
    }
    const { method, params } = messageBody(message);

    // Lease verification — ADR-0007 always-on auth. Skipped entirely
    // only with the gate off: dev mode with no authority (ADR-0053).
    // Production MUST set `INTERLACE_ROOT_PUBKEY` per ADR-0007 and the
    // threat model; with no authority outside dev mode every call is
    // refused. The skip is at deployment-binding granularity, NOT
    // per-request, so this is not the `INTERLACE_DEV_BYPASS` the audit
    // removed.
    //
    // When the gate is active, the verified `VerifiedLease` carries
    // cert+sig+scope+peerFp through to the dispatch path so the cross-DO
    // bead_create orchestrator (cloister-492c08) can write an attestation
    // row referencing the same cert that authorized the call.
    //
    // Sessionless protocol note (cloister-a35fdb / SEP-2575): the lease
    // pipeline is per-request and version-agnostic, so removing the
    // `initialize` handshake does NOT change the auth posture. See
    // docs/security/threat-model.md §"Sessionless protocol".
    // ADR-0053 (cloister-220c9d): one flow owns gate → verify → verdict. When
    // the gate is off (explicit dev opt-out) the request passes through with no
    // lease; a reject (auth failure, or prod fail-closed on an empty anchor)
    // returns here; a pass threads the verified lease into dispatch.
    //
    // What the request needs of a lease is the method's (`requestNeed`). A
    // notification needs a valid lease alone: it is never dispatched, so it
    // calls nothing, whatever its method (SCOPES.md §4).
    const need = message.kind === "notification" ? LEASE_ALONE : requestNeed(method, params);
    const verdict = await gateAndVerify(env, nowMs, { req: request, body, method, need });
    if (verdict.kind === "reject") {
      return withCors(leaseErrorResponse(answerId(messageId(message), sessionless), verdict.code, verdict.message), allowOrigin);
    }
    const lease: VerifiedLease | undefined = verdict.kind === "pass" ? verdict.lease : undefined;

    // ── A notification (JSON-RPC 2.0 §4.1; ADR-0015, amended 2026-12-23) ──
    //
    // No answer is written to a notification: Streamable HTTP has a server
    // accept one with 202 and no body. It is gated as a request is, so one
    // the gate refuses is refused as a request with no id is: an HTTP error,
    // with the id `answerId` writes for none. One it admits carries its
    // receipt (RECEIPTS.md §2.6), over the empty body (§2.1), with no content
    // origin.
    // It is never dispatched: a request's method sent with no `id` calls
    // nothing (`notify`).
    if (message.kind === "notification") {
      this.notify(message.note, env, lease, sessionless, ctx);
      const accepted = new Response(null, { status: 202, headers: { "Access-Control-Allow-Origin": allowOrigin } });
      return this.receipted(accepted, env, nowMs, lease, []);
    }

    const out = await this.dispatch(message.req, env, lease, nowMs, sessionless);

    // ── 2026-07-28 result shape (cloister-c8e3bd) ─────────────────────────
    //
    // Every RESULT on the sessionless surface carries the required
    // `resultType` ("complete" — cloister has no MRTR interim results yet,
    // cloister-db14c3) and the SHOULD-level `_meta` serverInfo. Done at this
    // single choke point so beads.ts and every future backend inherit it.
    // Deliberately sessionless-only: legacy 2025-11-25 responses stay
    // byte-shaped as before — that revision has no resultType. Errors are
    // untouched: resultType is a field of results, not error objects.
    if (sessionless && out.result !== undefined && out.result !== null
        && typeof out.result === "object" && !Array.isArray(out.result)) {
      const result = out.result as Record<string, unknown>;
      if (result.resultType === undefined) result.resultType = "complete";
      const meta = (result._meta ?? {}) as Record<string, unknown>;
      if (meta[META_SERVER_INFO_KEY] === undefined) meta[META_SERVER_INFO_KEY] = SERVER_INFO;
      result._meta = meta;
    }

    const answer = Response.json(out, {
      headers: { "Access-Control-Allow-Origin": allowOrigin },
    });
    return this.receipted(answer, env, nowMs, lease, this.originsForRequest(text, env));
  }

  /**
   * `response` with its Interlace-Receipt (cloister-ae713f / RECEIPTS.md
   * §2.1, §2.6), when the gate admitted the message it answers.
   *
   * The emission context is built per-request from env material (master
   * signing key, actor fingerprint, epoch). When the env binding is unset
   * (Phase 1 dev/test deployments per §8.2), buildEmissionContext returns
   * null and the response passes through unchanged.
   *
   * Per §2.6 the emit is only owed when admission happened — here that
   * means the lease was verified (otherwise the gate's refusal was returned
   * before). Unauthenticated mode (no INTERLACE_ROOT_PUBKEY) also skips
   * emission: no peer fingerprint, no §13.2 stake. `origins` are the content
   * origins the answer carries (ADR-0065).
   */
  private async receipted(
    response: Response,
    env:      Env,
    nowMs:    number,
    lease:    VerifiedLease | undefined,
    origins:  OriginSet,
  ): Promise<Response> {
    if (lease === undefined) return response;
    try {
      const ctx = await buildEmissionContext({
        env,
        nowMs,
        requestCanon: lease.requestCanon,
        nonce: lease.nonce,
      });
      // attachReceipt reads the body it signs, and signing can fail after
      // that read (a delegated signer can refuse the commitment). So it reads
      // a copy, and the answer written below when it fails is whole.
      if (ctx !== null) return await attachReceipt(response.clone(), { ...ctx, origins });
    } catch (error) {
      // Receipt emission failure is logged-but-not-fatal in Phase 1.
      // When the migration hits Phase 2 (peers enforce), this should
      // become a hard fail (return 500) — but that's a deploy-time
      // policy decision tracked in the spec's migration timeline (§8).
      logEvent("warn", { target: "mcp_edge", op: "attach_receipt", outcome: "failed", err: error });
    }
    return response;
  }

  /**
   * A message on the sessionless revision, read by MCP's schema in the order
   * the revision answers it (ADR-0015, amended 2026-12-23):
   *
   *  1. The revision the header names. One the edge does not serve is
   *     refused with UnsupportedProtocolVersionError (400), and nothing more
   *     is read: the message is written in a revision the edge does not read.
   *  2. The envelope. A message with an `id` member is read by MCP's
   *     JSONRPCRequest, one without by its JSONRPCNotification (JSON-RPC 2.0
   *     §4: a notification is a request with no `id`). One they refuse is no
   *     request, refused with InvalidRequestError (400) and no id, as an
   *     answer to a request whose id cannot be read has none (§5).
   *  3. The headers. One that disagrees with the body is refused with
   *     HeaderMismatchError (400), and so is a request whose `_meta` names a
   *     revision other than the header's, which MCP's RequestMetaObject says
   *     MUST match it. A notification's `_meta` names none.
   *  4. The message MCP defines for the method: the member of ClientRequest,
   *     or of ClientNotification, whose `method` it is. Each member defines
   *     `id`, `jsonrpc` and `method` as the envelope does, so what it refuses
   *     is the message's params: InvalidParamsError, a request's with its id
   *     as any answer to it, a notification's with none and HTTP 400, as
   *     Streamable HTTP refuses a notification the server cannot accept. A
   *     method MCP defines no message for is read by the envelope alone:
   *     dispatch answers a request for it, and a notification of it does
   *     nothing (`notify`).
   *
   * Every method MCP defines is read by its definition, served or not, so
   * nothing read here depends on what the gateway serves.
   */
  private readSessionlessMessage(request: Request, parsed: unknown, headerVersion: string): ReadMessage {
    const refused = (status: number, body: JsonRpcResponse): ReadMessage => ({ kind: "refused", refusal: { body, status } });

    if (!this.supportedVersions.includes(headerVersion)) {
      const data: UnsupportedProtocolVersionData = {
        supported: this.supportedVersions,
        requested: headerVersion,
      };
      return refused(400, errResponse(readableId(parsed), UNSUPPORTED_PROTOCOL_VERSION, "UnsupportedProtocolVersionError", data));
    }

    const envelope = isNotification(parsed) ? "JSONRPCNotification" : "JSONRPCRequest";
    const unread = definitionRefusal(envelope, parsed, "message");
    if (unread !== undefined) {
      return refused(400, errResponse(answerId(undefined, true), INVALID_REQUEST, `Invalid Request: the message is not MCP's ${envelope}: ${unread}`));
    }
    const message = asMessage(parsed);

    const mismatch = validateMcpHeaders(request, message, true)
      ?? (message.kind === "request" ? revisionMismatch(message.req, headerVersion) : null);
    if (mismatch !== null) return { kind: "refused", refusal: mismatch };

    const read = messageBody(message);
    const definition = clientMessageDefinition(message.kind === "request" ? "ClientRequest" : "ClientNotification", read.method);
    const invalid = definition === undefined ? undefined : definitionRefusal(definition, read, "message");
    if (invalid !== undefined) {
      const said = `Invalid params: the message is not MCP's ${definition}: ${invalid}`;
      return message.kind === "request"
        ? refused(200, errResponse(message.req.id, INVALID_PARAMS, said))
        : refused(400, errResponse(answerId(undefined, true), INVALID_PARAMS, said));
    }
    return message;
  }


  private async dispatch(
    req:         JsonRpcRequest,
    env:         Env,
    lease:       VerifiedLease | undefined,
    nowMs:       number,
    sessionless: boolean,
  ): Promise<JsonRpcResponse> {
    const peerFp = lease?.peerFp ?? ANONYMOUS_PEER;
    const method = req.method;
    if (!isServedMethod(method)) return errResponse(req.id, METHOD_NOT_FOUND, `method not found: ${method}`);
    switch (method) {
      case "initialize":
        // Per SEP-2575 sessionless clients MUST NOT call `initialize`.
        // Return -32601 to a sessionless caller; legacy clients get the
        // standard handshake response.
        if (sessionless) {
          return errResponse(req.id, METHOD_NOT_FOUND, "method not found: initialize (sessionless protocol)");
        }
        // ADR-0015 Phase 1: version negotiation. If the client requests
        // a protocolVersion outside our advertised set, return an error
        // rather than silently echoing back our own version (which is
        // what the pre-Phase-1 code did). The negotiated version is the
        // client's request when supported, falling back to our legacy
        // version when the client omits the field.
        {
          const params = (req.params ?? {}) as {
            protocolVersion?: string;
            capabilities?:    { roots?: { listChanged?: boolean } };
            roots?:           unknown;
          };
          const requested = params.protocolVersion;
          if (
            typeof requested === "string"
            && requested !== ""
            && !this.supportedVersions.includes(requested)
          ) {
            return errResponse(
              req.id,
              INVALID_REQUEST,
              `UnsupportedProtocolVersionError: requested=${requested} supported=${this.supportedVersions.join(",")}`,
            );
          }
          // ── MCP roots primitive (spec 2025-06-18) capture ───────────
          //
          // External clients declare `capabilities.roots` on initialize.
          // Some clients also include an inline `roots: [...]` array on
          // the initialize params (others wait for an upstream-initiated
          // `roots/list` request). We capture both; either path leaves
          // the per-peer cache populated for the reverse-RPC answerer
          // in mcp-proxy.ts.
          this.captureRootsFromInitialize(peerFp, params.capabilities?.roots, params.roots);
          return okResponse(req.id, {
            protocolVersion: requested ?? SESSIONLESS_PROTOCOL_VERSION,
            capabilities:    SERVER_CAPABILITIES,
            serverInfo:      SERVER_INFO,
          });
        }

      // SEP-2575 capability-introspection RPC, which a server MUST
      // implement. Replaces the negotiation bits of the legacy `initialize`
      // handshake. Sessionless-only — legacy clients are expected to use
      // `initialize`. The answer is MCP's DiscoverResult. Its `cacheScope`
      // is "private": the answer is lease-gated (ADR-0016; threat model
      // §13.5), so no cache may serve it across authorization contexts. Its
      // `ttlMs` is 0: the gateway declares no freshness for it. The server's
      // name is the `_meta` key the choke point writes on every sessionless
      // result, and the revision is the request's own header.
      case "server/discover":
        if (!sessionless) {
          return errResponse(req.id, METHOD_NOT_FOUND, "method not found: server/discover (requires MCP-Protocol-Version header)");
        }
        return okResponse(req.id, {
          supportedVersions: this.supportedVersions,
          capabilities:      SERVER_CAPABILITIES,
          instructions:      "cloister MCP gateway — see /.well-known/mcp-registry for the upstream catalog.",
          cacheScope:        "private",
          ttlMs:             0,
        });

      case "tools/list": {
        await Promise.all(this.backends.map(b => b.refreshTools?.(env)));
        const tools = this.allTools();
        if (!sessionless) return okResponse(req.id, { tools: tools.map(legacyTool) });
        // CacheableResult (SEP-2549, required on the 2026-07-28 surface).
        // ttlMs: MINIMUM across backends that report one — the aggregate
        // must not outlive any contributor's declared freshness; none
        // reporting ⇒ 0 (always revalidate). cacheScope: "private"
        // unconditionally — this response was authorized by a specific cert
        // (ADR-0016), and an upstream's "public" must never widen that.
        const ttls = this.backends
          .map(b => b.cacheMeta?.()?.ttlMs)
          .filter((t): t is number => typeof t === "number");
        return okResponse(req.id, {
          tools,
          ttlMs:      ttls.length > 0 ? Math.min(...ttls) : 0,
          cacheScope: "private",
        });
      }
      case "tools/call":
        return this.callTool(req, env, lease, nowMs);
      case "ping":
        // REMOVED in 2026-07-28 (with logging/setLevel and roots notify) —
        // not deprecated, removed. Legacy clients keep it for the 2025-11-25
        // lifecycle; the sessionless surface answers as it would any unknown
        // method, so its absence is not a version oracle.
        if (sessionless) {
          return errResponse(req.id, METHOD_NOT_FOUND, "method not found: ping");
        }
        return okResponse(req.id, {});
      default:
        // Each method `METHOD_NEEDS` keys is a case above.
        return method satisfies never;
    }
  }

  /**
   * Aggregate tools across backends. First-registered wins on name collision,
   * which lets Derived (dynamic) tools coexist with Asserted ones (ADR-0006):
   * the manifest order pins the precedence.
   */
  private allTools(): McpTool[] {
    const seen = new Set<string>();
    const out: McpTool[] = [];
    for (const b of this.backends) {
      for (const t of b.tools()) {
        if (seen.has(t.name)) continue;
        seen.add(t.name);
        out.push(t);
      }
    }
    // Deterministic order (2026-07-28 SHOULD): sorted by name, so client
    // caches and LLM prompt caches see a stable listing regardless of
    // backend registration order or upstream response order.
    out.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    return out;
  }

  /**
   * Content origins for the response to this request (ADR-0065 phase 2b).
   *
   * Recomputed from the request body rather than stashed during `callTool`,
   * deliberately: the route instance is shared across concurrent requests, so a
   * field set by one call and read by the receipt path of another would attach
   * the wrong provenance to a signed commitment. Re-resolving the backend is a
   * cheap `handles()` scan and cannot race.
   *
   * Only `tools/call` has content ingress — `tools/list`, `initialize` and the
   * rest are cloister answering about itself, and an empty set is the true
   * statement for them rather than an omission.
   */
  private originsForRequest(text: string, env: Env): OriginSet {
    try {
      const parsed = JSON.parse(text) as { method?: unknown; params?: unknown };
      if (parsed.method !== "tools/call") return [];
      const params = (parsed.params ?? {}) as { name?: unknown };
      const name = typeof params.name === "string" ? params.name : "";
      if (name === "") return [];
      const backend = this.backends.find((b) => b.handles(name));
      return backend?.contentOrigin?.(env) ?? [];
    } catch {
      // lint-allow-silent: a body that does not parse here already failed the
      // JSON-RPC parse upstream and produced an error response; the receipt for
      // it correctly claims no origins. Surfacing would turn a well-handled
      // client error into a receipt-emission failure.
      return [];
    }
  }

  private async callTool(
    req:   JsonRpcRequest,
    env:   Env,
    lease: VerifiedLease | undefined,
    nowMs: number,
  ): Promise<JsonRpcResponse> {
    // The params a call uses, read before any backend is asked: on the
    // sessionless revision its definition held them before the gate
    // (`readSessionlessMessage`); on the legacy one nothing else reads them.
    const params = req.params;
    if (!isRecord(params) || typeof params.name !== "string") {
      return errResponse(req.id, INVALID_PARAMS, "Invalid params: tools/call names no tool: its params.name is not text");
    }
    const name = params.name;
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!isRecord(args)) {
      return errResponse(req.id, INVALID_PARAMS, "Invalid params: tools/call's params.arguments is not an object");
    }

    // A tool no backend handles is a parameter of the call MCP refuses
    // (`InvalidParamsError`, MCP 2026-07-28: "Unknown tool name"), whether or
    // not the lease gate is on: the gateway calls only the tools it declares.
    const backend = this.backends.find(b => b.handles(name));
    if (!backend) return errResponse(req.id, INVALID_PARAMS, `unknown tool: ${name}`);

    // ── bead_create interceptor (cloister-492c08) ──────────────────────────
    //
    // `bead_create` is the §13.4 cross-DO state-boundary write. ADR-0012
    // requires the BlobStore → BeadStore → TrustStore handoff; the
    // orchestrator runs that pipeline as a single tool call.
    //
    // Active only when the lease gate is ON (i.e. `lease` is defined).
    // With the gate off there is no cert/sig material to write an
    // attestation against, so the call goes to the backend that declares
    // the tool, the bead store, which writes the row with no attestation.
    // The gate's posture is the deployment's (`resolveLeaseGate`); it is
    // NOT a per-request bypass.
    if (name === "bead_create" && lease !== undefined) {
      try {
        const result = await runBeadCreateOrchestrator({
          toolArgs: args,
          env,
          context: {
            peerFp:  lease.peerFp,
            scope:   lease.scope,
            certDer: lease.certDer,
            sig:     lease.sig,
          },
          nowMs,
        });
        return okResponse(req.id, writtenToolResult(valueResult(result)));
      } catch (e) {
        if (e instanceof JsonRpcInvocationError) return errResponse(req.id, e.code, e.message);
        return errResponse(req.id, INTERNAL_ERROR, e instanceof Error ? e.message : String(e));
      }
    }

    // Pass the calling peer's fingerprint so mcpProxy backends can
    // answer upstream `roots/list` reverse-RPCs from the per-peer cache
    // (cloister-65a30f). Anonymous-mode tests get the sentinel key.
    const peerFp = lease?.peerFp ?? ANONYMOUS_PEER;
    try {
      // The backend's result is written as it is: an upstream's whole, with
      // every content block, `structuredContent` and `isError`, and a value
      // cloister composes as one JSON text (`valueResult`). The edge holds it
      // to MCP's schema first, so cloister never writes a result MCP does not
      // define (`writtenToolResult`).
      return okResponse(req.id, writtenToolResult(await backend.invoke(name, args, env, peerFp)));
    } catch (e) {
      if (e instanceof JsonRpcInvocationError) return errResponse(req.id, e.code, e.message);
      return errResponse(req.id, INTERNAL_ERROR, e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * Pull the optional roots-capability declaration + optional inline
   * roots list out of an `initialize` request and update the per-peer
   * cache. No-op when neither is present; `setRoots` with an empty
   * list is intentionally a no-op too so we don't clobber a previously
   * populated cache with the absence of inline data.
   */
  private captureRootsFromInitialize(
    peerFp: string,
    rootsCapability: { listChanged?: boolean } | undefined,
    inlineRoots: unknown,
  ): void {
    if (rootsCapability && typeof rootsCapability === "object") {
      setCapability(peerFp, rootsCapability.listChanged === true);
    }
    const parsed = parseRootsArray(inlineRoots);
    if (parsed !== null) {
      setRoots(peerFp, parsed);
    }
  }

  /**
   * What a notification the gate admitted does. No answer is written to it
   * (JSON-RPC 2.0 §4.1), and what it does is its revision's:
   *
   *  - On the legacy revision, `notifications/roots/list_changed` says the
   *    peer's filesystem roots have changed (MCP's Roots): the per-peer cache
   *    is cleared, so the next upstream `roots/list` re-reads it, and the
   *    notification is fanned out to the upstreams that subscribed
   *    (`fanOutRootsListChanged`). 2026-07-28 defines no such notification:
   *    a client there gives its roots in answer to an input request.
   *  - `notifications/initialized` ends the legacy handshake, which the
   *    gateway keeps no state for, and `notifications/cancelled` asks it to
   *    stop a request: it stops none, and the request runs to its end.
   *  - Any other method, a request's among them, names nothing the gateway
   *    does when it comes as a notification, and is ignored, as MCP's SDKs
   *    ignore a notification they have no handler for.
   */
  private notify(
    note:        JsonRpcNotification,
    env:         Env,
    lease:       VerifiedLease | undefined,
    sessionless: boolean,
    ctx:         AfterAnswer,
  ): void {
    if (!sessionless && note.method === "notifications/roots/list_changed") {
      clearRoots(lease?.peerFp ?? ANONYMOUS_PEER);
      this.fanOutRootsListChanged(env, ctx);
    }
  }

  /**
   * Tell each upstream the gateway proxies (an `mcpProxy` backend) that the
   * client's roots changed; a backend of another kind holds no roots. The
   * client's 202 does not wait for them: each runs under `ctx.waitUntil`,
   * so the runtime keeps it running after the answer, and each records an
   * upstream it could not tell (`notifyRootsChanged`).
   */
  private fanOutRootsListChanged(env: Env, ctx: AfterAnswer): void {
    for (const b of this.backends) {
      if (b instanceof McpProxyToolBackend) ctx.waitUntil(b.notifyRootsChanged(env));
    }
  }
}

// ── Every method but POST ─────────────────────────────────────────────────

/**
 * The answer to every method but POST, the one `/mcp` serves: 405, with the
 * methods it serves (RFC 9110 §15.5.6).
 *
 * A GET is one of them. It asks for a stream of the messages a server sends a
 * client unasked, and the edge sends none: it serves no `subscriptions/listen`,
 * which on 2026-07-28 "Replaces the previous HTTP GET endpoint" (MCP's
 * schema), and its capabilities name no notification (SERVER_CAPABILITIES).
 * On the legacy revision, a server that offers no stream at its endpoint
 * answers a GET with 405, so a client that asks for one is told there is none
 * (ADR-0015, amended 2026-12-23).
 */
function methodNotAllowed(request: Request, env: Env): Response {
  return new Response("method not allowed", {
    status:  405,
    headers: {
      "Allow": "POST",
      "Access-Control-Allow-Origin": pickAllowedOrigin(request, env.ALLOWED_ORIGINS),
    },
  });
}

// ── CORS helper for lease-error responses ─────────────────────────────────

function withCors(res: Response, allowOrigin: string): Response {
  const headers = new Headers(res.headers);
  headers.set("Access-Control-Allow-Origin", allowOrigin);
  return new Response(res.body, { status: res.status, headers });
}

// ── Sessionless helpers ────────────────────────────────────────────────────

/**
 * A message on the legacy revision, read by JSON-RPC 2.0, which the revision
 * is written in (§4): an object whose `jsonrpc` is "2.0", whose `method` is
 * text, whose `params`, if it has one, is an object or an array, and whose
 * `id`, if it has one, is text, a number or null; one with no `id` is a
 * notification (§4.1). Anything else is no request, refused as JSON-RPC
 * refuses one (§5: Invalid Request, with a null id) and with HTTP 400, as
 * Streamable HTTP refuses a message the server cannot accept. A batch is such a message: MCP has had none since
 * 2025-06-18. MCP's schema for the revision is not vendored, so the message
 * is read no further; a method reads the params it uses (`callTool`).
 */
function readLegacyMessage(request: Request, parsed: unknown): ReadMessage {
  const problem = jsonRpcProblem(parsed);
  if (problem !== undefined) {
    return {
      kind:    "refused",
      refusal: { status: 400, body: errResponse(answerId(undefined, false), INVALID_REQUEST, `Invalid Request: ${problem}`) },
    };
  }
  const message = asMessage(parsed);
  const mismatch = validateMcpHeaders(request, message, false);
  return mismatch === null ? message : { kind: "refused", refusal: mismatch };
}

/** Why `value` is no JSON-RPC 2.0 request or notification (§4), or `undefined` when it is one. */
function jsonRpcProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return "the message is not an object";
  if (value.jsonrpc !== "2.0") return 'its jsonrpc is not "2.0"';
  if (typeof value.method !== "string") return "its method is not text";
  if (Object.hasOwn(value, "params") && (typeof value.params !== "object" || value.params === null)) {
    return "its params is neither an object nor an array";
  }
  if (Object.hasOwn(value, "id") && !(typeof value.id === "string" || typeof value.id === "number" || value.id === null)) {
    return "its id is not text, a number or null";
  }
  return undefined;
}

/**
 * The `id` an answer to `parsed` carries when the edge answers it before
 * reading its envelope: its `id` member, when that is MCP's RequestId, else
 * none, as an answer to a request whose id the edge cannot read has none
 * (`answerId`).
 */
function readableId(parsed: unknown): JsonRpcId | undefined {
  if (!isRecord(parsed) || !Object.hasOwn(parsed, "id")) return undefined;
  const id = parsed.id;
  return definitionRefusal("RequestId", id, "id") === undefined ? id as JsonRpcId : undefined;
}

/**
 * A request whose `_meta` names a revision other than the one its
 * `MCP-Protocol-Version` header names, refused as MCP's RequestMetaObject
 * has it: the value MUST match the header, else 400, which is
 * HeaderMismatchError. A request whose `_meta` names none, or names it in a
 * value that is not text, is left to its definition, which refuses it.
 */
function revisionMismatch(req: JsonRpcRequest, headerVersion: string): Refusal | null {
  const meta = isRecord(req.params) ? req.params._meta : undefined;
  const named = isRecord(meta) ? meta[META_PROTOCOL_VERSION_KEY] : undefined;
  if (typeof named !== "string" || named === headerVersion) return null;
  return {
    status: 400,
    body:   errResponse(
      req.id,
      HEADER_MISMATCH,
      `HeaderMismatchError: MCP-Protocol-Version header ${JSON.stringify(headerVersion)} disagrees with body ${JSON.stringify(named)}`,
    ),
  };
}

/**
 * A tool as `tools/list` writes it on the 2025-11-25 revision: its name, its
 * description (`""` when it has none) and its input schema, the members the
 * edge has written there all along. MCP's schema for that revision is not
 * vendored, so the members the edge did not write there (a tool's title and
 * output schema) wait for it, and are written on the sessionless revision,
 * whose schema holds every tool the edge writes (ADR-0006, amended 2026-12-23).
 */
function legacyTool(tool: McpTool): { name: string; description: string; inputSchema: McpTool["inputSchema"] } {
  return { name: tool.name, description: tool.description ?? "", inputSchema: tool.inputSchema };
}

// ── Validation ────────────────────────────────────────────────────────────

function assertNoDuplicateToolNames(backends: readonly ToolBackend[]): void {
  const seen = new Set<string>();
  for (const b of backends) {
    for (const t of b.tools()) {
      if (seen.has(t.name)) {
        throw new Error(`duplicate tool name across backends: ${t.name}`);
      }
      seen.add(t.name);
    }
  }
}

/**
 * Best-effort parse of the optional inline `roots` field on an
 * external `initialize` request. Returns the parsed list (possibly
 * empty) if the input is an array of `{ uri: "file://..." }` objects;
 * returns `null` if the field is missing or malformed enough that we
 * cannot trust it. Entries with non-string `uri` are skipped; entries
 * whose `uri` doesn't start with `file://` are also skipped — the MCP
 * 2025-06-18 spec restricts roots to filesystem URIs at this time, and
 * silently storing other schemes would mask client bugs.
 */
function parseRootsArray(value: unknown): Root[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) return null;
  const out: Root[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const obj = item as { uri?: unknown; name?: unknown };
    if (typeof obj.uri !== "string") continue;
    if (!obj.uri.startsWith("file://")) continue;
    const root: Root = { uri: obj.uri };
    if (typeof obj.name === "string") root.name = obj.name;
    out.push(root);
  }
  return out;
}
