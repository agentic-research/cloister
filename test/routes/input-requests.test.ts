/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// A tool's request for input, through the edge (ADR-0015, amended 2026-12-26;
// threat model §13.12): an upstream that asks its client for something, the
// client that answers, and the state the upstream gives, which the gateway
// seals for the client it gives it to. The gateway enforces its lease gate, so
// each call is a peer's. What a result that asks must be is held field by
// field in test/backends.test.ts, and what the proxy makes of an upstream's
// refusal in test/manifest/mcp-proxy-dynamic.test.ts.

import { createExecutionContext, env as poolEnv, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { definitionRefusal, valueResult, type CallContext, type CallToolResult, type ToolBackend } from "../../src/backends.ts";
import { McpProxyToolBackend } from "../../src/manifest/backends/mcp-proxy.ts";
import { McpEdgeRoute } from "../../src/routes/mcp.ts";
import { ANONYMOUS_PEER } from "../../src/routes/roots-state.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import type { Env, JsonRpcResponse, McpTool } from "../../src/types.ts";
import { ANONYMOUS_REQUEST } from "../helpers/after-answer.ts";
import { storedBeads } from "../helpers/bead-store.ts";
import { testAuthority, windowAt, type TestAuthority } from "../helpers/lease-cert.ts";
import { receiptKey, verifiedReceipt, type ReceiptKey } from "../helpers/receipt-key.ts";
import { shippedMcpRoute } from "../helpers/shipped-gateway.ts";
import { GOLDEN_GATEWAY, signedRequest } from "../helpers/signed-request.ts";
import { withTrustStoreOfItsOwn } from "../helpers/trust-store.ts";
import { declaredProxy } from "../helpers/declared.ts";

const REVISION = "2026-07-28";
const CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";

/** What a client that takes every kind of request for input declares. */
const TAKES_EVERY_KIND = { elicitation: { form: {}, url: {} }, roots: {}, sampling: { tools: {} } };

/** One request of each kind, by keys of the upstream's. */
const REQUESTS = {
  "which branch": {
    method: "elicitation/create",
    params: { mode: "form", message: "which branch?", requestedSchema: { type: "object", properties: { branch: { type: "string" } } } },
  },
  "where": { method: "roots/list" },
  "a summary": {
    method: "sampling/createMessage",
    params: { messages: [{ role: "user", content: { type: "text", text: "summarise" } }], maxTokens: 100 },
  },
};

/** The client's answers to them. */
const ANSWERS = {
  "which branch": { action: "accept", content: { branch: "main" } },
  "where":        { roots: [{ uri: "file:///work", name: "work" }] },
  "a summary":    { role: "assistant", content: { type: "text", text: "short" }, model: "a-model" },
};

/** A state as an upstream may write one: dots, and text beyond ASCII. */
const STATE = 'step.2 of "π".\n';

/** `value` as JSON writes it: a lone surrogate as its escape, since the pool cannot report text that holds one. */
const written = (value: unknown): string => JSON.stringify(value);

const tool = (name: string): McpTool => ({ name, description: name, inputSchema: { type: "object" } });

let authority: TestAuthority;
let key: ReceiptKey;
let gateway: Env;

beforeAll(async () => {
  [authority, key] = await Promise.all([testAuthority(), receiptKey()]);
  const bundle = await authority.caBundle();
  gateway = Object.assign({}, poolEnv, {
    INTERLACE_ROOT_PUBKEY: authority.masterPubkeyB64Std,
    NOTME:                 { fetch: async () => Response.json(bundle) },
    RECEIPT_SIGNING_KEY:   key.setting,
    RECEIPT_EPOCH:         "1",
    FORMS_MCP_URL:         "http://forms.stub/mcp",
  }) as unknown as Env;
});

afterEach(() => vi.restoreAllMocks());

interface Asked {
  readonly method:  string;
  readonly params:  Record<string, unknown>;
  readonly headers: Headers;
}

type Answer = { result: unknown } | { status: number; error: unknown };

/**
 * An MCP server the gateway proxies as `forms_*`, on the revision `mode`
 * names, that answers each `tools/call` as `answer` says and any other
 * request with an empty list of tools. `asked` is every request it was sent.
 */
function forms(answer: (params: Record<string, unknown>) => Answer, mode: "next" | "current" = "next") {
  const asked: Asked[] = [];
  const server: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { id, method, params } = await request.json() as { id: number; method: string; params: Record<string, unknown> };
    asked.push({ method, params, headers: request.headers });
    const says: Answer = method === "tools/call" ? answer(params) : { result: { resultType: "complete", tools: [], ttlMs: 0, cacheScope: "private" } };
    return "error" in says
      ? Response.json({ jsonrpc: "2.0", id, error: says.error }, { status: says.status })
      : Response.json({ jsonrpc: "2.0", id, result: says.result });
  };
  const backend = new McpProxyToolBackend(declaredProxy({
    protocolMode: mode,
    urlBinding:   "FORMS_MCP_URL",
    stripPrefix:  "forms_",
    tools:        ["forms_open", "forms_sign"].map((name) => ({ name, description: name, inputSchemaJson: '{"type":"object"}' })),
  }), "forms_", server);
  return { backend, asked, calls: () => asked.filter(({ method }) => method === "tools/call").map(({ params }) => params) };
}

const asks = (over: Record<string, unknown> = { inputRequests: REQUESTS, requestState: STATE }) =>
  ({ result: { resultType: "input_required", ...over } });
const DONE = { result: { resultType: "complete", content: [{ type: "text", text: "done" }] } };

/** Asks on a call that brings no answer, and is done on one that does. */
const asksOnce = (params: Record<string, unknown>) => (params.requestState === undefined ? asks() : DONE);

interface Call {
  readonly peer?:         string;
  readonly name?:         string;
  readonly arguments?:    Record<string, unknown>;
  readonly capabilities?: Record<string, unknown>;
  /** What the call brings: the fields only one that answers a request for input has, or a legacy client's own `_meta`. */
  readonly brings?:       { inputResponses?: unknown; requestState?: unknown; _meta?: unknown };
  /** Whether the client is on MCP 2026-07-28; one that is not says nothing of itself on a call. */
  readonly sessionless?:  boolean;
}

/** Send `route` a `tools/call` as a peer's client does: under the peer's own certificate, with a nonce of its own. */
async function call(route: McpEdgeRoute, asked: Call = {}, env = gateway): Promise<{ response: Response; body: JsonRpcResponse }> {
  const { peer = "sha256:alice", name = "forms_open", capabilities = TAKES_EVERY_KIND, brings = {}, sessionless = true } = asked;
  const nowMs = Date.now();
  const params = {
    name,
    arguments: asked.arguments ?? { form: "a" },
    ...brings,
    ...(sessionless ? { _meta: { "io.modelcontextprotocol/protocolVersion": REVISION, [CAPABILITIES]: capabilities } } : {}),
  };
  const { request } = await signedRequest({
    url:     "https://gateway.example/mcp",
    body:    new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params })),
    tsMs:    nowMs,
    nonce:   crypto.getRandomValues(new Uint8Array(16)),
    certB64: await authority.mint({ scope: "*", peerFp: peer }, windowAt(nowMs, 300)),
    headers: sessionless ? { "mcp-protocol-version": REVISION } : {},
  });
  const ctx = createExecutionContext();
  const response = await route.handle(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return { response, body: await response.clone().json() as JsonRpcResponse };
}

const edge = (...backends: ToolBackend[]) => new McpEdgeRoute(backends, GOLDEN_GATEWAY);
const resultOf = ({ body }: { body: JsonRpcResponse }) => body.result as Record<string, unknown>;

/** The state a client gets for one of `route`'s tools, by its first call. */
async function stateFor(route: McpEdgeRoute, asked: Call = {}): Promise<string> {
  return resultOf(await call(route, asked)).requestState as string;
}

describe("a tool's request for input", () => {
  it("reaches the client that called it as the tool wrote it, and the client's answers reach the tool, with the tool's own state", async () => {
    const state = `${STATE}\ud800`;
    const { backend, calls } = forms((params) => (params.requestState === undefined
      ? asks({ inputRequests: REQUESTS, requestState: state, later: 1, _meta: { "com.example/trace": "t", "io.modelcontextprotocol/serverInfo": { name: "forms", version: "9" } } })
      : DONE));
    const route = edge(backend);

    const first = await call(route);
    const { requestState, ...result } = resultOf(first);
    expect(result).toEqual({
      resultType:    "input_required",
      inputRequests: REQUESTS,
      later:         1,
      _meta:         { "com.example/trace": "t", "io.modelcontextprotocol/serverInfo": { name: "cloister", version: "0.1.0" } },
    });
    expect(definitionRefusal("InputRequiredResult", resultOf(first), "result")).toBeUndefined();
    // The state is the tool's behind a seal, which is no part of it.
    expect(written(requestState)).toMatch(/^"[A-Za-z0-9_-]{43}\./);
    expect(written(String(requestState).slice(44))).toBe(written(state));

    const second = await call(route, { brings: { inputResponses: ANSWERS, requestState } });
    expect(resultOf(second)).toMatchObject({ resultType: "complete", content: [{ type: "text", text: "done" }] });
    const [asked, answered] = calls();
    expect(Object.keys(asked!).sort()).toEqual(["_meta", "arguments", "name"]);
    const { requestState: taken, ...rest } = answered!;
    expect(rest).toEqual({ ...asked, inputResponses: ANSWERS });
    expect(written(taken)).toBe(written(state));
  });

  it("is answered by a call of its own: a lease admits it, its peer's counter moves, and its answer carries a receipt", async () => {
    const { backend } = forms(asksOnce);
    const route = edge(backend);
    const peer = "sha256:counted";
    const counted = async () => (await trustStoreStub(gateway).getLeaseCounter(peer))?.seq;
    const first = await call(route, { peer });
    expect(await counted()).toBe(1);
    const second = await call(route, { peer, brings: { inputResponses: ANSWERS, requestState: resultOf(first).requestState } });
    expect(await counted()).toBe(2);
    const [asked, answered] = await Promise.all([first, second].map(({ response }) => verifiedReceipt(response, key)));
    expect(asked!.requestHash).not.toEqual(answered!.requestHash);
  });

  it("may be a state alone, which the client brings back alone, or requests alone, whose answers it brings alone", async () => {
    const states = forms((params) => (params.requestState === undefined ? asks({ requestState: STATE }) : DONE));
    const route = edge(states.backend);
    const requestState = await stateFor(route);
    expect(resultOf(await call(route, { brings: { requestState } })).resultType).toBe("complete");
    expect(Object.keys(states.calls()[1]!).sort()).toEqual(["_meta", "arguments", "name", "requestState"]);

    const requests = forms((params) => (params.inputResponses === undefined ? asks({ inputRequests: REQUESTS }) : DONE));
    const other = edge(requests.backend);
    expect(Object.keys(resultOf(await call(other))).sort()).toEqual(["_meta", "inputRequests", "resultType"]);
    expect(resultOf(await call(other, { brings: { inputResponses: ANSWERS } })).resultType).toBe("complete");
    expect(requests.calls()[1]!.inputResponses).toEqual(ANSWERS);
  });

  it("may come more than once, each with a state of its own", async () => {
    let round = 0;
    const { backend, calls } = forms(() => (++round < 3 ? asks({ requestState: `round ${round}` }) : DONE));
    const route = edge(backend);
    const first = await stateFor(route);
    const second = await stateFor(route, { brings: { requestState: first } });
    expect(resultOf(await call(route, { brings: { requestState: second } })).resultType).toBe("complete");
    expect(calls().map(({ requestState }) => requestState)).toEqual([undefined, "round 1", "round 2"]);
  });

  it("is refused, and none of it passed on, when the client did not declare on the call that it takes its kind", async () => {
    const { backend } = forms(() => asks());
    const { response, body } = await call(edge(backend), { capabilities: { elicitation: {}, roots: {} } });
    expect(response.status).toBe(200);
    expect(body).toEqual({
      jsonrpc: "2.0", id: 1,
      error: {
        code: -32603,
        message: 'upstream asked for input in a result whose request "a summary" is sampling/createMessage, and the client declared no sampling on the call',
      },
    });
  });

  it("is refused to a client on the legacy revision, which has no result that asks", async () => {
    const { backend } = forms(() => asks());
    const { body } = await call(edge(backend), { sessionless: false });
    expect(body.error).toEqual({
      code: -32603, message: 'upstream answered tools/call with resultType "input_required", and this call can end in a complete result only',
    });
  });

  it("is held to what the client declared whichever kind of backend it comes from", async () => {
    // A backend of another kind that answers with one all the same.
    const backend: ToolBackend = {
      tools:   () => [tool("other_x")],
      handles: (name) => name === "other_x",
      invoke:  async () => ({ resultType: "input_required", inputRequests: { "where": REQUESTS.where } }),
    };
    const route = edge(backend);
    expect(resultOf(await call(route, { name: "other_x", capabilities: { roots: {} } })).inputRequests).toEqual({ "where": REQUESTS.where });
    expect((await call(route, { name: "other_x", capabilities: {} })).body.error).toEqual({
      code: -32603, message: 'the tool asked for input in a result whose request "where" is roots/list, and the client declared no roots on the call',
    });
    expect((await call(route, { name: "other_x", sessionless: false })).body.error).toEqual({
      code: -32603, message: "the tool asked for input in a result the client's revision of MCP does not have",
    });
  });
});

describe("a tool's state", () => {
  const REFUSED = {
    jsonrpc: "2.0", id: 1,
    error: { code: -32602, message: "Invalid params: params.requestState is not one the gateway gave this client for this tool" },
  };
  /** `text` with its character at `at` replaced by another that a seal or a state may hold. */
  const changed = (text: string, at: number) => `${text.slice(0, at)}${text[at] === "A" ? "B" : "A"}${text.slice(at + 1)}`;

  it("is taken back from the client it was given to, for the tool that wrote it, and from no other client or for no other tool", async () => {
    const { backend, calls } = forms(asksOnce);
    const route = edge(backend);
    const requestState = await stateFor(route);
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const other of [{ peer: "sha256:bob" }, { name: "forms_sign" }, { peer: "sha256:bob", name: "forms_sign" }]) {
      const { response, body } = await call(route, { ...other, brings: { inputResponses: ANSWERS, requestState } });
      expect([response.status, body], written(other)).toEqual([200, REFUSED]);
    }
    expect(calls()).toHaveLength(1);
    // The record says whose call it was and of which tool, and nothing of the state.
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line))).filter(({ target }) => target === "mcp_edge")).toEqual([
      { target: "mcp_edge", op: "request_state", outcome: "refused", peer_fp: "sha256:bob", tool: "forms_open" },
      { target: "mcp_edge", op: "request_state", outcome: "refused", peer_fp: "sha256:alice", tool: "forms_sign" },
      { target: "mcp_edge", op: "request_state", outcome: "refused", peer_fp: "sha256:bob", tool: "forms_sign" },
    ]);
    expect(resultOf(await call(route, { brings: { inputResponses: ANSWERS, requestState } })).resultType).toBe("complete");
  });

  it("is taken back as it was given, and as nothing else", async () => {
    const { backend, calls } = forms(asksOnce);
    const route = edge(backend);
    const given = await stateFor(route);
    const seal = given.slice(0, 43);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const others: Record<string, string> = {
      "a seal changed at its start":            changed(given, 0),
      "a seal changed at its middle":           changed(given, 20),
      "a state changed at its start":           changed(given, 44),
      "a state cut short":                      given.slice(0, -1),
      "a state with more after it":             `${given} `,
      "the tool's own text, with no seal":      STATE,
      "the seal alone":                         seal,
      "the seal of another text":               `${seal}.`,
      "an empty seal":                          given.slice(43),
      "a seal written with base64's padding":   `${seal}=${given.slice(43)}`,
      "a seal with a line's end after it":      `${seal}\n${given.slice(43)}`,
      "no text":                                "",
    };
    for (const [what, requestState] of Object.entries(others)) {
      const { response, body } = await call(route, { brings: { inputResponses: ANSWERS, requestState } });
      expect([response.status, body], what).toEqual([200, REFUSED]);
    }
    expect(calls()).toHaveLength(1);
    expect(resultOf(await call(route, { brings: { inputResponses: ANSWERS, requestState: given } })).resultType).toBe("complete");
  });

  it("is not taken back by a gateway that did not give it", async () => {
    const { backend, calls } = forms(asksOnce);
    const route = edge(backend);
    const requestState = await stateFor(route);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const other = withTrustStoreOfItsOwn(gateway);
    expect((await call(route, { brings: { requestState } }, other)).body).toEqual(REFUSED);
    expect(calls()).toHaveLength(1);
  });

  it("is no other client's where the two clients' names, the tool's and the states read as one text", async () => {
    // Joined with any of these, one client's name, the tool's and a state are
    // another client's, the tool's and another state.
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const between of ["", " ", ".", ":", ",", '","', "\n", "\u0000"]) {
      const { backend, calls } = forms(() => asks({ requestState: `forms_open${between}s` }));
      const route = edge(backend);
      const given = await stateFor(route, { peer: "sha256:a" });
      const brings = { requestState: `${given.slice(0, 43)}.s` };
      expect((await call(route, { peer: `sha256:a${between}forms_open`, brings })).body, written(between)).toEqual(REFUSED);
      expect(calls(), written(between)).toHaveLength(1);
    }
  });
});

describe("what a backend is told of a call", () => {
  it("is whose it is, by the lease that admits it, and what its client says of input", async () => {
    const told: (CallContext | undefined)[] = [];
    const backend: ToolBackend = {
      tools:        () => [tool("other_x")],
      handles:      (name) => name === "other_x",
      carriesInput: true,
      invoke:       async (_name, _args, _env, context) => { told.push(context); return valueResult("ran"); },
    };
    const route = edge(backend);
    await call(route, { name: "other_x", capabilities: { roots: {} }, brings: { inputResponses: ANSWERS } });
    await call(route, { name: "other_x", peer: "sha256:bob", sessionless: false });
    // With the gate off no lease is read, so a call is nobody's in particular.
    await call(route, { name: "other_x", sessionless: false }, poolEnv);
    const ctx = expect.anything();
    expect(told).toEqual([
      { peerFp: "sha256:alice", ctx, input: { capabilities: { roots: {} }, inputResponses: ANSWERS } },
      { peerFp: "sha256:bob", ctx, input: undefined },
      { peerFp: ANONYMOUS_PEER, ctx, input: undefined },
    ]);
  });
});

describe("what an upstream is told of its client", () => {
  /** What the upstream was told on the one call it got. */
  const told = async (asked: Call) => {
    const { backend, asked: requests } = forms(() => DONE);
    await call(edge(backend), asked);
    expect(requests.map(({ method }) => method)).toEqual(["tools/call"]);
    return requests[0]!;
  };

  it("is what the client declares that takes a request for input, as the client wrote it, and nothing else of the client", async () => {
    const capabilities = {
      elicitation:  { form: {}, later: 1 },
      sampling:     { tools: {} },
      experimental: { "com.example/x": {} },
      extensions:   { "com.example/y": {} },
      later:        { a: 1 },
    };
    const { params, headers } = await told({ capabilities });
    expect(params).toEqual({
      name: "open", arguments: { form: "a" },
      _meta: {
        "io.modelcontextprotocol/protocolVersion": REVISION,
        "io.modelcontextprotocol/clientInfo":      { name: "cloister", version: "0.1.0" },
        [CAPABILITIES]: { elicitation: { form: {}, later: 1 }, sampling: { tools: {} } },
      },
    });
    expect([...headers.keys()].filter((name) => name === "authorization" || name.startsWith("x-signet"))).toEqual([]);
  });

  it("is that it takes none, when the client declares none, or is on the legacy revision, whatever its call holds", async () => {
    const nothing = expect.objectContaining({ [CAPABILITIES]: {} });
    expect((await told({ capabilities: {} })).params).toEqual({ name: "open", arguments: { form: "a" }, _meta: nothing });
    // None of these is a field of the legacy revision's, which leaves a call's params open.
    const _meta = { [CAPABILITIES]: TAKES_EVERY_KIND };
    for (const brings of [{ inputResponses: ANSWERS, requestState: STATE }, { _meta }, { inputResponses: ANSWERS, requestState: STATE, _meta }]) {
      expect((await told({ sessionless: false, brings })).params, Object.keys(brings).join())
        .toEqual({ name: "open", arguments: { form: "a" }, _meta: nothing });
    }
  });

  it("is that it takes none, when the gateway asks for itself", async () => {
    const { asked } = forms(() => DONE);
    const listing = new McpProxyToolBackend(
      declaredProxy({ protocolMode: "next", urlBinding: "FORMS_MCP_URL", stripPrefix: "forms_", tools: [], dynamicTools: true }), "forms_",
      async (input, init) => {
        const request = new Request(input, init);
        const { id, method, params } = await request.json() as { id: number; method: string; params: Record<string, unknown> };
        asked.push({ method, params, headers: request.headers });
        return Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", tools: [], ttlMs: 0, cacheScope: "private" } });
      },
    );
    await listing.refreshTools(gateway, ANONYMOUS_REQUEST);
    expect(asked.map(({ method }) => method)).toContain("tools/list");
    for (const { method, params } of asked) expect((params._meta as Record<string, unknown>)[CAPABILITIES], method).toEqual({});
  });
});

describe("a call that brings answers to a tool that can have asked nothing", () => {
  const BRINGS = [{ inputResponses: ANSWERS }, { requestState: STATE }, { inputResponses: ANSWERS, requestState: STATE }, { inputResponses: {}, requestState: "" }];
  const refused = (name: string) => ({
    jsonrpc: "2.0", id: 1,
    error: { code: -32602, message: `Invalid params: ${name} asks its client for no input, and the call answers a request for it` },
  });

  it("is refused before a backend of another kind is asked, and runs when it brings none", async () => {
    const invoked: string[] = [];
    const backend: ToolBackend = {
      tools:   () => [tool("other_x")],
      handles: (name) => name === "other_x",
      invoke:  async (name): Promise<CallToolResult> => { invoked.push(name); return valueResult("ran"); },
    };
    const route = edge(backend);
    for (const brings of BRINGS) expect((await call(route, { name: "other_x", brings })).body, written(brings)).toEqual(refused("other_x"));
    expect(invoked).toEqual([]);
    // A map of no answers is none.
    expect(resultOf(await call(route, { name: "other_x", brings: { inputResponses: {} } })).resultType).toBe("complete");
    expect(invoked).toEqual(["other_x"]);
  });

  it("is refused before an upstream on the legacy revision is asked", async () => {
    const asking = forms(asksOnce);
    const requestState = await stateFor(edge(asking.backend));
    // The same tool of the same client's, once its upstream is on the legacy
    // revision: the state is one the gateway gave.
    const { backend, asked } = forms(() => DONE, "current");
    for (const brings of [{ inputResponses: ANSWERS }, { requestState }, { inputResponses: ANSWERS, requestState }]) {
      expect((await call(edge(backend), { brings })).body.error, Object.keys(brings).join()).toEqual({
        code: -32602, message: "upstream is spoken to on the legacy revision of MCP, where no call answers a request for input",
      });
    }
    expect(asked).toEqual([]);
  });

  it("is refused before bead_create makes a bead, and makes one when it brings none", async () => {
    const repo = "/repos/input-requests";
    const route = shippedMcpRoute();
    const create = (brings: Call["brings"]) => call(route, { name: "bead_create", arguments: { repo, title: "one" }, brings });
    for (const brings of BRINGS) expect((await create(brings)).body, written(brings)).toEqual(refused("bead_create"));
    expect(await storedBeads(gateway, repo)).toEqual([]);
    expect(resultOf(await create({})).resultType).toBe("complete");
    expect((await storedBeads(gateway, repo)).map(({ title }) => title)).toEqual(["one"]);
  });
});

describe("a tool that needs more of its client than the client declared", () => {
  const needs = (requiredCapabilities: Record<string, unknown>): Answer =>
    ({ status: 400, error: { code: -32021, message: "this tool asks questions", data: { requiredCapabilities } } });

  it("is said to the client as MCP has it: its error, the capabilities it names, and HTTP 400", async () => {
    const { backend, calls } = forms(() => needs({ elicitation: { url: {} } }));
    const { response, body } = await call(edge(backend), { capabilities: { roots: {} } });
    expect(response.status).toBe(400);
    expect(body).toEqual({
      jsonrpc: "2.0", id: 1,
      error: { code: -32021, message: "upstream refused the call: this tool asks questions", data: { requiredCapabilities: { elicitation: { url: {} } } } },
    });
    expect(definitionRefusal("MissingRequiredClientCapabilityError", body, "answer")).toBeUndefined();
    expect(calls()).toHaveLength(1);
  });

  it("is said to be out of the client's hands where the gateway does not carry the capability, or the client's revision has no such error", async () => {
    const other = await call(edge(forms(() => needs({ "com.example/x": {} })).backend));
    expect([other.response.status, other.body.error]).toEqual([200, {
      code: -32603,
      message: "upstream refused the call: it needs of its client com.example/x, "
        + "which the gateway does not carry (it carries elicitation, roots, sampling): this tool asks questions",
    }]);
    const legacy = await call(edge(forms(() => needs({ elicitation: {} })).backend), { sessionless: false });
    expect([legacy.response.status, legacy.body.error]).toEqual([200, {
      code: -32603,
      message: "upstream refused the call: it needs of its client elicitation, "
        + "which the gateway carries to a client of MCP 2026-07-28 alone: this tool asks questions",
    }]);
  });
});
