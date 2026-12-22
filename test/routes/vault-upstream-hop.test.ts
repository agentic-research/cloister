/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// A request to an upstream goes to it alone (ADR-0082, amended 2026-12-21).
//
// Each path the route takes to an upstream makes its request with the global
// fetch, which reaches the test worker's outbound network (vitest.config.ts):
// the vault's Durable Object, the audit passthrough, and the in-memory path a
// test takes when it hands the route a credential store. A request to
// `redirect.test` is answered with a 307 to a host the network echoes, so a
// path that followed it would answer 200 with the echo of a second request,
// credential included. Each path must return the 307 instead.
//
// What reaches an upstream is held here too, through the route: the echo
// says which headers the request carried.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { VaultProxyRoute, type LeaseVerifier } from "../../src/routes/vault-proxy-route.ts";
import { InMemoryCredentialStore } from "../../src/routes/vault-proxy-credential-store.ts";
import type { InjectionStrategy, VaultProxyService } from "../../src/routes/vault-proxy.ts";
import type { VerifiedLease } from "../../src/routes/lease-middleware.ts";
import type { Env } from "../../src/types.ts";

// Each test calls as a peer of its own, so no test spends another's share of
// the vault's rate budget, which is kept per peer.
let peers = 0;
function nextPeer(): string {
  peers += 1;
  return peers.toString(16).padStart(64, "3");
}
const REDIRECTING_BASE = "https://redirect.test";
const ECHOED_BASE = "https://api.anthropic.com";
const SECRET = "sk-vaulted-secret";

/** Headers the runtime adds to every outbound request (credential-isolation-conformance.test.ts). */
const TRANSPORT_HEADERS = new Set(["host", "content-length", "cf-worker"]);

interface Echoed {
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body: string;
}

/** A verifier that passes every call as `peerFp`'s. */
function verifierFor(peerFp: string): LeaseVerifier {
  const lease: VerifiedLease = {
    peerFp,
    scope:    "vault-proxy:test",
    epoch:    1,
    certFp:   "test-cert-fp",
    nonce:    new Uint8Array(16),
    requestCanon: new Uint8Array(),
    certDer:  new Uint8Array(0),
    sig:      new Uint8Array(64),
  };
  return async () => ({ ok: true, lease });
}

function service(name: string, upstreamBaseUrl: string, injection: InjectionStrategy): VaultProxyService {
  return { name, upstreamBaseUrl, injection, defaultAllowedSubs: ["*"], rateLimitPerMinute: 0 };
}

/** A route whose one service is `svc`; the vault's Durable Object holds its credential unless a store is given. */
function route(peer: string, svc: VaultProxyService, credentials?: InMemoryCredentialStore): VaultProxyRoute {
  return new VaultProxyRoute({
    leaseVerifier: verifierFor(peer),
    services: (name) => (name === svc.name ? svc : null),
    ...(credentials !== undefined ? { credentials } : {}),
  });
}

/** Store `peer`'s credential for `name` in the vault's Durable Object the route reaches. */
async function storeInVault(peer: string, name: string, upstream: string): Promise<void> {
  const vault = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName("router"));
  await vault.putCredential(peer, name, { upstream, credential: SECRET, allowedSubs: ["*"] });
}

function call(name: string, headers: Array<[string, string]> = [], method: "GET" | "POST" = "POST"): Request {
  return new Request(`https://gateway.test/vault/proxy/${name}/v1/messages?beta=true`, {
    method,
    headers: [["content-type", "application/json"], ...headers],
    ...(method === "POST" ? { body: JSON.stringify({ model: "m" }) } : {}),
  });
}

/** What the echo says the upstream received: its headers, the runtime's transport set aside, sorted. */
function received(echoed: Echoed): Array<[string, string]> {
  return echoed.headers
    .filter(([name]) => !TRANSPORT_HEADERS.has(name.toLowerCase()))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Each strategy, with each method it carries a credential on. Followed, a
 * 307 sends a GET's headers on, and a POST's body as well where the runtime
 * can send it again: a `bodyField` body, which the vault writes whole.
 */
const STRATEGIES: Array<[InjectionStrategy, Array<"GET" | "POST">]> = [
  [{ kind: "authorizationBearer" }, ["GET", "POST"]],
  [{ kind: "authorizationBasic" }, ["GET", "POST"]],
  [{ kind: "headerNamed", name: "x-api-key" }, ["GET", "POST"]],
  [{ kind: "queryParam", name: "key" }, ["GET", "POST"]],
  [{ kind: "bodyField", path: "auth.key" }, ["POST"]],
];

describe("a request to an upstream follows no redirect", () => {
  STRATEGIES.forEach(([injection, methods], index) => {
    for (const method of methods) {
      it(`the vault's Durable Object returns the redirect (${injection.kind}, ${method})`, async () => {
        const peer = nextPeer();
        const name = `redirecting-${index}-${method.toLowerCase()}`;
        await storeInVault(peer, name, REDIRECTING_BASE);
        const res = await route(peer, service(name, REDIRECTING_BASE, injection))
          .handle(call(name, [], method), env as unknown as Env);
        expect(res.status).toBe(307);
        // The upstream's Location reaches the caller as it wrote it: the
        // vault returns the answer's headers unchanged (vault-upstream-answer.test.ts).
        expect(res.headers.get("location")).toBe("https://api.openai.com/v1/redirected");
      });
    }
  });

  it("an audit passthrough returns the redirect", async () => {
    const svc = service("redirecting-passthrough", REDIRECTING_BASE, { kind: "passthrough" });
    const res = await route(nextPeer(), svc).handle(
      call(svc.name, [["x-harness-authorization", "Bearer own-oauth"]]),
      env as unknown as Env,
    );
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://api.openai.com/v1/redirected");
  });

  it("the in-memory path a test store takes returns the redirect", async () => {
    const svc = service("redirecting-in-memory", REDIRECTING_BASE, { kind: "headerNamed", name: "x-api-key" });
    const peer = nextPeer();
    const credentials = new InMemoryCredentialStore();
    credentials.set(peer, svc.name, { credential: SECRET });
    const res = await route(peer, svc, credentials).handle(call(svc.name), env as unknown as Env);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://api.openai.com/v1/redirected");
  });
});

describe("a request to an upstream carries none of the caller's hop", () => {
  // The lease, credentials for a proxy, and what the platform says of the
  // caller's hop. Hop-by-hop fields are held in vault/src/__tests__/vault.test.ts,
  // where no runtime stands between the test and the function.
  const hop: Array<[string, string]> = [
    ["authorization", "Signet MIIB"],
    ["x-signet-sig", "sig"],
    ["x-interlace-peer", "fp"],
    ["proxy-authorization", "Basic cHJveHk6cGFzcw=="],
    ["cf-connecting-ip", "203.0.113.7"],
    ["x-forwarded-for", "203.0.113.7"],
    ["x-real-ip", "203.0.113.7"],
    ["x-client-cert", "PEM-data"],
  ];
  const own: Array<[string, string]> = [
    ["cookie", "session=1"],
    ["dpop", "proof"],
    ["x-harness-authorization", "Bearer own-oauth"],
  ];

  it("with the vault's credential, the upstream sees that credential and no other", async () => {
    const peer = nextPeer();
    const svc = service("echoed-custody", ECHOED_BASE, { kind: "headerNamed", name: "x-api-key" });
    await storeInVault(peer, svc.name, ECHOED_BASE);
    const res = await route(peer, svc).handle(call(svc.name, [...hop, ...own, ["anthropic-beta", "b"]]), env as unknown as Env);
    expect(res.status).toBe(200);
    const echoed = (await res.json()) as Echoed;
    expect(echoed.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(received(echoed)).toEqual([
      ["anthropic-beta", "b"],
      ["content-type", "application/json"],
      ["x-api-key", SECRET],
    ]);
  });

  it("in an audit passthrough, the upstream sees the caller's own credential", async () => {
    const svc = service("echoed-passthrough", ECHOED_BASE, { kind: "passthrough" });
    const res = await route(nextPeer(), svc).handle(call(svc.name, [...hop, ...own, ["anthropic-beta", "b"]]), env as unknown as Env);
    expect(res.status).toBe(200);
    const echoed = (await res.json()) as Echoed;
    expect(echoed.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(received(echoed)).toEqual([
      ["anthropic-beta", "b"],
      ["authorization", "Bearer own-oauth"],
      ["content-type", "application/json"],
      ["cookie", "session=1"],
      ["dpop", "proof"],
    ]);
  });
});
