/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// A call of a tool its route attests, through the edge (ADR-0012, amended
// 2026-12-27; threat model §8 and §13.4): the row that names what was asked,
// the one that names what was answered, and what becomes of the call where a
// store fails at each step between. The gateway enforces its lease gate and
// signs its receipts, so each call is a peer's, and its receipt can be held
// against its rows.

import { createExecutionContext, env as poolEnv } from "cloudflare:test";
import { afterEach, assert, beforeAll, describe, expect, it, vi } from "vitest";
import { INTERNAL_ERROR, JsonRpcInvocationError, type ToolBackend, type ToolResult } from "../../src/backends.ts";
import { blobStoreStub } from "../../src/blob-store.ts";
import { McpProxyToolBackend } from "../../src/manifest/backends/mcp-proxy.ts";
import type { AttestedTool } from "../../src/manifest/types.ts";
import type { AfterAnswer } from "../../src/router.ts";
import { McpEdgeRoute } from "../../src/routes/mcp.ts";
import { digestBytes } from "../../src/storage/canonical.ts";
import { RETRY_BACKOFF_MS } from "../../src/storage/pending-attestations.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import type { Env, JsonRpcResponse } from "../../src/types.ts";
import { hexEncode } from "../../src/wire/hex.ts";
import { canonicalRequestBytes } from "../../src/wire/lease-envelope.ts";
import { testAuthority, windowAt, type TestAuthority } from "../helpers/lease-cert.ts";
import { receiptKey, verifiedReceipt, type ReceiptKey } from "../helpers/receipt-key.ts";
import { REFUSED, refuseRows, takeRows } from "../helpers/refuse-rows.ts";
import { GOLDEN_GATEWAY, signedRequest } from "../helpers/signed-request.ts";
import { runAlarmAfter } from "../helpers/trust-store.ts";
import { declaredProxy } from "../helpers/declared.ts";

const URL_ASKED = "https://gateway.example/mcp";
const REVISION = "2026-07-28";
const CREATE: AttestedTool = { tool: "rsry_bead_create", beadId: "/id" };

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
    ROSARY_MCP_URL:        "http://rosary.stub/mcp",
  }) as unknown as Env;
});

// The stores are every test's, so what a test has one refuse is undone after
// it, and each test's peer is its own.
afterEach(async () => {
  vi.restoreAllMocks();
  await takeRows(blobStoreStub(gateway), "store_blobs");
  await takeRows(trustStoreStub(gateway), "peer_attestations");
  await takeRows(trustStoreStub(gateway), "pending_attestations");
});

const newPeer = () => `sha256:attested-${crypto.randomUUID()}`;

/** What the trust store holds of a peer: its chain, and the writes that wait on a retry. */
async function recorded(peer: string) {
  const store = trustStoreStub(gateway);
  return { chain: await store.listAttestationsForPeer(peer), pending: await store.listPendingForPeer(peer) };
}

const kinds = (rows: readonly { content_type: string }[]) => rows.map((row) => row.content_type);

/**
 * Rosary, as its pinned release takes and answers a call of
 * `rsry_bead_create` (rosary:src/serve/handlers/mod.rs): the repository is a
 * `scope` or a `repo_path`, the bead's id is rosary's, a result is one text
 * that holds the value's JSON, and what it refuses is the tool's failure.
 * `asked` is the arguments of each call, and `meanwhile` runs while rosary
 * works on one.
 */
function rosary(meanwhile: () => Promise<void> = async () => {}): { backend: ToolBackend; asked: unknown[] } {
  const asked: unknown[] = [];
  const server: typeof fetch = async (input, init) => {
    const { id, params } = await new Request(input, init).json() as
      { id: number; params: { arguments: Record<string, unknown> } };
    const args = params.arguments;
    asked.push(args);
    await meanwhile();
    const answer = (text: string, isError = false) =>
      Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], ...(isError ? { isError } : {}) } });
    if (typeof args.scope !== "string" && typeof args.repo_path !== "string") return answer("Error: scope or repo_path required", true);
    if (typeof args.title !== "string") return answer("Error: title required", true);
    return answer(JSON.stringify({ id: `rosary-${asked.length}`, title: args.title, priority: 2, owner: null }, null, 2));
  };
  const tools = ["rsry_bead_create", "rsry_bead_search"].map((name) => ({ name, description: name, inputSchemaJson: '{"type":"object"}' }));
  const backend = new McpProxyToolBackend(declaredProxy({ protocolMode: "current", urlBinding: "ROSARY_MCP_URL", stripPrefix: "", tools }), "rsry_", server);
  return { backend, asked };
}

/** A backend of one tool, `rsry_bead_create`, that ends each call as `end` says. */
const ending = (end: () => ToolResult): ToolBackend => ({
  tools:       () => [{ name: CREATE.tool, description: "", inputSchema: { type: "object" } }],
  handles:     (name) => name === CREATE.tool,
  carriesInput: true,
  invoke:      async () => end(),
});

const edge = (backend: ToolBackend, attests: readonly AttestedTool[] = [CREATE]) =>
  new McpEdgeRoute([backend], GOLDEN_GATEWAY, undefined, attests);

interface Call {
  /** The request's method: `tools/call`, unless it is another. */
  readonly method?:      string;
  readonly name?:        string;
  readonly arguments?:   Record<string, unknown>;
  /** Whether the client is on MCP 2026-07-28. */
  readonly sessionless?: boolean;
  readonly afterAnswer?: AfterAnswer;
}

/**
 * Send `route` a request as `peer`'s client does, under the peer's own
 * certificate and a nonce of its own. `request` is what its lease signed.
 */
async function call(route: McpEdgeRoute, peer: string, asked: Call = {}, env = gateway) {
  const { method = "tools/call", name = CREATE.tool, sessionless = true, afterAnswer = createExecutionContext() } = asked;
  const nowMs = Date.now();
  const params = {
    name,
    arguments: asked.arguments ?? { scope: "repo:cloister", title: "one" },
    ...(sessionless ? { _meta: { "io.modelcontextprotocol/protocolVersion": REVISION, "io.modelcontextprotocol/clientCapabilities": { roots: {} } } } : {}),
  };
  const body = new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }));
  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const certB64 = await authority.mint({ scope: "*", peerFp: peer }, windowAt(nowMs, 300));
  const { request } = await signedRequest({
    url: URL_ASKED, body, tsMs: nowMs, nonce, certB64,
    headers: sessionless ? { "mcp-protocol-version": REVISION } : {},
  });
  const response = await route.handle(request, env, afterAnswer);
  const text = await response.clone().text();
  return {
    response,
    text,
    answer: JSON.parse(text) as JsonRpcResponse,
    request: canonicalRequestBytes("POST", URL_ASKED, String(nowMs), nonce, body),
  };
}

const bytesOf = (text: string) => new TextEncoder().encode(text);

describe("a call of a tool the route attests", () => {
  it("is a row that names the request before the tool is asked, and one that names the answer before the client has it", async () => {
    const peer = newPeer();
    const atTheTool: string[][] = [];
    const { backend, asked } = rosary(async () => { atTheTool.push(kinds((await recorded(peer)).chain)); });

    const { response, text, answer, request } = await call(edge(backend), peer);
    const { chain, pending } = await recorded(peer);

    // What the client and the tool see is the call's, as any other's.
    expect(asked).toEqual([{ scope: "repo:cloister", title: "one" }]);
    expect([response.status, response.headers.get("content-type")]).toEqual([200, "application/json"]);
    expect(answer.result).toMatchObject({ resultType: "complete", content: [{ type: "text" }] });

    // The tool was asked with the first row written, and the client answered with the second.
    expect(atTheTool).toEqual([["request/v1"]]);
    expect(kinds(chain)).toEqual(["request/v1", "answer/v1"]);
    expect(pending).toEqual([]);

    const requestHash = await digestBytes(request);
    const answerHash = await digestBytes(bytesOf(text));
    expect(chain.map((row) => [row.content_hash, row.request_hash, row.bead_id, row.origins !== null])).toEqual([
      [requestHash, requestHash, null, false],
      [answerHash, requestHash, "rosary-1", true],
    ]);
    // Both are of the one lease, and of one chain.
    expect(chain.map((row) => row.prev_self_ref)).toEqual([null, requestHash]);
    expect(chain[1]!.sig).toEqual(chain[0]!.sig);
    expect(chain[1]!.cert).toEqual(chain[0]!.cert);
    expect(chain.map((row) => row.scope)).toEqual(["*", "*"]);

    // The answer's receipt commits to the same two digests, and to the set the second row keeps.
    const receipt = await verifiedReceipt(response, key);
    expect([hexEncode(receipt.requestHash), hexEncode(receipt.bodyHash)]).toEqual([requestHash, answerHash]);
    assert(chain[1]!.origins !== null && receipt.originsHash !== undefined);
    expect(hexEncode(receipt.originsHash)).toBe(await digestBytes(bytesOf(chain[1]!.origins)));

    // And the blob store holds what each names.
    expect(await blobStoreStub(gateway).get(requestHash)).toEqual(request);
    expect(await blobStoreStub(gateway).get(answerHash)).toEqual(bytesOf(text));
  });

  it("is recorded as a client on the older revision asked and was answered", async () => {
    const peer = newPeer();
    const { text, answer, request } = await call(edge(rosary().backend), peer, { sessionless: false });
    expect(Object.keys(answer.result as object)).toEqual(["content"]);
    expect((await recorded(peer)).chain.map((row) => [row.content_hash, row.bead_id])).toEqual([
      [await digestBytes(request), null],
      [await digestBytes(bytesOf(text)), "rosary-1"],
    ]);
  });

  it("is two rows of its own, though another call of the peer's was answered with the same bytes", async () => {
    const peer = newPeer();
    const route = edge(ending(() => ({ content: [{ type: "text", text: '{"id":"bead-1","closed":true}' }] })));
    const answers = [await call(route, peer), await call(route, peer)];
    expect(answers[1]!.text).toBe(answers[0]!.text);
    const { chain } = await recorded(peer);
    expect(kinds(chain)).toEqual(["request/v1", "answer/v1", "request/v1", "answer/v1"]);
    expect(chain[3]!.content_hash).toBe(chain[1]!.content_hash);
    expect(new Set(chain.map((row) => row.request_hash)).size).toBe(2);
  });

  it("a call of another of the route's tools, another request that names the tool, and a call the gate admits with no lease leave no row", async () => {
    const peer = newPeer();
    const { backend, asked } = rosary();
    await call(edge(backend), peer, { name: "rsry_bead_search" });
    await call(edge(backend), peer, { method: "prompts/get" });
    // The pool's own env is dev mode with no authority, whose gate is off.
    const open = Object.assign({}, poolEnv, { ROSARY_MCP_URL: "http://rosary.stub/mcp" }) as unknown as Env;
    const { answer } = await call(edge(backend), peer, {}, open);
    expect(answer.result).toBeDefined();
    expect(asked.length).toBe(2);
    expect(await recorded(peer)).toEqual({ chain: [], pending: [] });
  });
});

describe("the bead an attested answer names", () => {
  /** Each complete result, and the bead its row names. Where it names none, the gateway says so in its log. */
  const RESULTS: [what: string, beadId: string, result: ToolResult, bead: string | null][] = [
    ["a structured result's", "/id", { content: [{ type: "text", text: "made it" }], structuredContent: { id: "bead-1" } }, "bead-1"],
    ["one deeper in it", "/bead/ids/1", { content: [], structuredContent: { bead: { ids: ["bead-1", "bead-2"] } } }, "bead-2"],
    ["the JSON of its one text", "/id", { content: [{ type: "text", text: '{"id":"bead-3"}' }] }, "bead-3"],
    ["none, in a text that is no JSON", "/id", { content: [{ type: "text", text: "made bead-4" }] }, null],
    ["none, in two texts", "/id", { content: [{ type: "text", text: '{"id":"bead-5"}' }, { type: "text", text: "{}" }] }, null],
    ["none, in a value that has no such member", "/bead", { content: [], structuredContent: { id: "bead-6" } }, null],
    ["none, in a member that is no text", "/id", { content: [], structuredContent: { id: 7 } }, null],
    ["none, in an empty text", "/id", { content: [], structuredContent: { id: "" } }, null],
    ["none, in a text no UTF-8 encodes", "/id", { content: [], structuredContent: { id: "\ud800" } }, null],
  ];

  it.each(RESULTS)("is %s", async (_what, beadId, result, bead) => {
    const peer = newPeer();
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { answer } = await call(edge(ending(() => result), [{ ...CREATE, beadId }]), peer);
    const said = warned.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      .filter((line) => line["target"] === "attested_call");

    expect(answer.result).toBeDefined();
    const { chain } = await recorded(peer);
    expect(chain.map((row) => [row.content_type, row.bead_id])).toEqual([["request/v1", null], ["answer/v1", bead]]);
    expect(said).toEqual(bead !== null ? [] : [
      { target: "attested_call", op: "bead_id", outcome: "not_named", tool: CREATE.tool, pointer: beadId },
    ]);
  });

  /** What else a call ends in, none of which wrote a bead: each is recorded, and nothing is amiss. */
  const OTHERS: [what: string, beadId: string, end: () => ToolResult][] = [
    ["the tool's own failure", "/id", () => ({ content: [{ type: "text", text: '{"id":"bead-8"}' }], isError: true })],
    ["a refusal", "/id", () => { throw new JsonRpcInvocationError(-32602, "no such repository"); }],
    ["a request for input", "/id", () => ({ resultType: "input_required", inputRequests: { where: { method: "roots/list" } }, id: "bead-9" })],
    ["an answer whose tool is declared to name none", "", () => ({ content: [], structuredContent: { id: "bead-10" } })],
  ];

  it.each(OTHERS)("is none in %s, which is recorded all the same", async (_what, beadId, end) => {
    const peer = newPeer();
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { text } = await call(edge(ending(end), [{ ...CREATE, beadId }]), peer);
    expect(warned.mock.calls.filter(([line]) => String(line).includes("attested_call"))).toEqual([]);
    const { chain } = await recorded(peer);
    expect(chain.map((row) => [row.content_type, row.bead_id])).toEqual([["request/v1", null], ["answer/v1", null]]);
    expect(chain[1]!.content_hash).toBe(await digestBytes(bytesOf(text)));
  });
});

describe("an attested call, a store that fails at each step (threat model §13.4)", () => {
  const NOT_ASKED = `the gateway could not record the call, and did not ask rsry_bead_create: ${REFUSED}`;
  const NOT_RECORDED = `rsry_bead_create was asked, and the gateway could not record its answer, which names bead rosary-1: ${REFUSED}`;

  const refuseBlobs = () => refuseRows(blobStoreStub(gateway), "store_blobs");
  const chainRefuses = (peer: string) =>
    refuseRows(trustStoreStub(gateway), "peer_attestations", `NEW.peer_fingerprint = '${peer}'`);
  async function trustStoreRefuses(peer: string): Promise<void> {
    await chainRefuses(peer);
    await refuseRows(trustStoreStub(gateway), "pending_attestations", `NEW.peer_fp = '${peer}'`);
  }

  it.each([
    ["the blob store does not take the request", () => refuseBlobs()],
    ["the trust store takes no row of it", (peer: string) => trustStoreRefuses(peer)],
  ])("%s: the tool is not asked, and nothing is recorded", async (_what, fail) => {
    const peer = newPeer();
    const { backend, asked } = rosary();
    await fail(peer);
    const { response, answer } = await call(edge(backend), peer);
    expect(answer).toEqual({ jsonrpc: "2.0", id: 7, error: { code: INTERNAL_ERROR, message: NOT_ASKED } });
    expect(response.status).toBe(200);
    expect(asked).toEqual([]);
    expect(await recorded(peer)).toEqual({ chain: [], pending: [] });
  });

  it.each([
    ["the blob store does not take the answer", () => refuseBlobs()],
    ["the trust store takes no row of it", (peer: string) => trustStoreRefuses(peer)],
  ])("%s: the client is told that the tool was asked, and which bead it named, and the request's row stands", async (_what, fail) => {
    const peer = newPeer();
    const { backend, asked } = rosary(() => fail(peer));
    const { answer, request } = await call(edge(backend), peer);
    expect(answer).toEqual({ jsonrpc: "2.0", id: 7, error: { code: INTERNAL_ERROR, message: NOT_RECORDED } });
    expect(asked.length).toBe(1);
    const { chain, pending } = await recorded(peer);
    expect(chain.map((row) => [row.content_type, row.content_hash])).toEqual([["request/v1", await digestBytes(request)]]);
    expect(pending).toEqual([]);
  });

  it("a row the chain does not take waits, whole, the call goes on, and the store's alarm lands it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const peer = newPeer();
    await chainRefuses(peer);
    const { text, answer, request } = await call(edge(rosary().backend), peer);
    expect(answer.result).toBeDefined();
    const waiting = await recorded(peer);
    expect(waiting.chain).toEqual([]);
    expect(waiting.pending.map((row) => [row.content_type, row.bead_id])).toEqual([["request/v1", null], ["answer/v1", "rosary-1"]]);

    await takeRows(trustStoreStub(gateway), "peer_attestations");
    await runAlarmAfter(trustStoreStub(gateway), RETRY_BACKOFF_MS[0]!);
    const { chain, pending } = await recorded(peer);
    expect(pending).toEqual([]);
    const requestHash = await digestBytes(request);
    expect(chain.map((row) => [row.content_hash, row.request_hash, row.bead_id]).sort()).toEqual([
      [requestHash, requestHash, null],
      [await digestBytes(bytesOf(text)), requestHash, "rosary-1"],
    ].sort());
  });
});

describe("an attested call's run ends, whether its caller waits or not", () => {
  /** What a request's `waitUntil` was given: the work the runtime is to see to its end. */
  function heldToTheEnd(): { afterAnswer: AfterAnswer; held: Promise<unknown>[] } {
    const held: Promise<unknown>[] = [];
    return { afterAnswer: { waitUntil: (promise) => { held.push(promise); } }, held };
  }

  it("the runtime is given the run to hold while the tool works, and what it holds ends once the answer is recorded", async () => {
    const peer = newPeer();
    const { afterAnswer, held } = heldToTheEnd();
    let heldAtTheTool = 0;
    const { backend } = rosary(async () => { heldAtTheTool = held.length; });
    const answered = call(edge(backend), peer, { afterAnswer });
    await vi.waitFor(() => expect(heldAtTheTool).toBe(1));

    // The caller has gone: only what the runtime holds is waited for.
    expect(await held[0]).toBeUndefined();
    expect(kinds((await recorded(peer)).chain)).toEqual(["request/v1", "answer/v1"]);
    await answered;
  });

  it("what the runtime holds ends without a rejection when the call is refused", async () => {
    const { afterAnswer, held } = heldToTheEnd();
    await refuseRows(blobStoreStub(gateway), "store_blobs");
    const { answer } = await call(edge(rosary().backend), newPeer(), { afterAnswer });
    expect(answer.error?.code).toBe(INTERNAL_ERROR);
    expect(held.length).toBe(1);
    expect(await held[0]).toBeUndefined();
  });

  it("an answer the edge gives with nothing attested holds nothing", async () => {
    const { afterAnswer, held } = heldToTheEnd();
    await call(edge(rosary().backend, []), newPeer(), { afterAnswer });
    expect(held).toEqual([]);
  });
});
