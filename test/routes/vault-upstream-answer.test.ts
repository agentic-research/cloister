/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The upstream's answer reaches the caller as the upstream gave it
// (credential-isolation/v1 `proxy-envelope.md`, "Response"; ADR-0082,
// amended 2026-12-21).
//
// Each path the route takes to an upstream: the vault's Durable Object,
// which injects the credential it holds, and the audit passthrough, which
// carries the caller's own. The tests' network answers `answer.test` with the
// status its path names and the headers an upstream sends, and lists those
// headers in its body (vitest.config.ts), so each test compares what the
// caller receives with what the upstream answered: every header but the two
// the proxy alone writes, its `Server` and an `Interlace-Receipt`, and, when
// the vault's credential made the request, the cookies the upstream set for
// it, which stay in the vault. The vault's own refusals keep the canonical
// shapes of `error-responses.md`, and the upstream's 502 and 503 are written
// as Shape U. A receipt records each call that sent a request, with the status
// the upstream answered, and nothing of the credential, the caller's body or
// its query. An answer the upstream streams reaches the caller as it comes
// (`stream.test`, vitest.config.ts).

import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { VaultProxyRoute, type LeaseVerifier } from "../../src/routes/vault-proxy-route.ts";
import {
  CONSTANT_TIME_ERROR_BODY,
  PROXY_SERVER_HEADER_VALUE,
  SHAPE_U_ERROR_BODY,
  type InjectionStrategy,
  type ProxyCallReceipt,
  type UpstreamFetcher,
  type VaultProxyService,
} from "../../src/routes/vault-proxy.ts";
import type { VerifiedLease } from "../../src/routes/lease-middleware.ts";
import type { Env } from "../../src/types.ts";
import { NOT_AFTER } from "../wire/fixtures/cert-chain.ts";

// Each test calls as a peer of its own, so no test spends another's share of
// the vault's rate budget, which is kept per peer.
let peers = 0;
function nextPeer(): string {
  peers += 1;
  return peers.toString(16).padStart(64, "4");
}
const ANSWER_BASE = "https://answer.test";
const SECRET = "sk-vaulted-answer-secret";

/** What answer.test says it answered with. */
interface Answered {
  answeredBy: string;
  status:     number;
  headers:    Array<[string, string]>;
}

/** A verifier that passes every call as `peerFp`'s. */
function verifierFor(peerFp: string): LeaseVerifier {
  const lease: VerifiedLease = {
    peerFp,
    scope:    "vault-proxy:test",
    epoch:    1,
    notAfter: NOT_AFTER,
    certFp:   "test-cert-fp",
    nonce:    new Uint8Array(16),
    requestCanon: new Uint8Array(),
    certDer:  new Uint8Array(0),
    sig:      new Uint8Array(64),
  };
  return async () => ({ ok: true, lease });
}

function service(name: string, injection: InjectionStrategy): VaultProxyService {
  return { name, upstreamBaseUrl: ANSWER_BASE, injection, defaultAllowedSubs: ["*"], rateLimitPerMinute: 0 };
}

/** A route whose one service is `svc`, recording each receipt it emits. */
function route(
  peer: string,
  svc: VaultProxyService,
  receipts: ProxyCallReceipt[],
  upstream?: UpstreamFetcher,
): VaultProxyRoute {
  return new VaultProxyRoute({
    leaseVerifier: verifierFor(peer),
    services:      (name) => (name === svc.name ? svc : null),
    receipts:      { emit: (receipt) => { receipts.push(receipt); } },
    ...(upstream !== undefined ? { upstream } : {}),
  });
}

/** Store `peer`'s credential for `name` in the vault's Durable Object the route reaches. */
async function storeInVault(peer: string, name: string): Promise<void> {
  const vault = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("router"));
  await vault.putCredential(peer, name, { upstream: ANSWER_BASE, credential: SECRET, allowedSubs: ["*"] });
}

/** A call for which answer.test answers `status`. */
function call(name: string, status: number, headers: Array<[string, string]> = []): Request {
  return new Request(`https://gateway.test/vault/proxy/${name}/status/${status}`, { method: "GET", headers });
}

/** The vault's Durable Object, holding `peer`'s credential, asked for an answer of `status`. */
async function throughVault(status: number): Promise<{ res: Response; receipts: ProxyCallReceipt[] }> {
  const peer = nextPeer();
  const name = `answer-vault-${status}-${peers}`;
  await storeInVault(peer, name);
  const receipts: ProxyCallReceipt[] = [];
  const res = await route(peer, service(name, { kind: "headerNamed", name: "x-api-key" }), receipts)
    .handle(call(name, status), env as unknown as Env);
  return { res, receipts };
}

/** The audit passthrough, with the caller's own credential, asked for an answer of `status`. */
async function throughPassthrough(
  status: number,
  upstream?: UpstreamFetcher,
): Promise<{ res: Response; receipts: ProxyCallReceipt[] }> {
  const name = `answer-passthrough-${status}-${peers}`;
  const receipts: ProxyCallReceipt[] = [];
  const res = await route(nextPeer(), service(name, { kind: "passthrough" }), receipts, upstream)
    .handle(call(name, status, [["x-harness-authorization", "Bearer own-oauth"]]), env as unknown as Env);
  return { res, receipts };
}

/**
 * Hold the caller's response to the upstream's answer: each header the
 * upstream sent is the caller's, but `Server`, which is the proxy's, a
 * receipt, which only the proxy may write and does not yet, and the cookies,
 * unless `cookies` says they return.
 */
function expectAnswerHeaders(res: Response, answered: Answered, cookies: "returned" | "kept"): void {
  const names = new Set(answered.headers.map(([name]) => name));
  for (const name of names) {
    const sent = answered.headers.filter(([n]) => n === name).map(([, value]) => value).join(", ");
    if (name === "server") {
      expect(res.headers.get(name), name).toBe(PROXY_SERVER_HEADER_VALUE);
    } else if (name === "interlace-receipt") {
      expect(res.headers.get(name), name).toBeNull();
    } else if (name === "set-cookie") {
      expect(res.headers.get(name), name).toBe(cookies === "returned" ? sent : null);
    } else {
      expect(res.headers.get(name), name).toBe(sent);
    }
  }
  for (const name of ["server", "interlace-receipt", "set-cookie"]) expect(names.has(name), name).toBe(true);
}

describe("the vault's Durable Object returns the upstream's answer", () => {
  it("unchanged but for its cookies, which stay in the vault, and its Server and receipt, which are the proxy's to write", async () => {
    const { res, receipts } = await throughVault(200);
    expect(res.status).toBe(200);
    const answered = JSON.parse(await res.text()) as Answered;
    expect(answered.answeredBy).toBe("answer.test");
    expectAnswerHeaders(res, answered, "kept");
    expect(res.headers.get("x-ratelimit-remaining")).toBe("59");
    expect(res.headers.get("link")).toBe('<https://answer.test/status/200?page=2>; rel="next"');
    expect(receipts.map((r) => r.upstreamStatus)).toEqual([200]);
  });

  // The upstream's own error is not the vault's refusal: its 401 says the
  // credential the vault holds was refused, its 429 which limit was hit, and
  // the caller needs both (error-responses.md, "Upstream pass-through").
  it.each([401, 403, 404, 429, 500, 504])("passes the upstream's own %i through, with its body and headers", async (status) => {
    const { res, receipts } = await throughVault(status);
    expect(res.status).toBe(status);
    const text = await res.text();
    expect(text).not.toBe(CONSTANT_TIME_ERROR_BODY);
    const answered = JSON.parse(text) as Answered;
    expect(answered).toMatchObject({ answeredBy: "answer.test", status });
    expectAnswerHeaders(res, answered, "kept");
    expect(res.headers.get("retry-after")).toBe(status === 429 ? "7" : null);
    expect(receipts.map((r) => r.upstreamStatus)).toEqual([status]);
  });

  it.each([502, 503])("writes the upstream's %i as Shape U, and records the status it answered", async (status) => {
    const { res, receipts } = await throughVault(status);
    expect(res.status).toBe(status);
    expect(await res.text()).toBe(SHAPE_U_ERROR_BODY);
    expect(res.headers.get("x-request-id")).toBeNull();
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("server")).toBe(PROXY_SERVER_HEADER_VALUE);
    expect(receipts.map((r) => r.upstreamStatus)).toEqual([status]);
  });

  it("returns nothing of the credential, and the receipt and metric hold none of it, the caller's body or its query", async () => {
    const peer = nextPeer();
    const name = "answer-vault-no-leak";
    await storeInVault(peer, name);
    const receipts: ProxyCallReceipt[] = [];
    const metrics: Array<{ name: string; labels: Record<string, string | number> }> = [];
    const route = new VaultProxyRoute({
      leaseVerifier: verifierFor(peer),
      services:      (n) => (n === name ? service(name, { kind: "authorizationBearer" }) : null),
      receipts:      { emit: (receipt) => { receipts.push(receipt); } },
      metrics:       { emit: (metric) => { metrics.push(metric); } },
    });
    const body = "user-pii-payload-FAKE";
    const res = await route.handle(
      new Request(`https://gateway.test/vault/proxy/${name}/status/200?user_id=pii-token-FAKE`, { method: "POST", body }),
      env as unknown as Env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(SECRET);
    for (const [header, value] of res.headers) expect(value, header).not.toContain(SECRET);

    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      capability:       "cloister/credential-isolation/v1",
      peerFp:           peer,
      service:          name,
      upstreamStatus:   200,
      upstreamUrlPath:  "/status/200",
      requestSizeBytes: body.length,
    });
    expect(metrics.map((m) => m.name)).toEqual(["vault_proxy_call"]);
    const recorded = JSON.stringify({ receipts, metrics });
    for (const kept of [SECRET, body, "pii-token-FAKE"]) expect(recorded).not.toContain(kept);
  });

  // A model's API streams its answer as events; the caller reads each as it
  // comes. The upstream holds the rest of its answer until the test, having
  // read the first event, releases it, so a path that waited for the whole
  // answer would return only once the hold ran out.
  it("streams the upstream's answer to the caller as it comes, with its content type", async () => {
    const peer = nextPeer();
    const name = "answer-vault-stream";
    const STREAM_BASE = "https://stream.test";
    const vault = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("router"));
    await vault.putCredential(peer, name, { upstream: STREAM_BASE, credential: SECRET, allowedSubs: ["*"] });
    const svc: VaultProxyService = {
      name, upstreamBaseUrl: STREAM_BASE, injection: { kind: "headerNamed", name: "x-api-key" },
      defaultAllowedSubs: ["*"], rateLimitPerMinute: 0,
    };
    const id = crypto.randomUUID();
    const res = await route(peer, svc, []).handle(
      new Request(`https://gateway.test/vault/proxy/${name}/stream/${id}`),
      env as unknown as Env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const readEvent = async (): Promise<string> => {
      let text = "";
      while (!text.endsWith("\n\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      return text;
    };
    expect(await readEvent()).toBe("data: first\n\n");
    const released = await fetch(`${STREAM_BASE}/release/${id}`);
    expect(released.status).toBe(200);
    expect(await readEvent()).toBe("data: released-by-request\n\n");
    expect(await reader.read()).toMatchObject({ done: true });
  });

  it("refuses a call for which it holds no credential in Shape R, asks no upstream, and records no receipt", async () => {
    const name = "answer-vault-unstored";
    const receipts: ProxyCallReceipt[] = [];
    const res = await route(nextPeer(), service(name, { kind: "headerNamed", name: "x-api-key" }), receipts)
      .handle(call(name, 200), env as unknown as Env);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(CONSTANT_TIME_ERROR_BODY);
    expect(res.headers.get("server")).toBe(PROXY_SERVER_HEADER_VALUE);
    expect(receipts).toEqual([]);
  });
});

describe("an audit passthrough returns the upstream's answer", () => {
  it("unchanged but for its Server and receipt, its cookies included, since the credential was the caller's own", async () => {
    const { res, receipts } = await throughPassthrough(200);
    expect(res.status).toBe(200);
    const answered = JSON.parse(await res.text()) as Answered;
    expectAnswerHeaders(res, answered, "returned");
    expect(res.headers.get("set-cookie")).toBe("session=opaque-FAKE; Path=/; HttpOnly, region=eu; Path=/");
    expect(receipts.map((r) => r.upstreamStatus)).toEqual([200]);
  });

  it("passes the upstream's own 401 through", async () => {
    const { res } = await throughPassthrough(401);
    expect(res.status).toBe(401);
    expect(JSON.parse(await res.text())).toMatchObject({ answeredBy: "answer.test", status: 401 });
  });

  it("writes a request that failed before an answer as Shape U's 502, records 502, and logs the failure by its type", async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => { logged.push(String(line)); });
    let outcome: { res: Response; receipts: ProxyCallReceipt[] };
    try {
      outcome = await throughPassthrough(200, {
        fetch: async (request) => { throw new TypeError(`network connection lost: ${request.url}`); },
      });
    } finally {
      spy.mockRestore();
    }
    expect(outcome.res.status).toBe(502);
    expect(await outcome.res.text()).toBe(SHAPE_U_ERROR_BODY);
    expect(outcome.receipts.map((r) => r.upstreamStatus)).toEqual([502]);
    expect(logged.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([{
      target: "vault-proxy", op: "upstream-request", outcome: "unreached", err_type: "TypeError",
    }]);
    expect(logged.join("\n")).not.toContain("answer.test");
  });
});
