/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Failing TDD baseline for `cloister/credential-isolation/v1`
// (cloister-8f57f0). These tests describe the spec; impl makes them
// turn green phase-by-phase per docs/plans/credential-isolation-
// capability.md.
//
// Phase 0 commits this file with every test failing (stub module
// throws "not implemented"). DO NOT mark tests `.skip()` or
// `.todo()` to chase a green run — that defeats the TDD signal.
// Tests are red until each phase ships them green.
//
// Spec: leyline-schema-spec/credential-isolation/v1/

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseVaultProxyPath,
  vaultProxyHandler,
  CONSTANT_TIME_ERROR_BODY,
  PROXY_SERVER_HEADER_VALUE,
  SHAPE_U_ERROR_BODY,
  REQUIRED_ERROR_HEADERS,
  __resetRateBuckets,
  consoleMetricEmitter,
  consoleReceiptEmitter,
  errorResponse,
  proxiedResponse,
  wireResponse,
  type MetricEmitter,
  type ProxyCallReceipt,
  type ReceiptEmitter,
  type UpstreamFetcher,
  type VaultOutcome,
  type VaultProxyRequest,
  type VaultProxyService,
} from "../../src/routes/vault-proxy.ts";
import { VaultProxyRoute } from "../../src/routes/vault-proxy-route.ts";

// Phase 6 + 7 — rate-limit state is module-scoped; reset between
// every test so per-test budget assertions are deterministic.
beforeEach(() => {
  __resetRateBuckets();
});

// ── Phase 0: path parser (the only piece small enough to land NOT-failing) ─

describe("parseVaultProxyPath — Phase 0 (only piece that ships green in the scaffolding commit)", () => {
  it("parses /vault/proxy/openai/v1/chat/completions", () => {
    expect(parseVaultProxyPath("/vault/proxy/openai/v1/chat/completions")).toEqual({
      service: "openai",
      upstreamPath: "/v1/chat/completions",
    });
  });

  it("parses /vault/proxy/anthropic/v1/messages", () => {
    expect(parseVaultProxyPath("/vault/proxy/anthropic/v1/messages")).toEqual({
      service: "anthropic",
      upstreamPath: "/v1/messages",
    });
  });

  // CHANGED 2026-08-03 (cloister-1b2961): the canonical service-root upstream
  // path is "" , not "/". This test previously pinned "/" — a cloister choice
  // that diverged from credential-isolation/v1's published path-parsing
  // vectors. Unobservable upstream (both concatenations normalize to the same
  // URL, verified), but it makes `/vault/proxy/openai` and
  // `/vault/proxy/openai/` distinguishable, which the receipt records.
  // The vector-driven suite is test/routes/vault-proxy-path-vectors.test.ts.
  it("treats /vault/proxy/openai as the canonical service root", () => {
    expect(parseVaultProxyPath("/vault/proxy/openai")).toEqual({
      service: "openai",
      upstreamPath: "",
    });
  });

  it("returns null for paths outside the /vault/proxy/ prefix", () => {
    expect(parseVaultProxyPath("/health")).toBeNull();
    expect(parseVaultProxyPath("/mcp")).toBeNull();
    expect(parseVaultProxyPath("/vault/admin")).toBeNull();
    expect(parseVaultProxyPath("/")).toBeNull();
  });

  it("returns null for /vault/proxy/ with no service", () => {
    expect(parseVaultProxyPath("/vault/proxy/")).toBeNull();
    expect(parseVaultProxyPath("/vault/proxy/")).toBeNull();
  });
});

// ── Phase 1: identity gates (constant-time 401/403/404 shape) ─────────────

describe("Phase 1 — identity gates (Interlace lease verification + allowedSubs)", () => {
  it("returns 401 when no Interlace headers present", async () => {
    const req = makeProxyRequest({ withLease: false });
    await expectFailingWithBody(req, 401, CONSTANT_TIME_ERROR_BODY);
  });

  it("returns 401 when lease signature fails verification", async () => {
    const req = makeProxyRequest({ withLease: true, badSig: true });
    await expectFailingWithBody(req, 401, CONSTANT_TIME_ERROR_BODY);
  });

  it("returns 401 when lease nonce is replayed", async () => {
    const req = makeProxyRequest({ withLease: true, replayNonce: true });
    await expectFailingWithBody(req, 401, CONSTANT_TIME_ERROR_BODY);
  });

  it("returns 401 when lease ts is outside MAX_CLOCK_SKEW_MS bound", async () => {
    const req = makeProxyRequest({ withLease: true, skewMs: 120_000 });
    await expectFailingWithBody(req, 401, CONSTANT_TIME_ERROR_BODY);
  });

  it("returns 404 when valid lease + service NOT in manifest", async () => {
    const req = makeProxyRequest({ withLease: true, service: "nonexistent" });
    await expectFailingWithBody(req, 404, CONSTANT_TIME_ERROR_BODY);
  });

  it("returns 403 when valid lease + service exists + peerFp NOT in allowedSubs", async () => {
    const req = makeProxyRequest({
      withLease: true,
      peerFp: "sha256:wrong-skill",
      service: "openai",
      allowedSubs: ["sha256:other-skill"],
    });
    await expectFailingWithBody(req, 403, CONSTANT_TIME_ERROR_BODY);
  });

  it("401, 403, and 404 return BYTE-IDENTICAL response bodies (enumeration oracle)", async () => {
    // The point of the constant-time error: an attacker probing
    // /vault/proxy/<service> cannot distinguish "service missing" from
    // "service present but I'm not allowed" from "lease invalid". All
    // three return the same JSON.
    const unauth = await vaultProxyHandler(makeProxyRequest({ withLease: false })).catch((r) => r as Response);
    const forbidden = await vaultProxyHandler(makeProxyRequest({
      withLease: true, peerFp: "x", service: "openai", allowedSubs: ["y"],
    })).catch((r) => r as Response);
    const notfound = await vaultProxyHandler(makeProxyRequest({
      withLease: true, service: "nonexistent",
    })).catch((r) => r as Response);
    const [b1, b2, b3] = await Promise.all([unauth.text(), forbidden.text(), notfound.text()]);
    expect(b1).toEqual(b2);
    expect(b2).toEqual(b3);
  });
});

// ── Phase 2: header injection (Bearer / Basic / named header) ─────────────

describe("Phase 2 — header injection (authorizationBearer, authorizationBasic, headerNamed)", () => {
  it("authorizationBearer: upstream receives Authorization: Bearer <stored>", async () => {
    const upstream = mockUpstream();
    const req = makeProxyRequest({
      withLease: true,
      service: "openai",
      injection: { kind: "authorizationBearer" },
      storedCredential: "sk-abc123",
      upstream,
    });
    await vaultProxyHandler(req);
    expect(upstream.lastRequest?.headers.get("Authorization")).toBe("Bearer sk-abc123");
  });

  it("authorizationBasic: upstream receives Authorization: Basic <b64(user:secret)>", async () => {
    const upstream = mockUpstream();
    const req = makeProxyRequest({
      withLease: true,
      service: "internal-svc",
      injection: { kind: "authorizationBasic" },
      storedCredential: "secret123",
      storedUsername: "operator",
      upstream,
    });
    await vaultProxyHandler(req);
    const expected = "Basic " + btoa("operator:secret123");
    expect(upstream.lastRequest?.headers.get("Authorization")).toBe(expected);
  });

  it("headerNamed { name: 'x-api-key' }: upstream receives x-api-key: <stored>", async () => {
    const upstream = mockUpstream();
    const req = makeProxyRequest({
      withLease: true,
      service: "anthropic",
      injection: { kind: "headerNamed", name: "x-api-key" },
      storedCredential: "sk-ant-xyz",
      upstream,
    });
    await vaultProxyHandler(req);
    expect(upstream.lastRequest?.headers.get("x-api-key")).toBe("sk-ant-xyz");
  });

  it("client NEVER observes the stored credential in response body", async () => {
    const upstream = mockUpstream({ responseBody: '{"choices":[{"text":"hi"}]}' });
    const req = makeProxyRequest({
      withLease: true,
      service: "openai",
      injection: { kind: "authorizationBearer" },
      storedCredential: "sk-leak-bait",
      upstream,
    });
    const res = await vaultProxyHandler(req);
    const body = await res.text();
    expect(body).not.toContain("sk-leak-bait");
  });

  it("client NEVER observes the stored credential in response headers", async () => {
    const upstream = mockUpstream();
    const req = makeProxyRequest({
      withLease: true,
      service: "openai",
      injection: { kind: "authorizationBearer" },
      storedCredential: "sk-leak-bait-headers",
      upstream,
    });
    const res = await vaultProxyHandler(req);
    for (const [_name, value] of res.headers) {
      expect(value).not.toContain("sk-leak-bait-headers");
    }
  });
});

// ── Phase 3: query + body injection ───────────────────────────────────────

describe("Phase 3 — query + body injection", () => {
  it("queryParam: upstream URL has ?api_key=<stored>", async () => {
    const upstream = mockUpstream();
    const req = makeProxyRequest({
      withLease: true,
      service: "google",
      injection: { kind: "queryParam", name: "api_key" },
      storedCredential: "ya29.abc",
      upstream,
    });
    await vaultProxyHandler(req);
    expect(upstream.lastRequest?.url).toContain("api_key=ya29.abc");
  });

  it("queryParam URL-encodes the credential value correctly", async () => {
    const upstream = mockUpstream();
    const req = makeProxyRequest({
      withLease: true,
      service: "exotic",
      injection: { kind: "queryParam", name: "k" },
      storedCredential: "value with spaces & ampersands",
      upstream,
    });
    await vaultProxyHandler(req);
    expect(upstream.lastRequest?.url).toContain("k=value%20with%20spaces%20%26%20ampersands");
  });

  it("bodyField (top-level): upstream JSON body merges in stored cred", async () => {
    const upstream = mockUpstream();
    const req = makeProxyRequest({
      withLease: true,
      service: "oauth-svc",
      injection: { kind: "bodyField", path: "client_secret" },
      storedCredential: "topsecret",
      requestBody: JSON.stringify({ client_id: "abc", grant_type: "client_credentials" }),
      upstream,
    });
    await vaultProxyHandler(req);
    const sent = JSON.parse(await upstream.lastRequest!.text());
    expect(sent.client_secret).toBe("topsecret");
    expect(sent.client_id).toBe("abc"); // existing fields preserved
  });

  it("bodyField (nested path): merges in 'auth.client_secret'", async () => {
    const upstream = mockUpstream();
    const req = makeProxyRequest({
      withLease: true,
      service: "nested-oauth",
      injection: { kind: "bodyField", path: "auth.client_secret" },
      storedCredential: "deepsecret",
      requestBody: JSON.stringify({ auth: { client_id: "abc" }, scope: "read" }),
      upstream,
    });
    await vaultProxyHandler(req);
    const sent = JSON.parse(await upstream.lastRequest!.text());
    expect(sent.auth.client_secret).toBe("deepsecret");
    expect(sent.auth.client_id).toBe("abc");
    expect(sent.scope).toBe("read");
  });
});

// ── Phase 4: streaming + chunked + client disconnect ──────────────────────

describe("Phase 4 — streaming pass-through", () => {
  it("upstream chunked transfer-encoding streams to client without buffering", async () => {
    const chunks = ["one ", "two ", "three"];
    const upstream = mockUpstream({ chunked: chunks });
    const req = makeProxyRequest({
      withLease: true,
      service: "stream-svc",
      injection: { kind: "authorizationBearer" },
      storedCredential: "x",
      upstream,
    });
    const res = await vaultProxyHandler(req);
    const seen: string[] = [];
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      seen.push(decoder.decode(value));
    }
    expect(seen.length).toBeGreaterThan(1); // streamed, not buffered into one chunk
    expect(seen.join("")).toBe("one two three");
  });

  it("upstream SSE event stream forwards event-by-event", async () => {
    const events = ["data: chunk-1\n\n", "data: chunk-2\n\n", "data: [DONE]\n\n"];
    const upstream = mockUpstream({ sse: events, contentType: "text/event-stream" });
    const req = makeProxyRequest({
      withLease: true,
      service: "sse-svc",
      injection: { kind: "authorizationBearer" },
      storedCredential: "x",
      upstream,
    });
    const res = await vaultProxyHandler(req);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    const body = await res.text();
    for (const ev of events) expect(body).toContain(ev);
  });

  it("client disconnect aborts upstream request mid-flight", async () => {
    const ctrl = new AbortController();
    const upstream = mockUpstream({ delayMs: 5000 });
    const req = makeProxyRequest({
      withLease: true,
      service: "slow-svc",
      injection: { kind: "authorizationBearer" },
      storedCredential: "x",
      upstream,
      requestSignal: ctrl.signal,
    });
    const handlerPromise = vaultProxyHandler(req);
    ctrl.abort();
    await handlerPromise.catch(() => {});
    expect(upstream.aborted).toBe(true);
  });
});

// ── Phase 5: audit receipts (commit + MUST-NOT-commit invariants) ─────────

describe("Phase 5 — Interlace receipts on every proxy call", () => {
  it("emits receipt on success", async () => {
    const receipts = mockReceiptEmitter();
    const upstream = mockUpstream({ status: 200 });
    const req = makeProxyRequest({
      withLease: true, service: "openai",
      injection: { kind: "authorizationBearer" }, storedCredential: "x",
      upstream, receipts,
    });
    await vaultProxyHandler(req);
    expect(receipts.emitted.length).toBe(1);
  });

  it("emits receipt on error (upstream 5xx)", async () => {
    const receipts = mockReceiptEmitter();
    const upstream = mockUpstream({ status: 502 });
    const req = makeProxyRequest({
      withLease: true, service: "openai",
      injection: { kind: "authorizationBearer" }, storedCredential: "x",
      upstream, receipts,
    });
    await vaultProxyHandler(req);
    expect(receipts.emitted.length).toBe(1);
    expect(receipts.emitted[0]!.upstreamStatus).toBe(502);
  });

  it("receipt commits to expected fields", async () => {
    const receipts = mockReceiptEmitter();
    const upstream = mockUpstream({ status: 200, responseBody: "hello" });
    const req = makeProxyRequest({
      withLease: true, service: "openai",
      injection: { kind: "authorizationBearer" }, storedCredential: "sk-x",
      peerFp: "sha256:test-peer", upstream, receipts,
    });
    await vaultProxyHandler(req);
    const r = receipts.emitted[0]!;
    expect(r.capability).toBe("cloister/credential-isolation/v1");
    expect(r.peerFp).toBe("sha256:test-peer");
    expect(r.service).toBe("openai");
    expect(r.upstreamStatus).toBe(200);
    expect(typeof r.requestSizeBytes).toBe("number");
    expect(typeof r.responseSizeBytes).toBe("number");
    expect(typeof r.wallClockMs).toBe("number");
  });

  it("receipt MUST NOT commit to credential value", async () => {
    const receipts = mockReceiptEmitter();
    const upstream = mockUpstream();
    const req = makeProxyRequest({
      withLease: true, service: "openai",
      injection: { kind: "authorizationBearer" }, storedCredential: "sk-leak-bait-in-receipt",
      upstream, receipts,
    });
    await vaultProxyHandler(req);
    const serialized = JSON.stringify(receipts.emitted[0]);
    expect(serialized).not.toContain("sk-leak-bait-in-receipt");
  });

  it("receipt MUST NOT commit to upstream request body", async () => {
    const receipts = mockReceiptEmitter();
    const upstream = mockUpstream();
    const sensitiveBody = "user-pii-payload-12345";
    const req = makeProxyRequest({
      withLease: true, service: "openai",
      injection: { kind: "authorizationBearer" }, storedCredential: "x",
      requestBody: sensitiveBody, upstream, receipts,
    });
    await vaultProxyHandler(req);
    const serialized = JSON.stringify(receipts.emitted[0]);
    expect(serialized).not.toContain(sensitiveBody);
  });

  it("receipt MUST NOT commit to query string", async () => {
    const receipts = mockReceiptEmitter();
    const upstream = mockUpstream();
    const req = makeProxyRequest({
      withLease: true, service: "openai",
      injection: { kind: "authorizationBearer" }, storedCredential: "x",
      requestPathQuery: "?user_id=PII-token", upstream, receipts,
    });
    await vaultProxyHandler(req);
    const serialized = JSON.stringify(receipts.emitted[0]);
    expect(serialized).not.toContain("PII-token");
  });
});

// ── Phase 6: per-(peerFp, service) rate limit ─────────────────────────────

describe("Phase 6 — per-(peerFp, service) rate limit", () => {
  it("returns 429 when bucket exhausted", async () => {
    const upstream = mockUpstream();
    const config: Partial<VaultProxyService> = { rateLimitPerMinute: 2 };
    const reqs = [1, 2, 3].map(() =>
      makeProxyRequest({
        withLease: true, service: "rate-limited",
        injection: { kind: "authorizationBearer" }, storedCredential: "x",
        peerFp: "sha256:hot-peer", upstream, serviceConfigOverride: config,
      })
    );
    const responses = await Promise.all(reqs.map((r) => vaultProxyHandler(r).catch((e) => e as Response)));
    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(1);
  });

  it("rate limit does NOT leak across (peerFp, service) tuples", async () => {
    const upstream = mockUpstream();
    const config: Partial<VaultProxyService> = { rateLimitPerMinute: 1 };
    const r1 = await vaultProxyHandler(makeProxyRequest({
      withLease: true, service: "iso", injection: { kind: "authorizationBearer" },
      storedCredential: "x", peerFp: "sha256:peer-A", upstream, serviceConfigOverride: config,
    })).catch((e) => e as Response);
    const r2 = await vaultProxyHandler(makeProxyRequest({
      withLease: true, service: "iso", injection: { kind: "authorizationBearer" },
      storedCredential: "x", peerFp: "sha256:peer-B", upstream, serviceConfigOverride: config,
    })).catch((e) => e as Response);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
  });
});

// ── Phase 7: no-plaintext-leak invariants ─────────────────────────────────

describe("Phase 7 — no-plaintext-leak invariants", () => {
  it("error response (502 upstream) does NOT include credential", async () => {
    const upstream = mockUpstream({ status: 502, responseBody: "upstream error" });
    const req = makeProxyRequest({
      withLease: true, service: "openai",
      injection: { kind: "authorizationBearer" }, storedCredential: "sk-leak-bait-on-error",
      upstream,
    });
    const res = await vaultProxyHandler(req);
    const body = await res.text();
    expect(body).not.toContain("sk-leak-bait-on-error");
  });

  it("metric labels do NOT include credential value", async () => {
    const metrics = mockMetricEmitter();
    const upstream = mockUpstream();
    const req = makeProxyRequest({
      withLease: true, service: "openai",
      injection: { kind: "authorizationBearer" }, storedCredential: "sk-leak-bait-in-metrics",
      upstream, metrics,
    });
    await vaultProxyHandler(req);
    for (const m of metrics.emitted) {
      for (const v of Object.values(m.labels)) {
        expect(String(v)).not.toContain("sk-leak-bait-in-metrics");
      }
    }
  });
});

// ── Test helpers (intentionally simple — they're not the spec) ──────────

/**
 * Phase 1 + Phase 2 options surface. Phases 3+ add their own fields
 * here as they ship; keeping the type narrow at each phase keeps
 * unused-import warnings out of tsc.
 */
interface MakeProxyRequestOpts {
  withLease?: boolean;
  badSig?: boolean;
  replayNonce?: boolean;
  skewMs?: number;
  service?: string;
  peerFp?: string;
  allowedSubs?: string[];
  injection?: VaultProxyService["injection"];
  storedCredential?: string;
  storedUsername?: string;
  requestBody?: string;
  requestPathQuery?: string;
  requestSignal?: AbortSignal;
  upstream?: ReturnType<typeof mockUpstream>;
  receipts?: ReturnType<typeof mockReceiptEmitter>;
  metrics?: ReturnType<typeof mockMetricEmitter>;
  serviceConfigOverride?: Partial<VaultProxyService>;
}
/**
 * Phase 1 — synthesize a VaultProxyRequest reflecting the test options.
 *
 * The real upstream lease middleware collapses every authentication
 * failure (missing headers, bad sig, replayed nonce, clock skew) into
 * `verifiedLease: null` before the handler ever sees it. The helper
 * models that collapse: any of `{ withLease: false, badSig: true,
 * replayNonce: true, skewMs > MAX_CLOCK_SKEW_MS }` → null lease.
 *
 * Manifest lookup: `service: "nonexistent"` → null serviceConfig.
 * Any other service name resolves to a synthesized VaultProxyService
 * using the supplied (or default) injection + allowedSubs + storedCred.
 *
 * Phases 2+ extend this helper as those phases ship — the
 * upstream/receipts/metrics fields go unused in Phase 1.
 */
const MAX_CLOCK_SKEW_MS = 60_000;

function makeProxyRequest(opts: MakeProxyRequestOpts = {}): VaultProxyRequest {
  const service = opts.service ?? "openai";
  const peerFp  = opts.peerFp  ?? "sha256:test-peer";

  const leaseInvalid =
    opts.withLease === false ||
    opts.badSig === true ||
    opts.replayNonce === true ||
    (opts.skewMs !== undefined && Math.abs(opts.skewMs) > MAX_CLOCK_SKEW_MS);

  const verifiedLease = leaseInvalid
    ? null
    : {
        peerFp,
        scope:    `proxy:${service}`,
        epoch:    1,
        certFp:   "test-cert-fp",
        nonce:    new Uint8Array(16),
        requestCanon: new Uint8Array(),
        certDer:  new Uint8Array(0),
        sig:      new Uint8Array(64),
      };

  const serviceConfig: VaultProxyService | null =
    service === "nonexistent"
      ? null
      : {
          name:               service,
          upstreamBaseUrl:    `https://${service}.example`,
          injection:          opts.injection          ?? { kind: "authorizationBearer" },
          defaultAllowedSubs: opts.allowedSubs        ?? [peerFp],
          rateLimitPerMinute: 60,
          ...(opts.serviceConfigOverride ?? {}),
        };

  return {
    request:          new Request(`http://cloister/vault/proxy/${service}${opts.requestPathQuery ?? "/"}`, {
      method: "POST",
      body:   opts.requestBody,
      signal: opts.requestSignal,
    }),
    // The length of the body the request carries, as the route counts it.
    requestSizeBytes: new TextEncoder().encode(opts.requestBody ?? "").byteLength,
    service,
    upstreamPath:     opts.requestPathQuery ?? "/",
    verifiedLease,
    serviceConfig,
    storedCredential: opts.storedCredential ?? null,
    storedUsername:   opts.storedUsername,
    upstream:         opts.upstream ?? noopUpstream(),
    receipts:         opts.receipts,
    metrics:          opts.metrics,
  };
}

function mockReceiptEmitter(): ReceiptEmitter & { emitted: ProxyCallReceipt[] } {
  const emitted: ProxyCallReceipt[] = [];
  return {
    emitted,
    emit: (r) => { emitted.push(r); },
  };
}

function mockMetricEmitter(): MetricEmitter & {
  emitted: Array<{ name: string; labels: Record<string, string | number> }>;
} {
  const emitted: Array<{ name: string; labels: Record<string, string | number> }> = [];
  return {
    emitted,
    emit: (m) => { emitted.push(m); },
  };
}

/**
 * mockUpstream — fetcher mock. Captures the outbound Request for
 * header/URL/body assertions + returns a configurable Response.
 *
 * Modes:
 *   - default: 200 with `responseBody` text + `contentType` JSON
 *   - `chunked: string[]` — emits each item as a separate ReadableStream
 *     chunk (Phase 4 streaming pass-through)
 *   - `sse: string[]` — same shape; content-type forced to text/event-stream
 *     when not otherwise specified
 *   - `delayMs: number` — waits up to delayMs OR until the request
 *     signal fires; sets `aborted = true` on abort (Phase 4
 *     client-disconnect)
 */
function mockUpstream(opts: {
  status?:       number;
  responseBody?: string;
  contentType?:  string;
  chunked?:      string[];
  sse?:          string[];
  delayMs?:      number;
} = {}): UpstreamFetcher & { lastRequest: Request | null; aborted: boolean } {
  const captured: { lastRequest: Request | null; aborted: boolean } = {
    lastRequest: null,
    aborted: false,
  };
  return {
    get lastRequest() { return captured.lastRequest; },
    set lastRequest(v) { captured.lastRequest = v; },
    get aborted() { return captured.aborted; },
    set aborted(v) { captured.aborted = v; },
    fetch: async (req: Request): Promise<Response> => {
      captured.lastRequest = req;

      // Honor abort BEFORE producing the body so client-disconnect
      // is observable mid-flight.
      if (opts.delayMs !== undefined) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, opts.delayMs);
          if (req.signal) {
            const onAbort = (): void => {
              captured.aborted = true;
              clearTimeout(timer);
              reject(new Error("aborted"));
            };
            if (req.signal.aborted) {
              onAbort();
            } else {
              req.signal.addEventListener("abort", onAbort, { once: true });
            }
          }
        });
      }

      const chunks = opts.chunked ?? opts.sse;
      if (chunks !== undefined) {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          async start(controller): Promise<void> {
            for (const c of chunks) {
              controller.enqueue(encoder.encode(c));
              // Yield so the consumer reads each chunk separately
              // (not coalesced by the runtime into one Uint8Array).
              await new Promise((r) => setTimeout(r, 0));
            }
            controller.close();
          },
        });
        return new Response(body, {
          status:  opts.status ?? 200,
          headers: { "content-type": opts.contentType ?? "application/octet-stream" },
        });
      }

      return new Response(opts.responseBody ?? "", {
        status:  opts.status ?? 200,
        headers: { "content-type": opts.contentType ?? "application/json" },
      });
    },
  };
}

/** A no-op upstream used by Phase 1 tests that never reach the success path. */
function noopUpstream(): UpstreamFetcher {
  return {
    fetch: async () => new Response("", { status: 200 }),
  };
}

async function expectFailingWithBody(
  req: VaultProxyRequest,
  status: number,
  body: string,
): Promise<void> {
  const res = await vaultProxyHandler(req).catch((e) => e as Response);
  expect(res.status).toBe(status);
  expect(await res.text()).toBe(body);
}

// ── cloister-6eba0a sub-fix: required error headers ─────────────────────
//
// `wire/error-responses.md` § "Header invariants on error paths" MUST
// every error site set `Cache-Control: no-store` (closes the convergence
// from the 2026-05-18 cycle: DoS F4 + Oracle O5 + Bundle F5). Pin the
// `errorResponse` helper that all sites now route through.

describe("errorResponse — required headers per wire/error-responses.md", () => {
  it("sets cache-control: no-store on every emission (closes DoS F4 / Oracle O5 / Bundle F5)", () => {
    const res = errorResponse(404, '{"error":"not_found"}');
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("sets content-type: application/json", () => {
    const res = errorResponse(401, '{"error":"unauthorized"}');
    expect(res.headers.get("content-type")).toBe("application/json");
  });

  it("sets x-content-type-options: nosniff", () => {
    const res = errorResponse(500, '{"error":"oops"}');
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("passes the supplied status + body through verbatim", async () => {
    const res = errorResponse(429, '{"error":"rate_limited","service":"openai"}');
    expect(res.status).toBe(429);
    expect(await res.text()).toBe('{"error":"rate_limited","service":"openai"}');
  });

  it("merges extra headers (e.g. retry-after on 429) without losing the required set", () => {
    const res = errorResponse(429, '{"error":"rate_limited"}', { "retry-after": "7" });
    expect(res.headers.get("retry-after")).toBe("7");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toBe("application/json");
  });

  it("exports REQUIRED_ERROR_HEADERS as the canonical set (so other modules don't drift)", () => {
    expect(REQUIRED_ERROR_HEADERS["cache-control"]).toBe("no-store");
    expect(REQUIRED_ERROR_HEADERS["content-type"]).toBe("application/json");
    expect(REQUIRED_ERROR_HEADERS["x-content-type-options"]).toBe("nosniff");
  });

  it("emits cache-control: no-store on the lease-verifier failure path (route-level)", async () => {
    // Smoke-check that route-level error sites use the helper.
    const route = new VaultProxyRoute({
      leaseVerifier: async () => ({ ok: false, status: 401 as const }),
    });
    const res = await route.handle(
      new Request("http://x/vault/proxy/openai/v1/chat"),
      {} as never,
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

// ── The wire's response for what a call came to (error-responses.md) ──────
//
// cloister-6eba0a (X-2): the vault's own refusals reach the wire in one
// shape per class, so a caller cannot tell which gate refused it. The
// upstream's own answer is not the vault's refusal, and reaches the caller as
// the upstream wrote it, but for its 502 and 503 ("The collapse therefore
// applies ONLY to statuses the proxy itself emits", error-responses.md;
// ADR-0082, amended 2026-12-21).

describe("wireResponse — the wire's response for what a call came to", () => {
  async function read(res: Response): Promise<{
    status: number; body: string; cacheControl: string | null; retryAfter: string | null;
  }> {
    return {
      status:       res.status,
      body:         await res.text(),
      cacheControl: res.headers.get("cache-control"),
      retryAfter:   res.headers.get("retry-after"),
    };
  }
  const refusedWith  = async (response: Response) => read(await wireResponse({ kind: "refused", response }));
  const answeredWith = async (response: Response) => read(await wireResponse({ kind: "answered", response }));

  it("writes the vault DO's `{error:not_found, service:...}` 404 as Shape R", async () => {
    const result = await refusedWith(new Response('{"error":"not_found","service":"openai"}', {
      status: 404, headers: { "content-type": "application/json" },
    }));
    expect(result.status).toBe(404);
    expect(result.body).toBe(CONSTANT_TIME_ERROR_BODY);
    expect(result.cacheControl).toBe("no-store");
  });

  it.each([401, 403])("writes a refused %i as Shape R", async (status) => {
    const result = await refusedWith(new Response('{"error":"foo"}', { status }));
    expect(result.status).toBe(status);
    expect(result.body).toBe(CONSTANT_TIME_ERROR_BODY);
  });

  it("writes a refused 429 as Shape R, keeping its retry-after", async () => {
    const result = await refusedWith(new Response('{"error":"rate_limited","service":"openai"}', {
      status: 429, headers: { "retry-after": "7" },
    }));
    expect(result.status).toBe(429);
    expect(result.body).toBe(CONSTANT_TIME_ERROR_BODY);
    expect(result.retryAfter).toBe("7");
  });

  it("refused 404, 401, 403 and 429 are byte-equal (the X-2 invariant)", async () => {
    const results = await Promise.all([
      refusedWith(new Response('{"error":"not_found","service":"a"}', { status: 404 })),
      refusedWith(new Response('{"error":"foo"}', { status: 401 })),
      refusedWith(new Response('{"error":"bar"}', { status: 403 })),
      refusedWith(new Response('{"error":"rate_limited","service":"b"}', { status: 429 })),
    ]);
    expect(new Set(results.map((r) => r.body))).toEqual(new Set([CONSTANT_TIME_ERROR_BODY]));
  });

  it.each([502, 503])("writes a refused %i (vault_unavailable, Oracle O2) as Shape U", async (status) => {
    const result = await refusedWith(new Response('{"error":"vault_unavailable"}', { status }));
    expect(result.status).toBe(status);
    expect(result.body).toBe(SHAPE_U_ERROR_BODY);
    expect(result.cacheControl).toBe("no-store");
  });

  it("keeps the vault's own body for a refusal in neither class: the injection's 400 says what is wrong with the request", async () => {
    const body = JSON.stringify({ error: "bad_request", reason: "bodyField: the request body is not JSON" });
    const result = await refusedWith(errorResponse(400, body));
    expect(result.status).toBe(400);
    expect(result.body).toBe(body);
    expect(result.cacheControl).toBe("no-store");
  });

  it("passes the upstream's 2xx and 3xx through unchanged", async () => {
    for (const [status, extra] of [[200, {}], [201, {}], [307, { location: "https://elsewhere.test/x" }]] as const) {
      const upstreamBody = JSON.stringify({ choices: [{ text: "hi" }], status });
      const res = await wireResponse({ kind: "answered", response: new Response(upstreamBody, {
        status, headers: { "content-type": "application/json", "x-foo": "bar", ...extra },
      }) });
      expect(res.status).toBe(status);
      expect(res.headers.get("x-foo")).toBe("bar");
      expect(res.headers.get("location")).toBe("location" in extra ? extra.location : null);
      expect(await res.text()).toBe(upstreamBody);
    }
  });

  // An upstream's 401 is the upstream refusing the credential the vault
  // holds, and its 429 says which limit was hit: the caller needs both, and
  // neither is the vault's gate (error-responses.md, "Upstream pass-through").
  it.each([400, 401, 403, 404, 429, 500, 504])(
    "passes the upstream's own %i through unchanged: its authored error is not the vault's refusal",
    async (status) => {
      const body = JSON.stringify({ error: { type: "upstream_authored", status } });
      const res = await wireResponse({ kind: "answered", response: new Response(body, {
        status, headers: { "retry-after": "3", "x-upstream": "yes", "content-type": "application/json" },
      }) });
      expect(res.status).toBe(status);
      expect(await res.text()).toBe(body);
      expect(res.headers.get("x-upstream")).toBe("yes");
      expect(res.headers.get("retry-after")).toBe("3");
      expect(res.headers.get("cache-control")).toBeNull();
    },
  );

  // Shape U is the one upstream status the spec has the proxy collapse, and
  // it carries the status alone: a header of the upstream's, its
  // Retry-After among them, would tell a caller which subclass fired, which
  // the body is collapsed so as not to ("Header invariants on error paths").
  it.each([502, 503])("writes the upstream's %i as Shape U, with nothing of its headers", async (status) => {
    const res = await wireResponse({ kind: "answered", response: new Response("<html>bad gateway at 10.0.0.7</html>", {
      status, headers: { "retry-after": "5", "x-upstream": "yes", "content-type": "text/html" },
    }) });
    const result = await read(res);
    expect(result.status).toBe(status);
    expect(result.body).toBe(SHAPE_U_ERROR_BODY);
    expect(result.cacheControl).toBe("no-store");
    expect(result.retryAfter).toBeNull();
    expect(res.headers.get("x-upstream")).toBeNull();
    expect(res.headers.get("content-type")).toBe("application/json");
  });

  it.each(["unreached", "unknown"] as const)("writes %s as Shape U's 502", async (kind) => {
    const result = await read(await wireResponse({ kind }));
    expect(result.status).toBe(502);
    expect(result.body).toBe(SHAPE_U_ERROR_BODY);
    expect(result.cacheControl).toBe("no-store");
  });

  it("stamps the proxy's Server on every outcome, over the upstream's own", async () => {
    const outcomes: VaultOutcome[] = [
      { kind: "answered",  response: new Response("ok", { headers: { server: "envoy" } }) },
      { kind: "answered",  response: new Response("x", { status: 404, headers: { server: "envoy" } }) },
      { kind: "answered",  response: new Response("x", { status: 503, headers: { server: "envoy" } }) },
      { kind: "refused",   response: errorResponse(404, "{}") },
      { kind: "refused",   response: errorResponse(400, "{}") },
      { kind: "unreached" },
      { kind: "unknown" },
    ];
    for (const outcome of outcomes) {
      expect((await wireResponse(outcome)).headers.get("server"), outcome.kind).toBe(PROXY_SERVER_HEADER_VALUE);
    }
  });
});

// ── cloister-6e888b / X-1: a receipt for each call that sent a request ───────

describe("proxiedResponse — the wire's response, and a receipt for each call that sent a request", () => {
  const TEST_PEER = "1111111111111111111111111111111111111111111111111111111111111111";
  const TEST_CFG: VaultProxyService = {
    name:               "openai",
    upstreamBaseUrl:    "https://api.openai.test",
    injection:          { kind: "authorizationBearer" },
    defaultAllowedSubs: ["*"],
    rateLimitPerMinute: 60,
  };

  function spyEmitters(): {
    receipts: ReceiptEmitter & { calls: ProxyCallReceipt[] };
    metrics:  MetricEmitter  & { calls: Array<{ name: string; labels: Record<string, string|number> }> };
  } {
    const receiptCalls: ProxyCallReceipt[] = [];
    const metricCalls: Array<{ name: string; labels: Record<string, string|number> }> = [];
    return {
      receipts: { calls: receiptCalls, emit: (r) => { receiptCalls.push(r); } },
      metrics:  { calls: metricCalls,  emit: (m) => { metricCalls.push(m); } },
    };
  }

  function call(
    sp: ReturnType<typeof spyEmitters>,
    request: () => Promise<VaultOutcome>,
    over: { upstreamPath?: string; requestSizeBytes?: number } = {},
  ): Promise<Response> {
    return proxiedResponse({
      receipts:         sp.receipts,
      metrics:          sp.metrics,
      peerFp:           TEST_PEER,
      cfg:              TEST_CFG,
      upstreamPath:     over.upstreamPath ?? "/v1/chat",
      requestSizeBytes: over.requestSizeBytes ?? 0,
      request,
    });
  }
  const answered = (response: Response) => async (): Promise<VaultOutcome> => ({ kind: "answered", response });

  it("records exactly one receipt when the upstream answers 200", async () => {
    const sp = spyEmitters();
    await call(sp, answered(new Response("ok", { status: 200, headers: { "content-length": "2" } })), {
      requestSizeBytes: 42,
    });
    expect(sp.receipts.calls.length).toBe(1);
    const r = sp.receipts.calls[0];
    expect(r.capability).toBe("cloister/credential-isolation/v1");
    expect(r.peerFp).toBe(TEST_PEER);
    expect(r.service).toBe("openai");
    expect(r.upstreamStatus).toBe(200);
    expect(r.upstreamUrlPath).toBe("/v1/chat");
    expect(r.requestSizeBytes).toBe(42);
    expect(r.responseSizeBytes).toBe(2);
    expect(typeof r.nonceHex).toBe("string");
    expect(r.nonceHex.length).toBeGreaterThan(0);
  });

  // receipt-commitment.md: "Upstream 4xx/5xx → one receipt with the upstream
  // status". The upstream's 502 is recorded as it answered, though the wire
  // writes it as Shape U.
  it.each([401, 404, 429, 500, 502, 503])("records the upstream's own %i", async (status) => {
    const sp = spyEmitters();
    const res = await call(sp, answered(new Response("upstream says", { status })));
    expect(sp.receipts.calls.map((r) => r.upstreamStatus)).toEqual([status]);
    expect(res.status).toBe(status);
  });

  it("records a request that failed before an answer as 502, the spec's connection failure, and writes Shape U", async () => {
    const sp = spyEmitters();
    const res = await call(sp, async () => ({ kind: "unreached" }));
    expect(sp.receipts.calls.map((r) => r.upstreamStatus)).toEqual([502]);
    expect(sp.receipts.calls[0].responseSizeBytes).toBe(0);
    expect(res.status).toBe(502);
    expect(await res.text()).toBe(SHAPE_U_ERROR_BODY);
  });

  // Silence is evidence (Interlace §13.2): a call that may have sent a
  // request leaves a receipt, and 0 says its status is not known.
  it("records an unknown outcome as 0 and writes Shape U's 502", async () => {
    const sp = spyEmitters();
    const res = await call(sp, async () => ({ kind: "unknown" }));
    expect(sp.receipts.calls.map((r) => r.upstreamStatus)).toEqual([0]);
    expect(sp.metrics.calls.map((m) => m.labels.status)).toEqual([0]);
    expect(res.status).toBe(502);
    expect(await res.text()).toBe(SHAPE_U_ERROR_BODY);
  });

  it("reads a request() that throws as unknown: a receipt of 0, Shape U's 502, and the error logged by its type alone", async () => {
    const sp = spyEmitters();
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => { logged.push(String(line)); });
    let res: Response;
    try {
      res = await call(sp, async () => { throw new TypeError("fetch https://api.openai.test/v1/chat?api_key=sk-LEAK failed"); });
    } finally {
      spy.mockRestore();
    }
    expect(sp.receipts.calls.map((r) => r.upstreamStatus)).toEqual([0]);
    expect(sp.metrics.calls.length).toBe(1);
    expect(res.status).toBe(502);
    expect(await res.text()).toBe(SHAPE_U_ERROR_BODY);
    expect(logged.length).toBe(1);
    expect(JSON.parse(logged[0])).toMatchObject({ target: "vault-proxy", op: "proxy-call", outcome: "unknown", err_type: "TypeError" });
    expect(logged[0]).not.toContain("sk-LEAK");
  });

  // receipt-commitment.md: a constant-shape 404 and a 429 get "no receipt
  // (the request never reached the upstream)". The gate that refused the
  // call logs the denial instead.
  it.each([404, 429, 400, 503])("records nothing for the vault's own %i: it sent no request", async (status) => {
    const sp = spyEmitters();
    const res = await call(sp, async () => ({ kind: "refused", response: errorResponse(status, '{"error":"x"}') }));
    expect(sp.receipts.calls).toEqual([]);
    expect(sp.metrics.calls).toEqual([]);
    expect(res.status).toBe(status);
  });

  it("emits exactly one vault_proxy_call metric per call that sent a request", async () => {
    const sp = spyEmitters();
    await call(sp, answered(new Response("ok", { status: 200 })));
    expect(sp.metrics.calls.length).toBe(1);
    const m = sp.metrics.calls[0];
    expect(m.name).toBe("vault_proxy_call");
    expect(m.labels.service).toBe("openai");
    expect(m.labels.peer_fp).toBe(TEST_PEER);
    expect(m.labels.status).toBe(200);
    expect(m.labels.injection_kind).toBe("authorizationBearer");
  });

  it("strips query string from upstreamUrlPath (no-leak invariant)", async () => {
    const sp = spyEmitters();
    await call(sp, answered(new Response("ok", { status: 200 })), {
      upstreamPath: "/v1/chat?secret=abc&user_token=xyz",
    });
    expect(sp.receipts.calls[0].upstreamUrlPath).toBe("/v1/chat");
    expect(JSON.stringify(sp.receipts.calls[0])).not.toContain("secret=");
    expect(JSON.stringify(sp.receipts.calls[0])).not.toContain("user_token=");
  });

  it("metric labels do NOT include credential bytes (no-leak invariant)", async () => {
    const sp = spyEmitters();
    await call(sp, answered(new Response("ok", { status: 200 })));
    const serialized = JSON.stringify(sp.metrics.calls[0]);
    // The metric label IS allowed to contain "authorizationBearer" (the
    // strategy's NAME, not credential bytes).
    expect(serialized).not.toContain("Bearer sk-");
    expect(serialized).not.toContain("sk-");
  });

  it("returns the upstream's answer unchanged (status, headers and body), with the proxy's Server", async () => {
    const sp = spyEmitters();
    const upstreamBody = JSON.stringify({ choices: [{ text: "hi" }] });
    const res = await call(sp, answered(new Response(upstreamBody, {
      status: 200, headers: { "content-type": "application/json", "x-ratelimit-remaining": "59" },
    })));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ratelimit-remaining")).toBe("59");
    expect(res.headers.get("server")).toBe(PROXY_SERVER_HEADER_VALUE);
    expect(await res.text()).toBe(upstreamBody);
  });

  it("returns the response when the caller passes no emitters", async () => {
    const res = await proxiedResponse({
      peerFp:           TEST_PEER,
      cfg:              TEST_CFG,
      upstreamPath:     "/v1/chat",
      requestSizeBytes: 0,
      request:          answered(new Response("ok", { status: 200 })),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });
});

describe("consoleReceiptEmitter / consoleMetricEmitter — default production emitters", () => {
  it("consoleReceiptEmitter emits JSON-per-line with kind:receipt prefix", () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (line: string) => { logs.push(line); };
    try {
      consoleReceiptEmitter().emit({
        capability:       "cloister/credential-isolation/v1",
        peerFp:           "abc",
        service:          "openai",
        upstreamStatus:   200,
        upstreamUrlPath:  "/v1/chat",
        requestSizeBytes: 0,
        responseSizeBytes: 0,
        wallClockMs:      10,
        tsMs:             1000,
        nonceHex:         "deadbeef",
      });
    } finally {
      console.log = orig;
    }
    expect(logs.length).toBe(1);
    const parsed = JSON.parse(logs[0]);
    expect(parsed.kind).toBe("receipt");
    expect(parsed.capability).toBe("cloister/credential-isolation/v1");
    expect(parsed.peerFp).toBe("abc");
  });

  it("consoleMetricEmitter emits JSON-per-line with kind:metric prefix", () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (line: string) => { logs.push(line); };
    try {
      consoleMetricEmitter().emit({
        name: "vault_proxy_call",
        labels: { service: "openai", peer_fp: "abc", status: 200, injection_kind: "authorizationBearer" },
      });
    } finally {
      console.log = orig;
    }
    expect(logs.length).toBe(1);
    const parsed = JSON.parse(logs[0]);
    expect(parsed.kind).toBe("metric");
    expect(parsed.name).toBe("vault_proxy_call");
    expect(parsed.labels.service).toBe("openai");
  });
});

