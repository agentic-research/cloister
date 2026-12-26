/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The route's half of `cloister/credential-isolation/v1` (cloister-8f57f0):
// the path the route reads, the error responses it writes, the wire's
// response for what a call came to, and the receipt and metric of each call
// that sent a request. The vault's Durable Object makes every request that
// carries a credential, and its half is held where it runs: the injection
// vectors in credential-isolation-conformance.test.ts, the vault's gates and
// rate in vault-store.test.ts, and the route composed with it in
// vault-proxy-route.test.ts (ADR-0082, amended 2026-12-23).
//
// Spec: leyline-schema-spec/credential-isolation/v1/

import { describe, expect, it, vi } from "vitest";
import {
  parseVaultProxyPath,
  CONSTANT_TIME_ERROR_BODY,
  PROXY_SERVER_HEADER_VALUE,
  SHAPE_U_ERROR_BODY,
  REQUIRED_ERROR_HEADERS,
  consoleMetricEmitter,
  consoleReceiptEmitter,
  errorResponse,
  proxiedResponse,
  requestUpstream,
  wireResponse,
  type MetricEmitter,
  type ProxyCallReceipt,
  type ReceiptEmitter,
  type VaultOutcome,
  type VaultProxyService,
} from "../../src/routes/vault-proxy.ts";
import { VaultProxyRoute } from "../../src/routes/vault-proxy-route.ts";

// ── The path parser ──────────────────────────────────────────────────────

describe("parseVaultProxyPath", () => {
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

  it.each(["unreached", "stopped", "unknown"] as const)("writes %s as Shape U's 502", async (kind) => {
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
      { kind: "stopped" },
      { kind: "unknown" },
    ];
    for (const outcome of outcomes) {
      expect((await wireResponse(outcome)).headers.get("server"), outcome.kind).toBe(PROXY_SERVER_HEADER_VALUE);
    }
  });
});

// ── What a request to an upstream came to ─────────────────────────────────

describe("requestUpstream — a request that gets no answer", () => {
  // The vault's request carries the signal its lifeline aborts
  // (`lifelineSignal`, src/vault-store.ts), and the passthrough's its
  // caller's, so a request that fails once its signal is aborted was stopped
  // by its caller's going (ADR-0082, amended again 2026-12-23). The path that
  // stopped it records it: the vault logs it.
  function logs(): { lines: string[]; restore(): void } {
    const lines: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((sink) =>
      vi.spyOn(console, sink).mockImplementation((line: unknown) => { lines.push(String(line)); }));
    return { lines, restore: () => { for (const spy of spies) spy.mockRestore(); } };
  }

  it("is stopped when it fails once its signal has been aborted, and logs nothing", async () => {
    const stop = new AbortController();
    const seen = logs();
    let outcome: VaultOutcome;
    try {
      outcome = await requestUpstream(
        new Request("https://answer.test/status/200", { signal: stop.signal }),
        async (request) => {
          stop.abort(new Error("the gateway's request ended"));
          throw request.signal.reason;
        },
        "vault",
      );
    } finally {
      seen.restore();
    }
    expect(outcome).toEqual({ kind: "stopped" });
    expect(seen.lines).toEqual([]);
  });

  it("is unreached when it fails with its signal not aborted, and logs the failure by its type", async () => {
    const seen = logs();
    let outcome: VaultOutcome;
    try {
      outcome = await requestUpstream(
        new Request("https://answer.test/status/200", { signal: new AbortController().signal }),
        async () => { throw new TypeError("network connection lost"); },
        "vault",
      );
    } finally {
      seen.restore();
    }
    expect(outcome).toEqual({ kind: "unreached" });
    expect(seen.lines.map((line) => JSON.parse(line) as unknown)).toEqual([{
      target: "vault-proxy", op: "upstream-request", outcome: "unreached", err_type: "TypeError",
    }]);
  });

  it("is unreached when all the upstream gave is an interim response, whoever's credential it carried (ADR-0002, amended 2026-12-26)", async () => {
    for (const credential of ["vault", "caller"] as const) {
      const seen = logs();
      let outcome: VaultOutcome;
      try {
        outcome = await requestUpstream(
          new Request("https://answer.test/status/200"),
          // One workerd's `fetch` gives, and no code can make: the constructor takes a status from 200.
          async () => Object.defineProperty(new Response("what follows it"), "status", { value: 103 }),
          credential,
        );
      } finally {
        seen.restore();
      }
      expect(outcome, credential).toEqual({ kind: "unreached" });
      expect(seen.lines.map((line) => JSON.parse(line) as unknown), credential).toEqual([{
        target: "vault-proxy", op: "upstream-request", outcome: "unreached", err_type: "InterimResponse",
      }]);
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

  // A stopped request's caller has gone, and the route with it, so no route
  // sees one (ADR-0082, amended again 2026-12-23). One that did would record
  // it as it records an unknown outcome: a request was made, and its status
  // is not known.
  it("records a request the vault stopped as 0 and writes Shape U's 502", async () => {
    const sp = spyEmitters();
    const res = await call(sp, async () => ({ kind: "stopped" }));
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

