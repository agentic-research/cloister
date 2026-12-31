/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// An `mcpProxy` backend that names a vault service (ADR-0092; threat model rows
// W.21–W.23): the vault makes each of its requests, with the credential the
// service names. The vault here is the gateway's own Durable Object, and the
// upstream an MCP server that asks each request for its token (`MCP_HOST`,
// vitest.config.ts). Where a test needs an outcome the real vault gives rarely,
// it stands in for the binding, `VAULT_STORE`.
//
// How a declaration says it is in declaration.test.ts and runtime.test.ts, and
// what the proxy makes of an upstream's answers in mcp-proxy-dynamic.test.ts.

import { createExecutionContext, env as poolEnv, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CallToolResult, RequestContext } from "../../src/backends.ts";
import { McpProxyToolBackend } from "../../src/manifest/backends/mcp-proxy.ts";
import type { BackendVault } from "../../src/manifest/backends/vaulted-upstream.ts";
import { instantiate } from "../../src/manifest/runtime.ts";
import type { Gateway } from "../../src/manifest/types.ts";
import { buildServiceRegistry } from "../../src/manifest/vault-proxy-services.ts";
import { resetRootsStateForTests, setRoots } from "../../src/routes/roots-state.ts";
import type { ProxyCallReceipt, VaultOutcome } from "../../src/routes/vault-proxy.ts";
import { Router } from "../../src/router.ts";
import { _resetCache } from "../../src/storage/ca-bundle-cache.ts";
import type { Env, JsonRpcResponse } from "../../src/types.ts";
import { upstreamOrigins } from "../../src/wire/origin.ts";
import { ANONYMOUS_REQUEST, requestOf } from "../helpers/after-answer.ts";
import { declared, declaredProxy, type Part } from "../helpers/declared.ts";
import { testAuthority, windowAt } from "../helpers/lease-cert.ts";
import { signedRequest } from "../helpers/signed-request.ts";

const env = poolEnv as unknown as Env;
/** The token the MCP server asks for, which the pool binds under the name a service here gives. */
const { MCP_SERVER_TOKEN: TOKEN } = poolEnv as unknown as { MCP_SERVER_TOKEN: string };
const [ALICE, BOB] = ["a".repeat(64), "b".repeat(64)];
const [ALICES, BOBS] = [requestOf(ALICE), requestOf(BOB)];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetRootsStateForTests();
  _resetCache(); // Each test with an authority has one of its own.
});

/** One request, as the MCP server got it, but for its credential: `token` says whether that was the server's. */
interface Seen {
  method:  string;
  url:     string;
  headers: Record<string, string>;
  message: { method?: string; id?: unknown; result?: unknown };
  token:   boolean;
}

/** Each request the MCP server `name` got, in the order it got them. */
const seenBy = async (name: string): Promise<Seen[]> => (await fetch(`https://mcp.test/seen/${name}`)).json();
/** What each asked: its method, or the request it answers. */
const asked = (seen: Seen[]) => seen.map(({ message }) => message.method ?? `an answer to ${String(message.id)}`);

/** An answer of a server's to the request `id`, as the vault passes it on. */
type Answer = (id: unknown) => VaultOutcome;
type Services = Gateway["vaultProxyServices"];
type Spec = Part<Parameters<typeof declaredProxy>[0]>;

/** The vault service `name`, whose upstream is the MCP server `name`. */
const service = (name: string, over: Part<Services[number]> = {}): Part<Services[number]> => ({
  name,
  upstreamBaseUrl:   `https://mcp.test/${name}/mcp`,
  injection:         { authorizationBearer: null },
  credentialBinding: "MCP_SERVER_TOKEN",
  ...over,
});

/** The backend `name`, which lists the tools of the MCP server `name` as `<name>_…`. */
const spec = (name: string, over: Spec = {}): Spec =>
  ({ protocolMode: "next", dynamicTools: true, stripPrefix: `${name}_`, ...over });

/**
 * The backend `name` through a vault service of its name, in a vault of its
 * own, so that no test spends another's budget; and what its calls are
 * recorded as.
 */
function vaulted(name: string, over: { spec?: Spec; service?: Part<Services[number]> } = {}) {
  const receipts: ProxyCallReceipt[] = [];
  const metrics: Array<Record<string, string | number>> = [];
  const { vaultProxyServices } = declared({ vaultProxyServices: [service(name, over.service)] });
  const vault: BackendVault = {
    services:     buildServiceRegistry(vaultProxyServices),
    bundleIdName: `vault-of-${name}`,
    receipts:     { emit: (receipt) => { receipts.push(receipt); } },
    metrics:      { emit: ({ labels }) => { metrics.push(labels); } },
    backend:      name,
  };
  const none: typeof fetch = () => { throw new Error("the gateway made a request of its own"); };
  const backend = new McpProxyToolBackend(declaredProxy({ vaultService: name, ...spec(name, over.spec) }), `${name}_`, none, vault);
  return { backend, receipts, metrics };
}

/** What the tool answered, read from its text. */
const says = (result: unknown): unknown => JSON.parse(((result as CallToolResult).content[0] as { text: string }).text);
/** The message a call is refused with. */
const refusal = (call: Promise<unknown>): Promise<string> =>
  call.then((answer) => { throw new Error(`the call was answered: ${JSON.stringify(answer)}`); }, (error: Error) => error.message);

/** Each line the gateway logs, from here to the test's end. */
function logged(): string[] {
  const lines: string[] = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((line: unknown) => { lines.push(String(line)); });
  }
  return lines;
}

/**
 * An `env` whose vault answers each request as `answers` says, in turn, and
 * the last from then on; with the vaults it was asked for by name, and each
 * request as the vault got it.
 */
function standIn(...answers: Answer[]) {
  const rest = [...answers];
  const named: string[] = [];
  const got: Array<{ subject: string; service: string; caller: string; admits: readonly string[]; message: { method: string }; headers: Headers }> = [];
  const VAULT_STORE = {
    idFromName: (name: string) => { named.push(name); return name; },
    get: () => ({
      async proxyRequest(subject: string, name: string, caller: string, request: Request, { defaultAllowedSubs }: { defaultAllowedSubs: readonly string[] }): Promise<VaultOutcome> {
        const message = await request.json() as { id?: unknown; method: string };
        got.push({ subject, service: name, caller, admits: defaultAllowedSubs, message, headers: request.headers });
        return (rest.length > 1 ? rest.shift()! : rest[0]!)(message.id);
      },
    }),
  };
  return { env: { ...env, VAULT_STORE } as unknown as Env, named, got };
}
const result = (value: object, init?: ResponseInit): Answer => (id) =>
  ({ kind: "answered", response: Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", ...value } }, init) });
const DONE = result({ content: [{ type: "text", text: '"done"' }] });
const LISTED = result({ tools: [{ name: "echo", inputSchema: { type: "object" } }], ttlMs: 0, cacheScope: "private" });
/** The answers of a server's that opens the session `id`: to `initialize`, and to the notice that ends the handshake. */
const opens = (id: string): [Answer, Answer] => [
  result({ protocolVersion: "2024-11-05" }, { headers: { "mcp-session-id": id } }),
  () => ({ kind: "answered", response: new Response(null, { status: 202 }) }),
];
/** A server's own refusal, which the vault passes on as its answer. */
const answeredWith = (status: number): Answer => () => ({ kind: "answered", response: new Response("no", { status }) });
const refused = (status: number, headers: Record<string, string> = {}): Answer => () =>
  ({ kind: "refused", response: Response.json({ error: "refused" }, { status, headers }) });

describe("an mcpProxy backend through a vault service", () => {
  /** A listing, a call, and a call whose tool asks for the caller's roots; and what each came to. */
  async function exchange(backend: McpProxyToolBackend, name: string, over: Partial<Env> = {}) {
    setRoots(ALICE, [{ uri: "file:///work", name: "work" }]);
    const bound = { ...env, ...over } as Env;
    await backend.refreshTools(bound, ALICES);
    return {
      lists: backend.tools().map((tool) => tool.name.replace(name, "")),
      echo:  says(await backend.invoke(`${name}_echo`, { text: "é", n: [1] }, bound, ALICES)),
      roots: says(await backend.invoke(`${name}_roots`, {}, bound, ALICES)),
    };
  }

  for (const [title, over, sent] of [
    ["on MCP 2026-07-28", { protocolMode: "next" }, ["server/discover", "tools/list", "tools/call", "tools/call", "an answer to where"]],
    ["in a session of the legacy revision", { protocolMode: "current", requiresSession: true },
      ["initialize", "notifications/initialized", "tools/list", "tools/call", "tools/call", "an answer to where"]],
  ] satisfies Array<[string, Spec, string[]]>) {
    it(`sends its server what a backend at the server's URL sends, with the credential the service names, ${title}`, async () => {
      const [through, at] = [`${over.protocolMode}-vaulted`, `${over.protocolMode}-direct`];
      const { backend, receipts, metrics } = vaulted(through, { spec: over });
      const lines = logged();
      const outcome = await exchange(backend, through);
      expect(outcome).toEqual({ lists: ["_echo", "_roots"], echo: { text: "é", n: [1] }, roots: { roots: [{ uri: "file:///work", name: "work" }] } });

      // The same backend at its server's URL, whose own request carries the token.
      const direct = new McpProxyToolBackend(declaredProxy({ urlBinding: "MCP_URL", ...spec(at, over) }), `${at}_`, (input, init) => {
        const request = new Request(input, init);
        request.headers.set("authorization", `Bearer ${TOKEN}`);
        return fetch(request);
      });
      expect(await exchange(direct, at, { MCP_URL: `https://mcp.test/${at}/mcp` } as Partial<Env>)).toEqual(outcome);

      const [vaultSent, directSent] = [await seenBy(through), await seenBy(at)];
      expect(asked(vaultSent)).toEqual(sent);
      expect(vaultSent.map(({ token }) => token)).toEqual(sent.map(() => true));
      expect(JSON.parse(JSON.stringify(vaultSent).replaceAll(through, () => at))).toEqual(directSent);

      // Each request made for the caller has a receipt, and what was asked for the listing has none.
      const own = sent.length - 3;
      expect(metrics.map(({ peer_fp }) => peer_fp)).toEqual([...sent.slice(0, own).map(() => `backend:${through}`), ALICE, ALICE, ALICE]);
      const sizes = vaultSent.slice(own).map(({ message }) => new TextEncoder().encode(JSON.stringify(message)).length);
      expect(receipts.map(({ peerFp, service: name, upstreamStatus, upstreamUrlPath, requestSizeBytes }) => ({ peerFp, name, upstreamStatus, upstreamUrlPath, requestSizeBytes }))).toEqual(
        [200, 200, 202].map((upstreamStatus, index) => ({ peerFp: ALICE, name: through, upstreamStatus, upstreamUrlPath: "", requestSizeBytes: sizes[index] })));
      expect(JSON.stringify({ outcome, receipts, metrics, lines })).not.toContain(TOKEN);
    });
  }

  it("asks at the base as it is declared, its last slash too", async () => {
    for (const [name, path] of [["bare", ""], ["slash", "/"], ["slashes", "//"], ["longer", "/v1/mcp/"]] as const) {
      const { backend } = vaulted(name, { service: { upstreamBaseUrl: `https://mcp.test/${name}${path}` } });
      expect(says(await backend.invoke(`${name}_echo`, { at: path }, env, ALICES))).toEqual({ at: path });
      expect((await seenBy(name)).map(({ url }) => url)).toEqual([`https://mcp.test/${name}${path}`]);
    }
  });

  it("spends, for one peer, nothing another peer or the backend's listing is asked for with", async () => {
    // Two requests a minute for each who asks: a listing is two.
    const { backend, receipts, metrics } = vaulted("spent", { service: { rateLimitPerMinute: 2 } });
    const call = (peerFp: string) => backend.invoke("spent_echo", { for: peerFp }, env, requestOf(peerFp));
    for (let i = 0; i < 2; i += 1) expect(says(await call(ALICE))).toEqual({ for: ALICE });
    expect(await refusal(call(ALICE))).toMatch(/^vault service "spent" takes no more calls from this caller for now: try again in \d+ seconds$/);
    expect(says(await call(BOB))).toEqual({ for: BOB });
    await backend.refreshTools(env, ALICES);
    expect(backend.tools().map(({ name }) => name)).toEqual(["spent_echo", "spent_roots"]);
    expect(says(await call(BOB))).toEqual({ for: BOB });
    expect(await refusal(call(BOB))).toMatch(/ from this caller for now: /);

    // The two that were refused reached no server, so nothing records them.
    expect(asked(await seenBy("spent"))).toEqual(["tools/call", "tools/call", "tools/call", "server/discover", "tools/list", "tools/call"]);
    expect(metrics.map(({ peer_fp }) => peer_fp)).toEqual([ALICE, ALICE, BOB, "backend:spent", "backend:spent", BOB]);
    expect(receipts.map(({ peerFp }) => peerFp)).toEqual([ALICE, ALICE, BOB, BOB]);
  });

  it("counts a session for the peer whose request needs one, and where that peer can have none opened, keeps the one held for the others", async () => {
    const { backend, metrics } = vaulted("kept", { spec: { protocolMode: "current", requiresSession: true } });
    const { env: bound, got } = standIn(
      ...opens("the-first"), DONE,                   // Alice's call finds no session.
      answeredWith(404), refused(429, { "retry-after": "30" }), // The server refuses her next, and she has no budget left to have one opened.
      DONE,                                          // Bob's goes on in the one held.
      answeredWith(404), ...opens("the-second"), DONE, // The server refuses his next, and he has another opened,
      DONE,                                          // which Alice's goes in.
    );
    const call = (peerFp: string) => backend.invoke("kept_echo", {}, bound, requestOf(peerFp));
    expect(says(await call(ALICE))).toBe("done");
    expect(await refusal(call(ALICE))).toBe('vault service "kept" takes no more calls from this caller for now: try again in 30 seconds');
    for (const peer of [BOB, BOB, ALICE]) expect(says(await call(peer))).toBe("done");
    expect(got.map(({ subject, message, headers }) => [subject, message.method, headers.get("mcp-session-id")])).toEqual([
      [ALICE, "initialize", null], [ALICE, "notifications/initialized", "the-first"], [ALICE, "tools/call", "the-first"],
      [ALICE, "tools/call", "the-first"], [ALICE, "initialize", null],
      [BOB, "tools/call", "the-first"],
      [BOB, "tools/call", "the-first"], [BOB, "initialize", null], [BOB, "notifications/initialized", "the-second"], [BOB, "tools/call", "the-second"],
      [ALICE, "tools/call", "the-second"],
    ]);
    // Each but the one the vault refused was made, and is recorded for the peer it was made for.
    expect(metrics.map(({ peer_fp }) => peer_fp)).toEqual(got.filter((_, index) => index !== 4).map(({ subject }) => subject));
  });

  it("asks for a listing for itself and, once that has failed, for each peer that lists until one succeeds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { backend } = vaulted("again");
    const lines = logged();
    const DISCOVERED = result({ supportedVersions: ["2026-07-28"] });
    const { env: bound, got } = standIn(
      answeredWith(503),
      DISCOVERED, refused(429, { "retry-after": "1" }),
      refused(429, { "retry-after": "7" }),
      DISCOVERED, LISTED,
      DISCOVERED, answeredWith(503),
      DISCOVERED, LISTED,
    );
    const lists = async (request: RequestContext) => {
      got.length = 0;
      await backend.refreshTools(bound, request);
      return { for: got.map(({ subject }) => subject), listed: backend.tools().length };
    };
    const ITSELF = "backend:again";
    expect(await lists(ALICES)).toEqual({ for: [ITSELF], listed: 0 });
    expect(await lists(ALICES)).toEqual({ for: [ALICE, ALICE], listed: 0 });
    // A peer no lease names has no budget to ask with.
    expect(await lists(ANONYMOUS_REQUEST)).toEqual({ for: [ITSELF], listed: 0 });
    expect(await lists(BOBS)).toEqual({ for: [BOB, BOB], listed: 1 });
    expect(await lists(ALICES)).toEqual({ for: [], listed: 1 });

    vi.setSystemTime(Date.now() + 60_000);
    expect(await lists(ALICES)).toEqual({ for: [ITSELF, ITSELF], listed: 1 });
    expect(await lists(ALICES)).toEqual({ for: [ALICE, ALICE], listed: 1 });
    expect(lines.map((line) => (JSON.parse(line) as { err: { message: string } }).err.message)).toEqual([
      "upstream server/discover returned HTTP 503: no",
      'vault service "again" takes no more calls from this caller for now: try again in 1 second',
      'vault service "again" takes no more calls from backend "again" for now: try again in 7 seconds',
      "upstream tools/list returned HTTP 503: no",
    ]);
  });

  it("asks for each page of a listing for whom the listing is made", async () => {
    const { backend } = vaulted("paged", { spec: { protocolMode: "current" } });
    logged();
    const FIRST = result({ tools: [{ name: "echo", inputSchema: { type: "object" } }], nextCursor: "the second" });
    const LAST = result({ tools: [{ name: "roots", inputSchema: { type: "object" } }] });
    const { env: bound, got } = standIn(FIRST, refused(429, { "retry-after": "1" }), FIRST, LAST);
    await backend.refreshTools(bound, ALICES);
    expect(backend.tools()).toEqual([]);
    await backend.refreshTools(bound, BOBS);
    expect(backend.tools().map(({ name }) => name)).toEqual(["paged_echo", "paged_roots"]);
    expect(got.map(({ subject }) => subject)).toEqual(["backend:paged", "backend:paged", BOB, BOB]);
  });

  it("asks again for a peer that waited on what the vault refused another, and not on what its server did", async () => {
    const session: Spec = { protocolMode: "current", requiresSession: true };
    const calls = (name: string, ...answers: Answer[]) => {
      const { backend } = vaulted(name, { spec: session });
      const { env: bound, got } = standIn(...answers);
      const [alices, bobs] = [ALICES, BOBS].map((request) => backend.invoke(`${name}_echo`, {}, bound, request));
      return { alices: alices!, bobs: bobs!, sent: () => got.map(({ subject, message }) => [subject, message.method]) };
    };
    const byVault = calls("waited", refused(429, { "retry-after": "30" }), ...opens("bobs"), DONE);
    expect(await refusal(byVault.alices)).toMatch(/ from this caller for now: try again in 30 seconds$/);
    expect(says(await byVault.bobs)).toBe("done");
    expect(byVault.sent()).toEqual([[ALICE, "initialize"], [BOB, "initialize"], [BOB, "notifications/initialized"], [BOB, "tools/call"]]);

    const byServer = calls("refusing", answeredWith(503));
    const words = "upstream unreachable: upstream initialize returned HTTP 503: no";
    expect(await Promise.all([refusal(byServer.alices), refusal(byServer.bobs)])).toEqual([words, words]);
    expect(byServer.sent()).toEqual([[ALICE, "initialize"]]);

    // A listing is waited on as a session is. The backend's own has failed, so each peer's is its own.
    logged();
    const { backend } = vaulted("waited-on");
    const { env: bound, got } = standIn(answeredWith(503), refused(429, { "retry-after": "30" }), result({}), LISTED);
    await backend.refreshTools(bound, ALICES);
    await Promise.all([backend.refreshTools(bound, ALICES), backend.refreshTools(bound, BOBS)]);
    expect(got.map(({ subject }) => subject)).toEqual(["backend:waited-on", ALICE, BOB, BOB]);
    expect(backend.tools()).toHaveLength(1);
  });

  it("holds each backend of one service to a budget of its own for its listing", async () => {
    const lists = (backend: string) => {
      const { vaultProxyServices } = declared({ vaultProxyServices: [service("shared", { rateLimitPerMinute: 2 })] });
      const metrics: unknown[] = [];
      const vault: BackendVault = {
        services: buildServiceRegistry(vaultProxyServices), bundleIdName: "vault-of-shared", backend,
        receipts: { emit: () => { throw new Error("a listing is made for no peer"); } },
        metrics:  { emit: ({ labels }) => { metrics.push(labels.peer_fp); } },
      };
      const listing = new McpProxyToolBackend(declaredProxy({ vaultService: "shared", ...spec(backend) }), `${backend}_`, undefined, vault);
      return listing.refreshTools(env, ALICES).then(() => ({ tools: listing.tools().map(({ name }) => name), metrics }));
    };
    expect(await Promise.all(["one", "two", "three"].map(lists))).toEqual(["one", "two", "three"].map((backend) => (
      { tools: [`${backend}_echo`, `${backend}_roots`], metrics: [`backend:${backend}`, `backend:${backend}`] })));
  });

  it("makes no call for a caller no lease names, and lists its tools all the same", async () => {
    const { backend, receipts, metrics } = vaulted("open");
    await backend.refreshTools(env, ANONYMOUS_REQUEST);
    expect(backend.tools().map(({ name }) => name)).toEqual(["open_echo", "open_roots"]);
    const words = "a call through the vault is made for the peer its lease names, and this one has no lease, since the gateway's lease gate is open: "
      + 'nothing was sent to the vault service "open" (ADR-0092)';
    expect(await refusal(backend.invoke("open_echo", {}, env, ANONYMOUS_REQUEST))).toBe(words);
    expect(asked(await seenBy("open"))).toEqual(["server/discover", "tools/list"]);
    expect([receipts, metrics.length]).toEqual([[], 2]);
  });

  it("tells its server that a peer's roots changed for that peer, and for no peer nothing", async () => {
    const { backend, metrics } = vaulted("told", { spec: { protocolMode: "current", requiresSession: true } });
    const lines = logged();
    await backend.notifyRootsChanged(env, ANONYMOUS_REQUEST);
    expect(lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([expect.objectContaining({
      target: "mcp_proxy", op: "notify_roots_changed", outcome: "failed", prefix: "told_", vaultService: "told",
      err: expect.objectContaining({ message: expect.stringContaining("this one has no lease") }),
    })]);
    await backend.notifyRootsChanged(env, ALICES);
    expect(asked(await seenBy("told"))).toEqual(["initialize", "notifications/initialized", "notifications/roots/list_changed"]);
    expect(metrics.map(({ peer_fp }) => peer_fp)).toEqual([ALICE, ALICE, ALICE]);
    expect(lines).toHaveLength(1);
  });

  it("asks no other way when no vault is bound, and says so", async () => {
    const { backend } = vaulted("unbound");
    const bound = { ...env, VAULT_STORE: undefined } as unknown as Env;
    const lines = logged();
    const missing = 'manifest: no vault is bound (VAULT_STORE) to ask its service "unbound" through — cannot';
    expect(await refusal(backend.invoke("unbound_echo", {}, bound, ALICES))).toBe(`${missing} route unbound_* calls`);
    await backend.refreshTools(bound, ALICES);
    expect(backend.tools()).toEqual([]);
    expect(lines.map((line) => (JSON.parse(line) as { err: { message: string } }).err.message)).toEqual([`${missing} list unbound_* tools`]);
    expect(backend.contentOrigin(bound)).toEqual([]);
    expect(backend.contentOrigin(env)).toEqual(upstreamOrigins("https://mcp.test/unbound/mcp"));
  });

  it("says the vault refused, and why is the operator's to read, when the secret was not given", async () => {
    const { backend, receipts, metrics } = vaulted("ungiven", { service: { credentialBinding: "NOBODY_GAVE_IT" } });
    expect(await refusal(backend.invoke("ungiven_echo", {}, env, ALICES))).toBe(
      `the vault sent nothing to its service "ungiven": it refused the request (HTTP 404), and the gateway's log says why`);
    expect([await seenBy("ungiven"), receipts, metrics]).toEqual([[], [], []]);
  });

  it("takes a refusal of the vault's for no answer of its server's: it asks once, and changes nothing", async () => {
    // A server that refuses a call under "auto" is spoken to on the legacy
    // revision from then on, and one that refuses a call in a session is asked
    // for another.
    const auto = vaulted("auto", { spec: { protocolMode: "auto" } });
    const first = standIn(refused(429, { "retry-after": "1" }), DONE, answeredWith(400), DONE);
    expect(await refusal(auto.backend.invoke("auto_echo", {}, first.env, ALICES))).toBe(
      'vault service "auto" takes no more calls from this caller for now: try again in 1 second');
    expect(says(await auto.backend.invoke("auto_echo", {}, first.env, ALICES))).toBe("done");
    expect(says(await auto.backend.invoke("auto_echo", {}, first.env, ALICES))).toBe("done");
    expect(first.got.map(({ subject, message, headers }) => [subject, message.method, headers.get("mcp-protocol-version")])).toEqual(
      ["2026-07-28", "2026-07-28", "2026-07-28", null].map((revision) => [ALICE, "tools/call", revision]));

    const session = vaulted("session", { spec: { protocolMode: "current", requiresSession: true } });
    const second = standIn(...opens("the-first"), refused(429, { "retry-after": "30" }), DONE);
    expect(await refusal(session.backend.invoke("session_echo", {}, second.env, ALICES))).toMatch(/ try again in 30 seconds$/);
    expect(says(await session.backend.invoke("session_echo", {}, second.env, ALICES))).toBe("done");
    expect(second.got.map(({ message, headers }) => [message.method, headers.get("mcp-session-id")])).toEqual([
      ["initialize", null], ["notifications/initialized", "the-first"], ["tools/call", "the-first"], ["tools/call", "the-first"],
    ]);

    // One for whom no session can be opened now is told so, as it is of a call.
    const opening = vaulted("opening", { spec: { protocolMode: "current", requiresSession: true } });
    const third = standIn(refused(429, { "retry-after": "2" }));
    expect(await refusal(opening.backend.invoke("opening_echo", {}, third.env, ALICES))).toBe(
      'vault service "opening" takes no more calls from this caller for now: try again in 2 seconds');
    expect(third.got).toHaveLength(1);
  });

  it("says of a request that got no answer what is known of it, and passes a refusal of its server's on as one", async () => {
    const { backend } = vaulted("lost");
    const cases: Array<[answer: Answer, said: string]> = [
      [() => ({ kind: "unreached" }), "upstream unreachable: the vault's request failed before an answer came"],
      [() => ({ kind: "stopped" }), "upstream unreachable: the vault's request was stopped before an answer came"],
      [() => ({ kind: "unknown" }), "upstream unreachable: the vault failed, so whether it sent the request is not known"],
      [() => { throw new Error("the vault's own words"); }, "upstream unreachable: the vault failed, so whether it sent the request is not known"],
      [() => ({ kind: "answered", response: new Response("slow down", { status: 429, headers: { "retry-after": "9" } }) }), "upstream returned HTTP 429: slow down"],
      [refused(503, { "retry-after": "5" }), `the vault sent nothing to its service "lost": it refused the request (HTTP 503), and the gateway's log says why`],
      [refused(429), `the vault sent nothing to its service "lost": it refused the request (HTTP 429), and the gateway's log says why`],
    ];
    logged();
    for (const [answer, said] of cases) {
      expect(await refusal(backend.invoke("lost_echo", {}, standIn(answer).env, ALICES))).toBe(said);
    }
  });

  it("cannot be made without the vault that has its service", () => {
    const proxied = declaredProxy({ vaultService: "here", ...spec("here") });
    const vault = { services: new Map(), bundleIdName: "router", receipts: { emit() {} }, metrics: { emit() {} }, backend: "here" };
    const names = 'manifest: a backend names the vault service "here", and was made with';
    expect(() => new McpProxyToolBackend(proxied, "here_")).toThrow(new TypeError(`${names} no vault`));
    expect(() => new McpProxyToolBackend(proxied, "here_", undefined, vault)).toThrow(new TypeError(`${names} a vault that has none of that name`));
  });
});

describe("a gateway that declares one", () => {
  /**
   * A gateway whose tools `<name>_…` are its vault service `name`'s, asked for
   * as `speaks` says, and which has a vault route when `bundleIdName` is given.
   */
  const gateway = (name: string, { bundleIdName, speaks, ...over }: Part<Services[number]> & { bundleIdName?: string; speaks?: Spec } = {}) => new Router(instantiate(declared({
    vaultProxyServices: [service(name, over)],
    routes: [
      { path: "/mcp", kind: { mcp: { backends: [{ name, handlesPrefix: `${name}_`, kind: { mcpProxy: { vaultService: name, ...spec(name, speaks) } } }] } } },
      ...(bundleIdName === undefined ? [] : [{ path: "/vault/proxy", kind: { vaultProxy: { bundleIdName } } }]),
    ],
  })));

  /** What the gateway answers `request`. */
  async function answered(router: Router, request: Request, bound: Env): Promise<Response> {
    const ctx = createExecutionContext();
    const response = await router.handle(request, bound, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }

  /** A request of MCP's, as a client on 2026-07-28 writes one. */
  const message = (method: string, params: object = {}) => JSON.stringify({
    jsonrpc: "2.0", id: 1, method,
    params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
  });

  /** What a gateway with an authority binds, and a request of the peer `peerFp`'s to it, under a lease for anything a lease can be for. */
  async function leased() {
    const authority = await testAuthority();
    const bundle = await authority.caBundle();
    const bound = { ...env, INTERLACE_ROOT_PUBKEY: authority.masterPubkeyB64Std, NOTME: { fetch: async () => Response.json(bundle) } } as unknown as Env;
    const asks = async (path: string, body: string, peerFp = ALICE, headers: Record<string, string> = { "mcp-protocol-version": "2026-07-28" }) => {
      const tsMs = Date.now();
      const { request } = await signedRequest({
        url: `https://localhost${path}`, body: new TextEncoder().encode(body), tsMs, nonce: crypto.getRandomValues(new Uint8Array(16)),
        certB64: await authority.mint({ scope: "*", peerFp }, windowAt(tsMs, 300)), headers,
      });
      return request;
    };
    return { bound, asks };
  }

  it("uses the service for its tools and each of their callers, and gives no caller the service", async () => {
    const { bound, asks } = await leased();
    const lines = logged();
    const call = message("tools/call", { name: "front_echo", arguments: { from: "a tool" } });

    const router = gateway("front", { bundleIdName: "vault-of-front" });
    const byTool = await answered(router, await asks("/mcp", call), bound);
    expect(says((await byTool.json() as JsonRpcResponse).result)).toEqual({ from: "a tool" });
    const byRoute = await answered(router, await asks("/vault/proxy/front", call), bound);
    expect([byRoute.status, await seenBy("front").then(asked)]).toEqual([404, ["tools/call"]]);

    // Only a service that names the peer admits it at the route, and then it writes the request itself.
    const admitting = gateway("admitting", { bundleIdName: "vault-of-admitting", defaultAllowedSubs: [ALICE] });
    expect((await answered(admitting, await asks("/vault/proxy/admitting", message("tools/list")), bound)).status).toBe(200);
    expect((await answered(admitting, await asks("/vault/proxy/admitting", message("tools/list"), BOB), bound)).status).toBe(404);
    expect(await seenBy("admitting").then(asked)).toEqual(["tools/list"]);

    // The gateway's log has a receipt and a count of each call the vault made,
    // for the peer whose lease it is, and in no line the token.
    const recorded = lines.flatMap((line) => {
      const { kind, peerFp, service: name, labels } = JSON.parse(line) as Record<"kind" | "peerFp" | "service", string> & { labels?: Record<string, string> };
      return kind === "receipt" ? [[kind, name, peerFp]] : kind === "metric" ? [[kind, labels!.service, labels!.peer_fp]] : [];
    });
    expect(recorded).toEqual(["front", "admitting"].flatMap((name) => [["receipt", name, ALICE], ["metric", name, ALICE]]));
    expect(lines.join("\n")).not.toContain(TOKEN);
  });

  it("counts what a request causes for the peer its lease names: a call, a listing asked for again, and the notice of its roots", async () => {
    const { bound, asks } = await leased();
    logged();
    const { env: { VAULT_STORE }, got } = standIn(answeredWith(503), ...opens("one"), LISTED, DONE);
    const router = gateway("leased", { speaks: { protocolMode: "current", requiresSession: true } });
    // A client on the legacy revision, the one that tells of its roots.
    for (const [method, peerFp, params] of [
      ["tools/list", BOB], ["tools/list", BOB], ["tools/call", ALICE, { name: "leased_echo", arguments: {} }], ["notifications/roots/list_changed", BOB],
    ] as Array<[method: string, peerFp: string, params?: object]>) {
      const message = { jsonrpc: "2.0", method, params, ...(method.startsWith("notifications/") ? {} : { id: 1 }) };
      const response = await answered(router, await asks("/mcp", JSON.stringify(message), peerFp, {}), { ...bound, VAULT_STORE });
      expect([method, response.status]).toEqual([method, method.startsWith("notifications/") ? 202 : 200]);
    }
    expect(got.map(({ subject, message }) => [subject, message.method])).toEqual([
      ["backend:leased", "initialize"],
      [BOB, "initialize"], [BOB, "notifications/initialized"], [BOB, "tools/list"],
      [ALICE, "tools/call"],
      [BOB, "notifications/roots/list_changed"],
    ]);
  });

  it("asks the vault its vault route asks, and the default one where it has no such route", async () => {
    const { bound, asks } = await leased();
    logged();
    for (const [bundleIdName, vault] of [["mine", "mine"], ["", "router"], [undefined, "router"]] as const) {
      const { env: { VAULT_STORE }, named, got } = standIn(result({ tools: [], ttlMs: 0, cacheScope: "private" }));
      const router = gateway("named", { bundleIdName, defaultAllowedSubs: [ALICE] });
      const lists = async (path: string) => {
        expect((await answered(router, await asks(path, message("tools/list")), { ...bound, VAULT_STORE })).status).toBe(200);
      };
      /** A request as the vault got it, which admits the one who asks. */
      const from = (asker: string, method: string) => ({ subject: asker, name: "named", caller: asker, admits: [asker], method });
      const byTools = ["server/discover", "tools/list"].map((method) => from("backend:named", method));
      await lists("/mcp");
      if (bundleIdName !== undefined) await lists("/vault/proxy/named");
      expect(got.map(({ subject, service: name, caller, admits, message: { method } }) => ({ subject, name, caller, admits, method }))).toEqual(
        [...byTools, ...(bundleIdName === undefined ? [] : [from(ALICE, "tools/list")])]);
      expect(named).toEqual(got.map(() => vault));
    }
  });
});
