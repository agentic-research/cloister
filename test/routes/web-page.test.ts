// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KindName } from "../../src/manifest/route-claims.ts";
import { McpEdgeRoute, MAX_REQUEST_BODY_BYTES } from "../../src/routes/mcp.ts";
import { unnamedPage } from "../../src/routes/web-page.ts";
import type { Env } from "../../src/types.ts";
import { buildHeadersCommittedBytes, sha256 } from "../../src/wire/receipts.ts";
import { ACTOR_FINGERPRINT, ACTOR_KEY_B64 } from "../helpers/actor.ts";
import { CLAIMED, gatewayReaching } from "../helpers/every-kind.ts";
import { testAuthority, windowAt } from "../helpers/lease-cert.ts";
import { receiptKey, verifiedReceipt } from "../helpers/receipt-key.ts";
import { GOLDEN_GATEWAY, signedMcpRequest } from "../helpers/signed-request.ts";
import { notAllowed, wholeAnswer } from "../helpers/whole-answer.ts";

// Which web pages the gateway serves (src/routes/web-page.ts; ADR-0015 and
// ADR-0053, amended 2026-12-26). A browser writes whose page asked in `Origin`,
// and the operator names the pages the gateway serves in ALLOWED_ORIGINS.

/** A page the operator names, and one it does not. */
const NAMED = "https://app.example";
const PAGE = "https://page.example";
const WHY = "a web page asked, and ALLOWED_ORIGINS does not name its origin";

let warned: Array<Record<string, unknown>>;
beforeEach(() => {
  warned = [];
  vi.spyOn(console, "warn").mockImplementation((line: string) => {
    warned.push(JSON.parse(line));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("the pages ALLOWED_ORIGINS names", () => {
  const read = (setting: string | null | undefined, origin: string) =>
    unnamedPage(new Request("https://gateway.example/mcp", { headers: { origin } }), { ALLOWED_ORIGINS: setting } as Env);

  it.each<{ setting: string; named: string[]; not: string[] }>([
    {
      setting: "https://app.example",
      named:   ["https://app.example"],
      not:     ["http://app.example", "https://app.example:8443", "https://api.app.example", "https://app.example.org", "https://APP.example", "app.example", "null", ""],
    },
    { setting: "https://app.example:8443", named: ["https://app.example:8443"], not: ["https://app.example"] },
    // Every port, the one a browser leaves out because it is the scheme's own among them.
    {
      setting: "http://localhost:*",
      named:   ["http://localhost", "http://localhost:8787", "http://localhost:65535"],
      not:     ["https://localhost:8787", "http://127.0.0.1:8787", "http://localhost.example:8787", "http://LOCALHOST:8787", "http://localhost:80", "http://localhost:x", "http://localhost:"],
    },
    { setting: "http://[::1]:*", named: ["http://[::1]:3000"], not: ["http://[::2]:3000"] },
    // A window of a desktop application, and an extension's page.
    { setting: "tauri://localhost,chrome-extension://abc", named: ["tauri://localhost", "chrome-extension://abc"], not: ["https://localhost", "chrome-extension://abd"] },
    { setting: " https://app.example , ,http://localhost:*,", named: ["https://app.example", "http://localhost:3000"], not: ["https://page.example"] },
    // Every page, one whose origin a browser writes as "null" among them.
    { setting: " * ", named: ["https://page.example", "null", "file://"], not: [] },
  ])("$setting names the pages of its origins and no other", ({ setting, named, not }) => {
    for (const origin of named) expect(read(setting, origin), origin).toBeUndefined();
    for (const origin of not) expect(read(setting, origin), origin).toEqual({ origin });
  });

  // null is what workerd binds when the gateway's host declares the value and
  // its process lacks the variable (ADR-0090 §5).
  it.each([[undefined], [null], [""], ["  "], [" , "]])("%j names none", (setting) => {
    expect(read(setting, PAGE)).toEqual({ origin: PAGE });
  });

  it.each([
    "https://app.example/", "https://APP.example", "https://app.example:443", "https://app.example/mcp", "https://user@app.example",
    "app.example", "localhost:3000", "//app.example", "null", "https://*.app.example", "*://app.example", "https://app.example:8443:*",
    "http://localhost:80:*", "*:*", ":*", "*", "https://app.example https://page.example",
  ])("%s is no origin as a browser writes one, so it names none, and the refusal says so", (entry) => {
    for (const origin of ["https://app.example", "http://localhost:3000", entry]) {
      expect(read(`${entry},https://named.example`, origin)).toEqual({ origin, not_origins: [entry] });
    }
    expect(read(`${entry},https://named.example`, "https://named.example")).toBeUndefined();
  });

  it("are no matter to a request no page asked for", () => {
    for (const setting of ["", "*", NAMED]) {
      expect(unnamedPage(new Request("https://gateway.example/mcp"), { ALLOWED_ORIGINS: setting } as Env)).toBeUndefined();
    }
  });
});

describe("a web page's request at /mcp", () => {
  const edge = new McpEdgeRoute([], GOLDEN_GATEWAY);
  const ask = (request: Request, over: Partial<Env> = {}) =>
    edge.handle(request, Object.assign({}, env, { ALLOWED_ORIGINS: NAMED }, over) as Env, createExecutionContext());
  const by = (method: string, headers: Record<string, string> = {}, body: string | null = null) =>
    new Request("https://gateway.example/mcp", { method, headers: { ...(body === null ? {} : { "content-type": "application/json" }), ...headers }, body });
  const CALL = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" });
  /** A root the gate pins with no notme behind it: the gate enforces, and refuses every call. */
  const PINNED: Partial<Env> = { INTERLACE_ROOT_PUBKEY: ACTOR_KEY_B64 };

  it.each(["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"])("is refused by %s when the operator does not name the page, whether the lease gate is off or on", async (method) => {
    for (const over of [{}, PINNED]) {
      warned.length = 0;
      const preflight = { "access-control-request-method": "POST" };
      expect(await wholeAnswer(await ask(by(method, { origin: PAGE, ...preflight }), over))).toEqual({
        status:  403,
        headers: { "content-type": "application/json" },
        content: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: WHY } }),
      });
      expect(warned).toEqual([{ target: "mcp_edge", op: "web_page", outcome: "refused", origin: PAGE }]);
    }
  });

  it("is refused before its message is read, whatever it holds", async () => {
    for (const [body, more] of [[CALL, {}], ["{", {}], [CALL, { "content-length": String(MAX_REQUEST_BODY_BYTES + 1) }]] as const) {
      const request = by("POST", { origin: PAGE, ...more }, body);
      expect((await ask(request)).status).toBe(403);
      expect(request.bodyUsed).toBe(false);
    }
  });

  it("is refused on the sessionless revision with no id, since that revision has none for a request not read", async () => {
    const answer = await ask(by("POST", { origin: PAGE, "mcp-protocol-version": "2026-07-28" }, CALL));
    expect([answer.status, await answer.json()]).toEqual([403, { jsonrpc: "2.0", error: { code: -32000, message: WHY } }]);
  });

  it("is refused with the entries of the setting that are no origin in the log", async () => {
    await ask(by("POST", { origin: "https://app.example" }, CALL), { ALLOWED_ORIGINS: "https://app.example/,http://localhost:*" });
    expect(warned).toEqual([{
      target: "mcp_edge", op: "web_page", outcome: "refused", origin: "https://app.example", not_origins: ["https://app.example/"],
    }]);
  });

  // Each answer the edge writes, by where it writes it.
  it.each<{ what: string; status: number; request: (headers: Record<string, string>) => Request; over?: Partial<Env> }>([
    { what: "a call", status: 200, request: (headers) => by("POST", headers, CALL) },
    { what: "a notification", status: 202, request: (headers) => by("POST", headers, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })) },
    { what: "a call the lease gate refuses", status: 503, request: (headers) => by("POST", headers, CALL), over: PINNED },
    { what: "text that is no JSON", status: 400, request: (headers) => by("POST", headers, "{") },
    { what: "a message that is no request", status: 400, request: (headers) => by("POST", headers, "7") },
    { what: "a body over the bound", status: 413, request: (headers) => by("POST", { ...headers, "content-length": String(MAX_REQUEST_BODY_BYTES + 1) }, CALL) },
    { what: "a method /mcp does not serve", status: 405, request: (headers) => by("DELETE", headers) },
    { what: "an OPTIONS that is no preflight", status: 405, request: (headers) => by("OPTIONS", headers) },
  ])("is answered as a program's is when the operator names the page, and its browser is told the page may read it: $what", async ({ status, request, over }) => {
    const program = await wholeAnswer(await ask(request({}), over));
    expect(program.status).toBe(status);
    expect(Object.keys(program.headers).filter((name) => name.startsWith("access-control-") || name === "vary")).toEqual([]);
    expect(await wholeAnswer(await ask(request({ origin: NAMED }), over))).toEqual({
      ...program, headers: { ...program.headers, "access-control-allow-origin": NAMED, "vary": "Origin" },
    });
  });

  it("carries a receipt over what its browser is told, which the page may read, when the operator names the page", async () => {
    const [authority, key] = await Promise.all([testAuthority(), receiptKey()]);
    const bundle = await authority.caBundle();
    const nowMs = Date.now();
    const { request } = await signedMcpRequest({
      method: "tools/list", url: "https://gateway.example/mcp", tsMs: nowMs, certB64: await authority.mint({ scope: "*" }, windowAt(nowMs, 300)),
    });
    request.headers.set("origin", NAMED);
    const answer = await ask(request, {
      INTERLACE_ROOT_PUBKEY: authority.masterPubkeyB64Std, NOTME: { fetch: async () => Response.json(bundle) }, RECEIPT_SIGNING_KEY: key.setting, RECEIPT_EPOCH: "1",
    });
    expect([answer.status, answer.headers.get("access-control-allow-origin"), answer.headers.get("access-control-expose-headers")])
      .toEqual([200, NAMED, "Interlace-Receipt"]);
    const { headersHash } = await verifiedReceipt(answer, key);
    expect(headersHash).toEqual(await sha256(buildHeadersCommittedBytes(answer.headers)));
  });

  describe("comes after its browser has asked whether the page may send it", () => {
    const preflight = (headers: Record<string, string>) => ask(by("OPTIONS", headers));

    it("which it may, with each header it asks to send, when the operator names the page", async () => {
      const asked = "authorization,content-type,mcp-protocol-version,x-signet-nonce,x-signet-sig,x-signet-ts";
      expect(await wholeAnswer(await preflight({ origin: NAMED, "access-control-request-method": "POST", "access-control-request-headers": asked }))).toEqual({
        status:  204,
        headers: { "access-control-allow-origin": NAMED, "vary": "Origin", "access-control-allow-methods": "POST", "access-control-allow-headers": asked },
        content: "",
      });
    });

    it("and is told that POST is the method it may send, and of no header when it asks for none", async () => {
      expect(await wholeAnswer(await preflight({ origin: NAMED, "access-control-request-method": "DELETE" }))).toEqual({
        status:  204,
        headers: { "access-control-allow-origin": NAMED, "vary": "Origin", "access-control-allow-methods": "POST" },
        content: "",
      });
    });

    it("and an OPTIONS a program sends is none", async () => {
      expect(await wholeAnswer(await preflight({ "access-control-request-method": "POST" }))).toEqual(notAllowed("POST"));
    });
  });
});

describe("a web page's request to a gateway whose lease gate is off", () => {
  type Outcome = "served" | "refused" | "refused to all" | "relayed";

  /**
   * What becomes of the request of a page the operator does not name, by the
   * kind of route that takes it and its method. A route serves it what it
   * serves anyone without a lease, and a peer the gateway relays to decides for
   * itself. A kind that is not here does not type-check.
   */
  const OUTCOMES = {
    health:                  { GET: ["served"], HEAD: ["served"] },
    wellKnownInterlace:      { GET: ["served"], HEAD: ["served"] },
    wellKnownIdentityBridge: { GET: ["served"], HEAD: ["served"], POST: ["refused to all"] },
    wellKnownMcpRegistry:    { GET: ["served"], HEAD: ["served"] },
    caBundle:                { GET: ["served"], HEAD: ["served"] },
    // What the registry holds is served, and an upload's state is its pusher's.
    ociRegistry:             { GET: ["refused", "served"], HEAD: ["refused", "served"], POST: ["refused"], PATCH: ["refused"], PUT: ["refused"], DELETE: ["refused"] },
    disclosure:              { GET: ["refused"] },
    mcp:                     { GET: ["refused"], POST: ["refused"] },
    vaultProxy:              { GET: ["refused to all"], POST: ["refused to all"] },
    serviceBindingProxy:     { GET: ["relayed"], POST: ["relayed"] },
    httpProxy:               { GET: ["relayed"], POST: ["relayed"] },
    tenantDispatch:          { GET: ["relayed"], POST: ["relayed"] },
  } satisfies Record<KindName, Record<string, Outcome[]>>;

  /** A token's request, whole, so the token endpoint asks for the lease; no other route reads one before it asks. */
  const TOKEN = new URLSearchParams({ grant_type: "client_credentials", scope: "tool:x:x" });

  /** What becomes of each request a route of any kind claims, sent with `headers`, by the route's kind and the request's method. */
  async function outcomes(headers: Record<string, string>): Promise<Record<string, Record<string, Outcome[]>>> {
    let relayed = false;
    const ask = gatewayReaching(async () => {
      relayed = true;
      return new Response("a peer's");
    }, undefined, Object.assign({ ALLOWED_ORIGINS: NAMED, INTERLACE_ACTOR_FP: ACTOR_FINGERPRINT }, { INTERLACE_MASTER_PUBKEY: ACTOR_KEY_B64 }));
    const seen: Record<string, Record<string, Outcome[]>> = {};
    for (const { kind, method, url } of CLAIMED) {
      relayed = false;
      warned.length = 0;
      await ask(new Request(url, { method, headers, body: method === "POST" ? TOKEN : null }));
      const refusals = warned.filter(({ outcome }) => outcome === "refused");
      const outcome = relayed ? "relayed"
        : refusals.length === 0 ? "served"
        : refusals.every(({ origin }) => origin === PAGE) ? "refused" : "refused to all";
      const known = ((seen[kind] ??= {})[method] ??= []);
      if (!known.includes(outcome)) known.push(outcome);
      known.sort();
    }
    return seen;
  }

  it("gets what is served with no lease, and nothing a lease is asked for, whatever the kind of route", async () => {
    expect(await outcomes({ origin: PAGE })).toEqual(OUTCOMES);
  });

  it("gets what a program does when the operator names the page", async () => {
    const program = await outcomes({});
    expect(Object.values(program).flatMap((methods) => Object.values(methods)).flat()).not.toContain("refused");
    expect(await outcomes({ origin: NAMED })).toEqual(program);
  });
});
