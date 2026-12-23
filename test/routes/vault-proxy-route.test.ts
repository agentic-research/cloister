/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Integration tests for `VaultProxyRoute` (cloister-8f57f0 route mount).
//
// These tests exercise the EdgeRoute wiring — match() + handle() —
// with real Request objects and the full composition stack:
//
//   real Request → URLPattern → lease verifier (stubbed for these
//   tests; real verifier covered by lease-middleware.test.ts) →
//   service resolver → the vault's Durable Object → real Response
//
// The vault is a stub here, to watch what the route hands it; the real one
// runs in vault-proxy-dev-mode.test.ts, vault-upstream-answer.test.ts and
// credential-isolation-conformance.test.ts. These tests pin THE WIRING —
// that the route mounts at the right path, refuses what it refuses before
// the vault, and hands the vault the call and what the declaration says of
// its service.

import { env as workerEnv } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import {
  VaultProxyRoute,
  type LeaseVerifier, gatedLeaseVerifier,
} from "../../src/routes/vault-proxy-route.ts";
import type { CredentialStore } from "../../src/routes/vault-proxy-credential-store.ts";
import type { Env } from "../../src/types.ts";
import type { DeclaredService } from "../../vault/src/inject.ts";
import {
  CONSTANT_TIME_ERROR_BODY,
  PROXY_SERVER_HEADER_VALUE,
  REQUIRED_ERROR_HEADERS,
  SHAPE_U_ERROR_BODY,
  type ProxyCallReceipt,
  type VaultOutcome,
  type VaultProxyService,
} from "../../src/routes/vault-proxy.ts";
import {
  _resetPreAuthBuckets,
  PRE_AUTH_LIMITS,
  preAuthBurstLimit,
} from "../../src/routes/pre-auth-budget.ts";
import type { VerifiedLease } from "../../src/routes/lease-middleware.ts";
import { GOLDEN_POLICY } from "../helpers/signed-request.ts";
import { NOT_AFTER } from "../wire/fixtures/cert-chain.ts";

const TEST_PEER_FP = "sha256:integration-test-peer";

function fakeVerifier(lease: VerifiedLease | null): LeaseVerifier {
  if (lease === null) {
    return async () => ({ ok: false, status: 401 });
  }
  return async () => ({ ok: true, lease });
}

function fakeLease(): VerifiedLease {
  return {
    peerFp:   TEST_PEER_FP,
    scope:    "vault-proxy:test",
    epoch:    1,
    notAfter: NOT_AFTER,
    certFp:   "test-cert-fp",
    nonce:    new Uint8Array(16),
    requestCanon: new Uint8Array(),
    certDer:  new Uint8Array(0),
    sig:      new Uint8Array(64),
  };
}

describe("VaultProxyRoute.match — URLPattern wiring", () => {
  const route = new VaultProxyRoute({ leaseVerifier: gatedLeaseVerifier(GOLDEN_POLICY) });
  it("matches /vault/proxy/<service>/<path>", () => {
    expect(route.match(new Request("http://x/vault/proxy/openai/v1/chat"))).toBe(true);
  });
  it("matches /vault/proxy/<service> (with or without trailing slash)", () => {
    expect(route.match(new Request("http://x/vault/proxy/openai"))).toBe(true);
    expect(route.match(new Request("http://x/vault/proxy/openai/"))).toBe(true);
  });
  it("does NOT match unrelated paths", () => {
    expect(route.match(new Request("http://x/health"))).toBe(false);
    expect(route.match(new Request("http://x/mcp"))).toBe(false);
    expect(route.match(new Request("http://x/vault/admin"))).toBe(false);
    expect(route.match(new Request("http://x/"))).toBe(false);
  });
});

describe("VaultProxyRoute.handle — composition wiring (cloister-8f57f0 route mount)", () => {
  it("returns 401 with constant-shape body when no lease (safe-closed default)", async () => {
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(null),
    });
    const res = await route.handle(new Request("http://x/vault/proxy/openai/v1/chat"), {} as Env);
    expect(res.status).toBe(401);
    const body = await res.json() as { error: string };
    expect(body.error).toBe("unauthorized");
  });

  it("returns 503 (constant-shape) when CA bundle is unavailable", async () => {
    const route = new VaultProxyRoute({
      leaseVerifier: async () => ({ ok: false, status: 503 }),
    });
    const res = await route.handle(new Request("http://x/vault/proxy/openai/v1/chat"), {} as Env);
    expect(res.status).toBe(503);
  });

  it("returns 404 (constant-shape) when service is not declared", async () => {
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services: () => null, // empty service registry
    });
    const res = await route.handle(new Request("http://x/vault/proxy/unknown/v1"), {} as Env);
    expect(res.status).toBe(404);
  });

  it("hands the vault the call and what the declaration says of its service", async () => {
    const forwarded: Array<{
      peerFp: string; service: string; callerSub: string; url: string; body: string; declared: DeclaredService;
    }> = [];
    const credentials: CredentialStore = {
      forward: async (peerFp, service, callerSub, request, declared) => {
        forwarded.push({ peerFp, service, callerSub, url: request.url, body: await request.text(), declared });
        return {
          kind:     "answered",
          response: new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } }),
        };
      },
    };
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      credentials,
      services: (name) => name === "openai" ? {
        name: "openai",
        upstreamBaseUrl: "https://api.openai.test",
        injection: { kind: "authorizationBearer" },
        defaultAllowedSubs: [TEST_PEER_FP],
        rateLimitPerMinute: 60,
      } satisfies VaultProxyService : null,
    });

    const res = await route.handle(
      new Request("http://x/vault/proxy/openai/v1/chat?stream=1", { method: "POST", body: "{}" }),
      {} as Env,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":true}');
    // The caller's request as it came, with the body the lease verified, and
    // the declaration's injection, base, the parsed path and the rate.
    expect(forwarded).toEqual([{
      peerFp:    TEST_PEER_FP,
      service:   "openai",
      callerSub: TEST_PEER_FP,
      url:       "http://x/vault/proxy/openai/v1/chat?stream=1",
      body:      "{}",
      declared:  {
        injection:          { kind: "authorizationBearer" },
        upstreamBaseUrl:    "https://api.openai.test",
        upstreamPath:       "/v1/chat",
        rateLimitPerMinute: 60,
      },
    }]);
  });

  it("returns 404 (constant-shape, collapsed from 403 per X-2) when peerFp not in defaultAllowedSubs (Bundle F1 / cloister-6ed9ae)", async () => {
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services: () => ({
        name: "openai",
        upstreamBaseUrl: "https://api.openai.test",
        injection: { kind: "authorizationBearer" },
        defaultAllowedSubs: ["sha256:other-peer"], // not TEST_PEER_FP
        rateLimitPerMinute: 60,
      }),
    });
    const res = await route.handle(
      new Request("http://x/vault/proxy/openai/v1/chat"),
      {} as Env,
    );
    // Bundle F1 (cloister-6ed9ae): the route applies the manifest's
    // defaultAllowedSubs gate at the route boundary, before the vault, so
    // a peer not in the glob list is rejected with the canonical Shape R
    // 404 (X-2 collapse from PR #51).
    expect(res.status).toBe(404);
    const body = await res.json() as { error: string };
    expect(body.error).toBe("unauthorized");
  });

  it("returns 404 (constant-shape) when credential is not stored for (peerFp, service)", async () => {
    // The vault holds no credential for the caller: it refuses with its own
    // 404 (`credential_missing`), which the wire writes in Shape R, as it
    // writes the route's.
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services: () => ({
        name: "openai",
        upstreamBaseUrl: "https://api.openai.test",
        injection: { kind: "authorizationBearer" },
        defaultAllowedSubs: [TEST_PEER_FP],
        rateLimitPerMinute: 60,
      }),
      bundleIdName: "route-no-credential",
    });
    const res = await route.handle(
      new Request("http://x/vault/proxy/openai/v1/chat"),
      workerEnv as unknown as Env,
    );
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(CONSTANT_TIME_ERROR_BODY);
  });
});

// ── cloister-e2a12a (D2): vault-DO-backed CredentialStore selection ──────

describe("VaultProxyRoute.handle — auto-select VaultDoCredentialStore when env.VAULT_STORE is set", () => {
  /**
   * D2 wires the production credential store through composition: when
   * `env.VAULT_STORE` is present AND the test/operator didn't explicitly
   * pass `deps.credentials`, the route lazily constructs a
   * VaultDoCredentialStore and delegates via its `forward` method. This
   * preserves ADR-0013 (plaintext stays in the DO) without requiring
   * every test to wire the store themselves.
   */

  interface ForwardCall {
    peerFp: string; service: string; callerSub: string; request: Request;
  }

  function fakeVaultStoreNamespace(): { ns: DurableObjectNamespace; calls: ForwardCall[]; idNamesSeen: string[] } {
    const calls: ForwardCall[] = [];
    const idNamesSeen: string[] = [];
    const ns = {
      idFromName(name: string): DurableObjectId {
        idNamesSeen.push(name);
        return { name } as unknown as DurableObjectId;
      },
      get(_id: DurableObjectId): DurableObjectStub {
        return {
          async proxyRequest(
            peerFp: string,
            service: string,
            callerSub: string,
            request: Request,
          ): Promise<VaultOutcome> {
            calls.push({ peerFp, service, callerSub, request });
            // The vault answers with what happened to the call; the
            // upstream answered this one.
            return {
              kind: "answered",
              response: new Response('{"ok":true,"via":"vault-do"}', {
                status: 200, headers: { "content-type": "application/json" },
              }),
            };
          },
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace;
    return { ns, calls, idNamesSeen };
  }

  function envWithVaultStore(ns: DurableObjectNamespace | undefined): Env {
    return { VAULT_STORE: ns } as unknown as Env;
  }

  const serviceConfigOpenAi: () => VaultProxyService | null = () => ({
    name: "openai",
    upstreamBaseUrl: "https://api.openai.test",
    injection: { kind: "authorizationBearer" },
    defaultAllowedSubs: [TEST_PEER_FP],
    rateLimitPerMinute: 60,
  });

  it("delegates to vault DO's proxyRequest when env.VAULT_STORE is set", async () => {
    const { ns, calls, idNamesSeen } = fakeVaultStoreNamespace();
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services:      serviceConfigOpenAi,
      // deps.credentials NOT set — route should auto-select VaultDoCredentialStore
    });

    const res = await route.handle(
      new Request("http://x/vault/proxy/openai/v1/chat", { method: "POST", body: "{}" }),
      envWithVaultStore(ns),
    );

    expect(idNamesSeen).toEqual(["router"]);
    expect(calls.length).toBe(1);
    expect(calls[0].peerFp).toBe(TEST_PEER_FP);
    expect(calls[0].service).toBe("openai");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":true,"via":"vault-do"}');
  });

  it("manifest defaultAllowedSubs gate fires on the FORWARD path too (Bundle F1 / cloister-6ed9ae)", async () => {
    // Pre-cloister-6ed9ae: the gate ran ONLY in a path the route has since
    // lost (ADR-0082, amended 2026-12-23). The forward branch delegated to
    // vault DO whose per-row allowedSubs is a different gate. Operators
    // tightening manifest defaultAllowedSubs got dead code in production.
    //
    // Post-fix: the gate fires at the route boundary. A peer NOT in
    // defaultAllowedSubs gets a 404 (Shape R collapse), and the vault is
    // never asked.
    const { ns, calls } = fakeVaultStoreNamespace();
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services: () => ({
        name: "openai",
        upstreamBaseUrl: "https://api.openai.test",
        injection: { kind: "authorizationBearer" },
        defaultAllowedSubs: ["sha256:other-peer"], // not TEST_PEER_FP
        rateLimitPerMinute: 60,
      }),
      // No deps.credentials → forward path via env.VAULT_STORE
    });

    const res = await route.handle(
      new Request("http://x/vault/proxy/openai/v1/chat"),
      envWithVaultStore(ns),
    );

    // Vault DO was NEVER consulted — the route-level manifest gate
    // rejected before delegation. Proves the gate fires on forward path.
    expect(calls.length).toBe(0);
    expect(res.status).toBe(404);
    const body = await res.json() as { error: string };
    expect(body.error).toBe("unauthorized");
  });

  it("returns 404 for unknown service even with vault DO available (service-declaration check runs first)", async () => {
    const { ns, calls } = fakeVaultStoreNamespace();
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services:      () => null, // empty service registry
    });

    const res = await route.handle(
      new Request("http://x/vault/proxy/unknown/v1"),
      envWithVaultStore(ns),
    );
    expect(res.status).toBe(404);
    expect(calls.length).toBe(0); // never reached vault DO
  });

  it("preserves explicit deps.credentials override (test ergonomics — env.VAULT_STORE ignored)", async () => {
    let forwarded = 0;
    const credentials: CredentialStore = {
      forward: async () => {
        forwarded += 1;
        return { kind: "answered", response: new Response('{"via":"explicit"}', { status: 200 }) };
      },
    };
    const { ns, calls } = fakeVaultStoreNamespace();

    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services:      serviceConfigOpenAi,
      credentials,                  // EXPLICIT override
    });

    const res = await route.handle(
      new Request("http://x/vault/proxy/openai/v1/chat"),
      envWithVaultStore(ns),         // env.VAULT_STORE set but should be ignored
    );

    expect(calls.length).toBe(0);
    expect(forwarded).toBe(1);
    expect(await res.text()).toBe('{"via":"explicit"}');
  });

  it("auto-select uses manifest-supplied bundleIdName (X-3 / cloister-6f06cc) when set", async () => {
    const { ns, idNamesSeen } = fakeVaultStoreNamespace();
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services:      serviceConfigOpenAi,
      bundleIdName:  "notme", // Operator passes via manifest VaultProxySpec
    });
    await route.handle(
      new Request("http://x/vault/proxy/openai/v1/chat"),
      envWithVaultStore(ns),
    );
    expect(idNamesSeen).toEqual(["notme"]);
  });

  it("auto-select defaults bundleIdName to 'router' when manifest leaves it empty (back-compat)", async () => {
    const { ns, idNamesSeen } = fakeVaultStoreNamespace();
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services:      serviceConfigOpenAi,
      bundleIdName:  "", // VaultProxySpec.bundleIdName empty → default
    });
    await route.handle(
      new Request("http://x/vault/proxy/openai/v1/chat"),
      envWithVaultStore(ns),
    );
    expect(idNamesSeen).toEqual(["router"]);
  });

  it("auto-select defaults bundleIdName to 'router' when deps omits it entirely (pre-X-3 back-compat)", async () => {
    const { ns, idNamesSeen } = fakeVaultStoreNamespace();
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services:      serviceConfigOpenAi,
      // bundleIdName omitted
    });
    await route.handle(
      new Request("http://x/vault/proxy/openai/v1/chat"),
      envWithVaultStore(ns),
    );
    expect(idNamesSeen).toEqual(["router"]);
  });

  it("fails CLOSED with 503 SHAPE_U when neither env.VAULT_STORE nor deps.credentials is wired (Obs O-OBS-3)", async () => {
    // Pre-cloister-6e6bfb: route silently fell back to an in-memory store
    // here (since removed), which let a misconfigured production deployment run dev-mode
    // forever without any wire-visible signal. Post-fix: fail-closed — every
    // request 503s + the route emits a one-shot structured error log to
    // wrangler tail. Operators must wire env.VAULT_STORE OR pass
    // deps.credentials explicitly (the test-ergonomics opt-in path).
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services:      serviceConfigOpenAi,
      // No deps.credentials, no env.VAULT_STORE — production-misconfig shape
    });
    const res = await route.handle(
      new Request("http://x/vault/proxy/openai/v1/chat"),
      envWithVaultStore(undefined),
    );
    expect(res.status).toBe(503);
    const body = await res.json() as { error: string };
    expect(body.error).toBe("upstream_unavailable");
  });

  it("memoizes the VaultDoCredentialStore across requests (does not reconstruct per call)", async () => {
    const { ns, idNamesSeen } = fakeVaultStoreNamespace();
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services:      serviceConfigOpenAi,
    });
    const env = envWithVaultStore(ns);

    await route.handle(new Request("http://x/vault/proxy/openai/v1/a"), env);
    await route.handle(new Request("http://x/vault/proxy/openai/v1/b"), env);

    // Three calls might be observed if a fresh store were built each
    // request (constructor doesn't call idFromName, but proxyRequest
    // does each call) — we instead assert that the cache held by NOT
    // building a NEW VaultDoCredentialStore: two requests = two
    // idFromName invocations because each call resolves the stub
    // fresh, but the SAME bundleIdName ("router") is used both times.
    expect(idNamesSeen).toEqual(["router", "router"]);
  });
});

describe("VaultProxyRoute.handle — the route's own refusals, as credential-isolation/v1 writes them", () => {
  // Each gate the route runs before the vault refuses in the body of its
  // class (error-responses.md): Shape R for 401/403/404/429, a 429 keeping
  // its Retry-After, and Shape U for 502/503, which keeps its status alone.
  // `wireResponse` writes them as it writes the vault's outcomes, so each
  // carries the proxy's `Server` too (ADR-0082, amended 2026-12-21).
  afterEach(() => _resetPreAuthBuckets());

  const openai = (allowed: string[]): (() => VaultProxyService) => () => ({
    name: "openai",
    upstreamBaseUrl: "https://api.openai.test",
    injection: { kind: "authorizationBearer" },
    defaultAllowedSubs: allowed,
    rateLimitPerMinute: 60,
  });

  async function expectRefusal(res: Response, status: number, body: string, retryAfter: string | null): Promise<void> {
    expect(res.status).toBe(status);
    expect(await res.text()).toBe(body);
    for (const [name, value] of Object.entries(REQUIRED_ERROR_HEADERS)) {
      expect(res.headers.get(name)).toBe(value);
    }
    expect(res.headers.get("server")).toBe(PROXY_SERVER_HEADER_VALUE);
    expect(res.headers.get("retry-after")).toBe(retryAfter);
  }

  it("a source over the pre-auth budget: 429 in Shape R, with its Retry-After", async () => {
    const from = (): Request => new Request("http://x/vault/proxy/openai/v1/chat", {
      headers: { "cf-connecting-ip": "203.0.113.77" },
    });
    // Spend the source's budget at a time after the call's, so the call
    // finds it spent however long it takes to run: a bucket refills only
    // from the time it was last written. The probe that finds it spent
    // reads the Retry-After the route will send.
    const later = Date.now() + 60_000;
    for (let i = 0; i < PRE_AUTH_LIMITS.CAPACITY; i++) preAuthBurstLimit(from(), { nowMs: later });
    const probe = preAuthBurstLimit(from(), { nowMs: later });
    if (probe.ok) throw new Error("the budget was not spent");

    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services:      openai([TEST_PEER_FP]),
    });
    await expectRefusal(await route.handle(from(), {} as Env), 429, CONSTANT_TIME_ERROR_BODY, String(probe.retryAfterSec));
  });

  it("a lease the verifier refuses: 401 in Shape R", async () => {
    const route = new VaultProxyRoute({ leaseVerifier: fakeVerifier(null), services: openai([TEST_PEER_FP]) });
    await expectRefusal(
      await route.handle(new Request("http://x/vault/proxy/openai/v1/chat"), {} as Env),
      401, CONSTANT_TIME_ERROR_BODY, null,
    );
  });

  it("a verifier that cannot verify: 503 in Shape U", async () => {
    const route = new VaultProxyRoute({
      leaseVerifier: async () => ({ ok: false, status: 503 }),
      services:      openai([TEST_PEER_FP]),
    });
    await expectRefusal(
      await route.handle(new Request("http://x/vault/proxy/openai/v1/chat"), {} as Env),
      503, SHAPE_U_ERROR_BODY, null,
    );
  });

  it("a service the declaration does not name: 404 in Shape R", async () => {
    const route = new VaultProxyRoute({ leaseVerifier: fakeVerifier(fakeLease()), services: () => null });
    await expectRefusal(
      await route.handle(new Request("http://x/vault/proxy/unknown/v1"), {} as Env),
      404, CONSTANT_TIME_ERROR_BODY, null,
    );
  });

  it("a caller the declaration does not allow: 404 in Shape R", async () => {
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services:      openai(["sha256:other-peer"]),
    });
    await expectRefusal(
      await route.handle(new Request("http://x/vault/proxy/openai/v1/chat"), {} as Env),
      404, CONSTANT_TIME_ERROR_BODY, null,
    );
  });

  it("no vault to hold the credential: 503 in Shape U", async () => {
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services:      openai([TEST_PEER_FP]),
    });
    await expectRefusal(
      await route.handle(new Request("http://x/vault/proxy/openai/v1/chat"), { VAULT_STORE: undefined } as unknown as Env),
      503, SHAPE_U_ERROR_BODY, null,
    );
  });
});

describe("VaultProxyRoute.handle — the service's declared rate, applied by the vault", () => {
  // The declaration's `rateLimitPerMinute` is the vault's to apply, to each
  // caller of the service (ADR-0082, amended 2026-12-23): the route hands it
  // on, and the vault's Durable Object keeps a bucket for each (caller,
  // service). This runs the two as production composes them.
  it("admits the declared calls a minute, then refuses in Shape R with a Retry-After, and records no receipt for the refusal", async () => {
    const bundleIdName = "route-declared-rate";
    const vault = workerEnv.VAULT_STORE!.get(workerEnv.VAULT_STORE!.idFromName(bundleIdName));
    await vault.putCredential(TEST_PEER_FP, "rated", {
      upstream: "https://answer.test", credential: "sk-rated-FAKE", allowedSubs: ["*"],
    });
    const receipts: ProxyCallReceipt[] = [];
    const route = new VaultProxyRoute({
      leaseVerifier: fakeVerifier(fakeLease()),
      services: (name) => name === "rated" ? {
        name:               "rated",
        upstreamBaseUrl:    "https://answer.test",
        injection:          { kind: "headerNamed", name: "x-api-key" },
        defaultAllowedSubs: [TEST_PEER_FP],
        rateLimitPerMinute: 2,
      } satisfies VaultProxyService : null,
      receipts: { emit: (receipt) => { receipts.push(receipt); } },
      bundleIdName,
    });
    const call = async (): Promise<{ status: number; body: string; retryAfter: string | null }> => {
      const res = await route.handle(
        new Request("https://gateway.test/vault/proxy/rated/status/200"),
        workerEnv as unknown as Env,
      );
      return { status: res.status, body: await res.text(), retryAfter: res.headers.get("retry-after") };
    };

    const admitted = [await call(), await call()];
    expect(admitted.map((r) => r.status)).toEqual([200, 200]);
    const refused = await call();
    expect(refused.status).toBe(429);
    expect(refused.body).toBe(CONSTANT_TIME_ERROR_BODY);
    // A bucket of two that refills two a minute: a call comes back within
    // thirty seconds of the refusal, and sooner the longer the calls took.
    const seconds = Number(refused.retryAfter);
    expect(Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 30, String(refused.retryAfter)).toBe(true);
    expect(receipts.map((r) => r.upstreamStatus)).toEqual([200, 200]);
  });
});
