/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, runInDurableObject, createExecutionContext } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MAX_REQUEST_BODY_BYTES, McpEdgeRoute } from "../src/routes/mcp.ts";
import type { Env } from "../src/types.ts";
import { NOT_BEFORE } from "./wire/fixtures/cert-chain.ts";
import { signedMcpRequest, signedRequest, DEFAULT_NOW_MS, GOLDEN_GATEWAY } from "./helpers/signed-request.ts";
import { shippedGateway, shippedMcpRoute } from "./helpers/shipped-gateway.ts";
import { testAuthority, windowAt, type TestAuthority } from "./helpers/lease-cert.ts";
import { UUID_V4 } from "./helpers/bead-store.ts";
import { ERR_BAD_REQUEST_SIG } from "../src/routes/lease-middleware.ts";
import { _resetCache } from "../src/storage/ca-bundle-cache.ts";
import { makeRootKey, signedBundle } from "./helpers/ca-bundle.ts";

// ── Lease enforcement integration: mcp.ts pipeline end-to-end ──────────
//
// These tests bypass SELF.fetch and call McpEdgeRoute.handle directly.
// Reason: SELF uses the project's `env` (no INTERLACE_ROOT_PUBKEY set),
// so the lease gate is skipped. To exercise the gate we need an env
// where the binding IS set, AND a service-binding stub for NOTME that
// serves a valid signed bundle.

beforeEach(async () => {
  // Reset TrustStore tables AND module-level CA bundle cache so each
  // test starts from a clean slate. Without the cache reset, a notme
  // stub that returned a valid bundle in test N would still be cached
  // in test N+1's getCABundle call, masking the "notme unreachable"
  // failure-mode test.
  _resetCache();
  const stub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
  await runInDurableObject(stub, async (_, state) => {
    state.storage.sql.exec("DELETE FROM seen_nonces");
    state.storage.sql.exec("DELETE FROM peer_lease_counters");
  });
});

// ── Helpers ────────────────────────────────────────────────────────────

/**
 * A certificate of scope "*" the shipped gateway accepts at `nowMs`: from
 * `authority`, valid from then for the longest the shipped declaration
 * allows (`[gateway.policy].maxCertLifetimeSeconds`). The golden
 * certificates are valid for decades, which no declared maximum admits.
 */
function shippedCert(authority: TestAuthority, nowMs: number): Promise<string> {
  return authority.mint({ scope: "*" }, windowAt(nowMs, shippedGateway.policy.maxCertLifetimeSeconds));
}

function envWith(over: Partial<Env>, notmeResponder?: (req: Request) => Promise<Response>): Env {
  return Object.assign({}, env, {
    NOTME: notmeResponder
      ? { fetch: notmeResponder } as unknown as Env["NOTME"]
      : env.NOTME,
    ...over,
  }) as Env;
}

const TIME_NEAR_NOW = DEFAULT_NOW_MS;  // Inside cert validity window.

// ── Skip path: explicit CLOISTER_MODE=dev opt-out → lease check disabled ──
// ADR-0053: an empty/absent anchor is "off" ONLY under CLOISTER_MODE=dev.
// Prod with an empty anchor now enforces + fails closed (the next block).

describe("McpEdgeRoute.handlePost — lease gate (CLOISTER_MODE=dev opt-out)", () => {
  it("processes unauth POST /mcp normally under an explicit dev opt-out", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const req = new Request("http://x/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    const res = await route.handle(req, envWith({ CLOISTER_MODE: "dev" }), createExecutionContext());  // dev opt-out, no anchor
    expect(res.status).toBe(200);
    const body = await res.json() as { result: unknown };
    expect(body.result).toEqual({});
  });
});

describe("McpEdgeRoute.handlePost — lease gate (no authority outside dev mode)", () => {
  it("rule 5 (empty-value fix): prod + empty anchor does NOT pass through — fails closed", async () => {
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const req = new Request("http://x/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    // Explicitly non-dev + empty anchor: the old footgun (silent unauth).
    // The gate now enforces; with no anchor resolveCABundle fails closed,
    // and an unsigned call reads the refusal the docs name: 503, -32005.
    const res = await route.handle(req, envWith({ CLOISTER_MODE: "prod", INTERLACE_ROOT_PUBKEY: "" }), createExecutionContext());
    expect(res.status).toBe(503);
    const body = await res.json() as { error: { code: number } };
    expect(body.error.code).toBe(-32005);  // ERR_CA_UNAVAILABLE
  });
});

// ── Enforce path: gate-on → reject unauth, accept signed envelopes ─────

describe("McpEdgeRoute.handlePost — lease gate (INTERLACE_ROOT_PUBKEY set)", () => {
  it("rejects POST /mcp with no auth headers → ERR_UNAUTHENTICATED (401)", async () => {
    const root = await makeRootKey();
    const bundle = await signedBundle(root);
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);

    const req = new Request("http://x/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });

    const res = await route.handle(req, envWith(
      { INTERLACE_ROOT_PUBKEY: root.publicKeyB64 },
      async () => Response.json(bundle),
    ), createExecutionContext());
    expect(res.status).toBe(401);
    const body = await res.json() as { error: { code: number } };
    expect(body.error.code).toBe(-32001);  // ERR_UNAUTHENTICATED
  });

  it("rejects POST with malformed auth (bad cert) → ERR_UNAUTHENTICATED", async () => {
    const root = await makeRootKey();
    const bundle = await signedBundle(root);
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);
    const req = new Request("http://x/mcp", {
      method: "POST",
      headers: {
        "content-type":   "application/json",
        // A nonce and signature of the lengths the parse reads, so what is
        // refused is the certificate, which no master signed.
        "authorization":  "Signet not_a_real_cert_just_some_bytes",
        "x-signet-sig":   "A".repeat(86),
        "x-signet-ts":    String(TIME_NEAR_NOW),
        "x-signet-nonce": "A".repeat(22),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    const res = await route.handle(req, envWith(
      { INTERLACE_ROOT_PUBKEY: root.publicKeyB64 },
      async () => Response.json(bundle),
    ), createExecutionContext());
    expect(res.status).toBe(401);
  });

  it("returns 503 ERR_CA_UNAVAILABLE when notme is unreachable", async () => {
    const root = await makeRootKey();  // we DO have a pubkey
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);

    const { request } = await signedMcpRequest({
      method: "tools/call",
      params: { name: "bead_create", arguments: { repo: "/repos/foo" } },
    });

    // notme stub returns 503 — fetcher returns null → CaUnavailableError.
    const res = await route.handle(request, envWith(
      { INTERLACE_ROOT_PUBKEY: root.publicKeyB64 },
      async () => new Response("nope", { status: 503 }),
    ), createExecutionContext());
    expect(res.status).toBe(503);
    const body = await res.json() as { error: { code: number; message: string } };
    expect(body.error.code).toBe(-32005);  // ERR_CA_UNAVAILABLE
  });

  it("happy path: signed envelope with real Date.now() passes the full pipeline", async () => {
    // The certificate is one the shipped gateway accepts at the wall clock:
    // minted for it, valid for the longest the shipped declaration allows
    // (`shippedCert`). signedMcpRequest signs canonical bytes with the
    // fixture's ephemeral key at `tsMs`, so clock-skew passes too.
    //
    // The edge is the shipped gateway's, which declares bead_create, so a
    // leased call runs the cross-DO orchestrator end-to-end: BlobStore.put →
    // BeadStore.writeBead → TrustStore.applyAttestation. The "lease gate
    // passed" signal is "HTTP 200 with a successful bead-create result body",
    // for a call whose arguments are bead_create's schema's.
    _resetCache();
    const authority = await testAuthority();
    const bundle = await authority.caBundle();
    const route = shippedMcpRoute();

    const nowMs = Date.now();
    const { request } = await signedMcpRequest({
      method: "tools/call",
      params: { name: "bead_create", arguments: { repo: "/repos/foo", title: "leased" } },
      tsMs: nowMs,
      certB64: await shippedCert(authority, nowMs),
    });

    const res = await route.handle(request, envWith(
      { INTERLACE_ROOT_PUBKEY: authority.masterPubkeyB64Std },
      async () => Response.json(bundle),
    ), createExecutionContext());

    // The orchestrator ran end-to-end. HTTP 200 + a success body with
    // the bead id and content_hash. Had the lease gate REJECTED we'd
    // see a 4xx with a lease-error code (-32001/3/5).
    expect(res.status).toBe(200);
    const body = await res.json() as { result?: { content?: { type: string; text: string }[] }; error?: { code: number } };
    expect(body.error).toBeUndefined();
    expect(body.result?.content?.[0]?.type).toBe("text");
    const orchestratorResult = JSON.parse(body.result!.content![0]!.text) as {
      id: string;
      content_hash: string;
      state: string;
    };
    expect(orchestratorResult.id).toMatch(UUID_V4);
    expect(orchestratorResult.content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(orchestratorResult.state).toBe("open");
  });

  it("hands a leased bead_create's run to the runtime to hold, so it goes on though its caller leaves", async () => {
    // What a request gave the runtime to wait for is all of it that outlives
    // its caller (`runBeadCreateOrchestrator`).
    _resetCache();
    const authority = await testAuthority();
    const bundle = await authority.caBundle();
    const nowMs = Date.now();
    const { request } = await signedMcpRequest({
      method: "tools/call",
      params: { name: "bead_create", arguments: { repo: "/repos/foo", title: "held to its end" } },
      tsMs: nowMs,
      certB64: await shippedCert(authority, nowMs),
    });
    const held: Promise<unknown>[] = [];
    const res = await shippedMcpRoute().handle(request, envWith(
      { INTERLACE_ROOT_PUBKEY: authority.masterPubkeyB64Std },
      async () => Response.json(bundle),
    ), { waitUntil: (promise) => { held.push(promise); } });
    expect(res.status).toBe(200);
    expect(await Promise.all(held)).toEqual([undefined]);
  });

  it("answers a leased bead_create whose arguments its schema refuses with -32602, naming each problem", async () => {
    // The orchestrator reads the arguments by the schema tools/list gives
    // before it writes anything (src/routes/bead-create-orchestrator.ts).
    _resetCache();
    const authority = await testAuthority();
    const bundle = await authority.caBundle();
    const nowMs = Date.now();
    const { request } = await signedMcpRequest({
      method: "tools/call",
      params: { name: "bead_create", arguments: { repo: "/repos/foo", labels: "one" } },
      tsMs: nowMs,
      certB64: await shippedCert(authority, nowMs),
    });
    const res = await shippedMcpRoute().handle(request, envWith(
      { INTERLACE_ROOT_PUBKEY: authority.masterPubkeyB64Std },
      async () => Response.json(bundle),
    ), createExecutionContext());
    expect(res.status).toBe(200);
    const body = await res.json() as { result?: unknown; error?: { code: number; message: string } };
    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe(-32602);
    const prefix = "bead_create: invalid arguments: ";
    expect(body.error?.message.startsWith(prefix)).toBe(true);
    const problems = body.error!.message.slice(prefix.length).split("; ");
    expect(problems.map((problem) => problem.slice(0, problem.indexOf(":")))).toEqual(["title", "labels"]);
  });

  it("refuses a leased call of a tool its route does not declare, bead_create among them", async () => {
    // The edge calls only the tools its route declares, whether or not the
    // lease gate is on, so bead_create reaches the orchestrator only through
    // a route that declares it (src/routes/mcp.ts).
    _resetCache();
    const authority = await testAuthority();
    const bundle = await authority.caBundle();
    const { request } = await signedMcpRequest({
      method: "tools/call",
      params: { name: "bead_create", arguments: { repo: "/repos/foo", title: "leased" } },
      tsMs: Date.now(),
      certB64: await authority.mint({ scope: "*" }),
    });
    const res = await new McpEdgeRoute([], GOLDEN_GATEWAY).handle(request, envWith(
      { INTERLACE_ROOT_PUBKEY: authority.masterPubkeyB64Std },
      async () => Response.json(bundle),
    ), createExecutionContext());
    expect(res.status).toBe(200);
    const body = await res.json() as { result?: unknown; error?: unknown };
    expect(body.result).toBeUndefined();
    expect(body.error).toEqual({ code: -32602, message: "unknown tool: bead_create" });
  });

  // The lease signs the body's bytes as sent (interlace-spec 0.1.0 §3.2), and
  // the route verifies the bytes that arrive, before any decoding: a byte
  // order mark the caller sent is in what it signed, and decoding drops it.
  describe("the body's bytes", () => {
    const utf8 = (text: string) => [...new TextEncoder().encode(text)];
    // A bead_create call whose JSON-RPC id is a string holding `idBytes`.
    const callWithId = (idBytes: number[]) => new Uint8Array([
      ...utf8('{"jsonrpc":"2.0","id":"'), ...idBytes,
      ...utf8('","method":"tools/call","params":{"name":"bead_create","arguments":{"repo":"/repos/foo","title":"leased"}}}'),
    ]);

    // Each request carries a certificate the shipped gateway accepts, from one
    // authority, whose bundle `handled` serves.
    let authority: TestAuthority;
    beforeAll(async () => { authority = await testAuthority(); });
    async function leased(body: Uint8Array) {
      const tsMs = Date.now();
      return signedRequest({ body, tsMs, certB64: await shippedCert(authority, tsMs) });
    }

    async function handled(request: Request): Promise<Response> {
      _resetCache();
      const bundle = await authority.caBundle();
      return shippedMcpRoute().handle(request, envWith(
        { INTERLACE_ROOT_PUBKEY: authority.masterPubkeyB64Std },
        async () => Response.json(bundle),
      ), createExecutionContext());
    }

    it("dispatches a call whose body is not UTF-8 once the lease verifies its bytes as they arrived", async () => {
      const { request } = await leased(callWithId([0xFF]));
      const res = await handled(request);
      expect(res.status).toBe(200);
      const body = await res.json() as { id?: unknown; result?: unknown; error?: { code: number } };
      expect(body.error).toBeUndefined();
      expect(body.result).toBeDefined();
      expect(body.id).toBe("\uFFFD");
    });

    // Decoding reads 0xFF as U+FFFD, whose UTF-8 is EF BF BD, so a lease
    // verified over the body's decoded text accepted this signature.
    it("refuses a call holding 0xFF under a signature over the call holding EF BF BD, the bytes its decoded text writes", async () => {
      const signed = await leased(callWithId([0xEF, 0xBF, 0xBD]));
      const sent = new Request(signed.request.url, {
        method: "POST",
        headers: signed.request.headers,
        body: callWithId([0xFF]),
      });
      const res = await handled(sent);
      expect(res.status).toBe(401);
      const body = await res.json() as { error?: { code: number } };
      expect(body.error?.code).toBe(ERR_BAD_REQUEST_SIG);
    });

    // The lease verifies the bytes, and dispatch reads their text as
    // `request.text()` reads it, which keeps a leading byte order mark. JSON
    // admits none (RFC 8259 §8.1 lets a parser refuse one), so the call is
    // refused before the lease is read, as it was when the edge read `text()`.
    it("reads the text of a body that starts with a byte order mark as request.text() reads it, which is not JSON", async () => {
      const { request } = await leased(new Uint8Array([0xEF, 0xBB, 0xBF, ...callWithId(utf8("1"))]));
      const res = await handled(request);
      expect(res.status).toBe(400);
      const body = await res.json() as { id?: unknown; error?: { code: number } };
      expect(body.error?.code).toBe(-32700);
      expect(body.id).toBeNull();
    });

    // The edge reads a body before its lease is checked, so it reads no more
    // than a bound, the MCP TypeScript SDK's, and answers a body over it as
    // the SDK's transport does.
    const pingOf = (length: number) => {
      const bytes = new Uint8Array(length).fill(0x20);
      bytes.set(utf8('{"jsonrpc":"2.0","id":1,"method":"ping"}'));
      return bytes;
    };
    const posted = (body: Uint8Array, headers: Record<string, string> = {}) =>
      new Request("http://x/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
      });

    it("refuses a body one byte past the bound as the MCP TypeScript SDK does, before its lease is read", async () => {
      const res = await handled(posted(pingOf(MAX_REQUEST_BODY_BYTES + 1)));
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32000,
          message: `Payload Too Large: Request body must not exceed ${MAX_REQUEST_BODY_BYTES} bytes`,
        },
      });
    });

    it("reads a body of the bound and checks its lease", async () => {
      const res = await handled(posted(pingOf(MAX_REQUEST_BODY_BYTES)));
      expect(res.status).toBe(401);
      const body = await res.json() as { error?: { code: number } };
      expect(body.error?.code).toBe(-32001);  // ERR_UNAUTHENTICATED
    });

    it("refuses a Content-Length over the bound before reading the body", async () => {
      const request = posted(pingOf(64), { "content-length": String(MAX_REQUEST_BODY_BYTES + 1) });
      const res = await handled(request);
      expect(res.status).toBe(413);
      expect(request.bodyUsed).toBe(false);
    });
  });

  it("CORS Access-Control-Allow-Origin is set on lease-error responses", async () => {
    const root = await makeRootKey();
    const bundle = await signedBundle(root);
    const route = new McpEdgeRoute([], GOLDEN_GATEWAY);

    const req = new Request("http://x/mcp", {
      method: "POST",
      headers: {
        "content-type":   "application/json",
        "origin":         "https://example.com",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    const res = await route.handle(req, envWith(
      { INTERLACE_ROOT_PUBKEY: root.publicKeyB64, ALLOWED_ORIGINS: "https://example.com" },
      async () => Response.json(bundle),
    ), createExecutionContext());
    expect(res.headers.get("access-control-allow-origin")).toBe("https://example.com");
  });

  it("CORS Access-Control-Allow-Origin is set on the answer to a body over the bound", async () => {
    const root = await makeRootKey();
    const bundle = await signedBundle(root);
    const req = new Request("http://x/mcp", {
      method: "POST",
      headers: {
        "content-type":   "application/json",
        "content-length": String(MAX_REQUEST_BODY_BYTES + 1),
        "origin":         "https://example.com",
      },
      body: "{}",
    });
    const res = await new McpEdgeRoute([], GOLDEN_GATEWAY).handle(req, envWith(
      { INTERLACE_ROOT_PUBKEY: root.publicKeyB64, ALLOWED_ORIGINS: "https://example.com" },
      async () => Response.json(bundle),
    ), createExecutionContext());
    expect(res.status).toBe(413);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://example.com");
  });
});
