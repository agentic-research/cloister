// Table-driven tests for resolveLeaseGate — the ADR-0053 authority-source
// resolver (cloister-220c9d). Pure over env, so no workerd needed.

import { env as poolEnv } from "cloudflare:test";
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { resolveLeaseGate } from "../../src/routes/lease-gate.ts";
import {
  gateAndVerify,
  ERR_UNAUTHENTICATED,
  ERR_CA_UNAVAILABLE,
  type Asked,
} from "../../src/routes/lease-middleware.ts";
import { LEASE_ALONE, scopeOf } from "../../src/routes/lease-scope.ts";
import { _resetCache } from "../../src/storage/ca-bundle-cache.ts";
import type { Env } from "../../src/types.ts";
import { base64Encode } from "../../src/wire/base64.ts";
import { makeRootKey, signedBundle } from "../helpers/ca-bundle.ts";
import { GOLDEN_POLICY } from "../helpers/signed-request.ts";

/** The most bytes of a body the routes here take. */
const MAX_BYTES = 1024;

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

// Only the three fields resolveLeaseGate reads matter; cast the partial.
function env(partial: Partial<Env>): Env {
  return partial as Env;
}

describe("resolveLeaseGate (ADR-0053)", () => {
  const cases: Array<{ name: string; env: Partial<Env>; mode: "off" | "enforce" }> = [
    { name: "rule 1: dev + DEV_CA_MASTER → enforce (static dev bundle)",
      env: { CLOISTER_MODE: "dev", DEV_CA_MASTER: "k" }, mode: "enforce" },
    { name: "rule 2: dev + INTERLACE_ROOT_PUBKEY → enforce (local notme)",
      env: { CLOISTER_MODE: "dev", INTERLACE_ROOT_PUBKEY: "k" }, mode: "enforce" },
    { name: "rule 3: dev + no authority → off (the ONLY off)",
      env: { CLOISTER_MODE: "dev" }, mode: "off" },
    { name: "rule 3: dev + EMPTY anchor → off (empty == unset)",
      env: { CLOISTER_MODE: "dev", INTERLACE_ROOT_PUBKEY: "" }, mode: "off" },
    // workerd binds null when the gateway's host declares the value and its
    // process lacks the variable (ADR-0090 §5): unset, as empty is.
    { name: "rule 3: dev + NULL anchor → off (null == unset)",
      env: { CLOISTER_MODE: "dev", INTERLACE_ROOT_PUBKEY: null }, mode: "off" },
    { name: "rule 4: prod + INTERLACE_ROOT_PUBKEY → enforce",
      env: { INTERLACE_ROOT_PUBKEY: "k" }, mode: "enforce" },
    { name: "rule 5: prod + no authority → enforce (fail-closed, NOT silent-off)",
      env: {}, mode: "enforce" },
    { name: "rule 5: prod + EMPTY anchor → enforce (THE empty-value fix)",
      env: { INTERLACE_ROOT_PUBKEY: "" }, mode: "enforce" },
    { name: "rule 5: prod + NULL anchor → enforce (null == unset)",
      env: { INTERLACE_ROOT_PUBKEY: null }, mode: "enforce" },
    { name: "rule 6: prod + DEV_CA_MASTER only → enforce (devCaBundle ignores it)",
      env: { DEV_CA_MASTER: "k" }, mode: "enforce" },
    { name: "CLOISTER_MODE=prod is not dev → enforce",
      env: { CLOISTER_MODE: "prod" }, mode: "enforce" },
    { name: "CLOISTER_MODE=staging is not dev → enforce",
      env: { CLOISTER_MODE: "staging", INTERLACE_ROOT_PUBKEY: "" }, mode: "enforce" },
  ];

  for (const c of cases) {
    it(c.name, () => {
      expect(resolveLeaseGate(env(c.env)).mode).toBe(c.mode);
    });
  }

  it("the empty-value footgun is closed: an empty anchor is 'off' ONLY under CLOISTER_MODE=dev", () => {
    // Prod (no CLOISTER_MODE=dev) with an empty/absent anchor must enforce —
    // this is the exact case that used to silently serve unauthenticated.
    expect(resolveLeaseGate(env({ INTERLACE_ROOT_PUBKEY: "" })).mode).toBe("enforce");
    expect(resolveLeaseGate(env({})).mode).toBe("enforce");
    // The same emptiness is a deliberate dev opt-out only when dev is explicit.
    expect(resolveLeaseGate(env({ CLOISTER_MODE: "dev", INTERLACE_ROOT_PUBKEY: "" })).mode).toBe("off");
  });
});

// gateAndVerify — the flow middleware. The pre-verify branches (off / deny /
// fail-closed) need no crypto; the enforce→verify path is covered end-to-end by
// the route integration tests (mcp-auth, vault-proxy-dev-mode, oci, disclosure).
describe("gateAndVerify (ADR-0053 flow)", () => {
  const PING: Asked = { method: "ping", need: LEASE_ALONE };
  const asking = (headers: Record<string, string> = {}) => ({
    req: new Request("http://x/mcp", { method: "POST", body: "{}", headers }),
    maxBytes: MAX_BYTES, policy: GOLDEN_POLICY, asks: PING,
  });
  afterEach(() => vi.restoreAllMocks());

  it("dev opt-out (no authority), default → { off } (pass-through routes proceed)", async () => {
    const v = await gateAndVerify(env({ CLOISTER_MODE: "dev" }), 0, asking());
    expect(v).toEqual({ kind: "off", body: utf8("{}"), asked: PING });
  });

  // A route is handed the body, and what it asks, the same way whether or not
  // a lease was checked.
  it("dev opt-out (no authority): a route that reads what a body asks is given it, may answer it, and is given none over its bound", async () => {
    const dev = env({ CLOISTER_MODE: "dev" });
    const { req: _, asks: __, ...route } = asking();
    const read = vi.fn((body: Uint8Array): Asked | Response => body.byteLength > 2 ? new Response("no") : PING);
    const sending = (body: string) => gateAndVerify(dev, 0, { ...route, read, req: new Request("http://x/mcp", { method: "POST", body }) });

    expect(await sending("{}")).toEqual({ kind: "off", body: utf8("{}"), asked: PING });
    expect(await sending("[1]")).toMatchObject({ kind: "answered" });
    expect(read).toHaveBeenCalledTimes(2);
    expect(await sending("a".repeat(MAX_BYTES + 1))).toEqual({ kind: "tooLarge" });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("dev opt-out (no authority) + denyWhenOff → reject ERR_UNAUTHENTICATED (vault denies)", async () => {
    const v = await gateAndVerify(env({ CLOISTER_MODE: "dev" }), 0, asking(), { denyWhenOff: true });
    expect(v.kind).toBe("reject");
    if (v.kind === "reject") expect(v.code).toBe(ERR_UNAUTHENTICATED);
  });

  // An off gate is told who asks by nothing but what a browser writes: a web
  // page's request is one with no lease unless the operator names the page
  // (ADR-0053, amended 2026-12-26). What an entry names is held in
  // test/routes/web-page.test.ts.
  it("dev opt-out (no authority): a web page passes where the operator names its origin, and is refused as a caller with no lease where not", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const page = () => asking({ origin: "https://app.example" });
    for (const [setting, verdict] of [
      [undefined, { kind: "reject", code: ERR_UNAUTHENTICATED, message: "a web page asked, and ALLOWED_ORIGINS does not name its origin", asked: PING }],
      ["https://app.example", { kind: "off", body: utf8("{}"), asked: PING }],
    ] as const) {
      expect(await gateAndVerify(env({ CLOISTER_MODE: "dev", ALLOWED_ORIGINS: setting }), 0, page())).toEqual(verdict);
    }
  });

  it("an enforcing gate asks for a lease alone, whatever page asked", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const setting of [undefined, "https://app.example"]) {
      expect(await gateAndVerify(env({ ALLOWED_ORIGINS: setting }), 0, asking({ origin: "https://app.example" })))
        .toEqual(await gateAndVerify(env({}), 0, asking()));
    }
  });

  it("prod + no authority (rule 5) → reject ERR_CA_UNAVAILABLE (fails closed, never off)", async () => {
    const v = await gateAndVerify(env({}), 0, asking());
    expect(v.kind).toBe("reject");
    if (v.kind === "reject") expect(v.code).toBe(ERR_CA_UNAVAILABLE);
  });
});

// A client that is still sending when it is answered may lose the answer
// (`readPast`, src/wire/bounded-body.ts), and the gate answers most refusals
// before a byte of the body is read.
describe("gateAndVerify reads past what a refused request still sends", () => {
  afterEach(() => vi.restoreAllMocks());

  const AUTHORITY = { CLOISTER_MODE: "dev", DEV_CA_MASTER: base64Encode(new Uint8Array(32)) };
  const REFUSALS: ReadonlyArray<{ what: string; env: Partial<Env>; headers?: Record<string, string>; denyWhenOff?: boolean; maxBytes?: number; kind: "reject" | "tooLarge" }> = [
    { what: "a gate that is off, for a route that must know its caller", env: { CLOISTER_MODE: "dev" }, denyWhenOff: true, kind: "reject" },
    { what: "a web page the operator does not name", env: { CLOISTER_MODE: "dev" }, headers: { origin: "https://page.example" }, kind: "reject" },
    { what: "a body over the bound, the gate off", env: { CLOISTER_MODE: "dev" }, maxBytes: 1, kind: "tooLarge" },
    { what: "a gateway with no authority", env: {}, kind: "reject" },
    { what: "a request with no lease", env: AUTHORITY, kind: "reject" },
  ];

  it.each(REFUSALS)("$what", async ({ env: bindings, headers = {}, denyWhenOff, maxBytes = MAX_BYTES, kind }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pieces = [utf8("a"), utf8("bc"), utf8("def")];
    const recordedAt: number[] = [];
    const body = new ReadableStream({
      type: "bytes",
      pull(controller) {
        recordedAt.push(warn.mock.calls.length);
        const piece = pieces.shift();
        if (piece === undefined) { controller.close(); controller.byobRequest?.respond(0); } else controller.enqueue(piece);
      },
    });
    const verdict = await gateAndVerify(env(bindings), 0, {
      req: new Request("http://x/mcp", { method: "POST", body, headers }),
      maxBytes, policy: GOLDEN_POLICY, asks: { method: "ping", need: LEASE_ALONE },
    }, { denyWhenOff });

    expect(verdict.kind).toBe(kind);
    // To its end, and once the refusal is recorded, so a sender that never
    // ends does not keep it from the log.
    expect(recordedAt).toEqual(new Array(4).fill(kind === "reject" ? 1 : 0));
  });
});

// ADR-0085: every refusal through the one gate is recorded, once, as a
// structured event, and the verdict the caller turns into its response is
// unchanged. The event never carries header material.
describe("gateAndVerify records every refusal (ADR-0085)", () => {
  afterEach(() => vi.restoreAllMocks());

  const recorded = (spy: MockInstance<typeof console.warn>) =>
    spy.mock.calls.map((args) => JSON.parse(String(args[0]))).filter((e) => e.target === "lease_gate");

  it("a deny-when-off refusal is one event naming the route, method, scope and code", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const req = new Request("http://x/vault/proxy/svc/v1?x=1", { method: "POST", body: "{}" });
    const need = scopeOf("vault", ["proxy", "svc"]);
    const v = await gateAndVerify(env({ CLOISTER_MODE: "dev" }), 0, { policy: GOLDEN_POLICY, req, maxBytes: MAX_BYTES, asks: { method: "vaultProxy", need } }, { denyWhenOff: true });
    expect(v.kind).toBe("reject");
    expect(recorded(warn)).toEqual([{
      target: "lease_gate", op: "verify", outcome: "refused",
      code: ERR_UNAUTHENTICATED, reason: "authentication required",
      route: "/vault/proxy/svc/v1", method: "vaultProxy", scope: "vault:proxy:svc",
    }]);
  });

  it("a refusal of a web page names the page", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const req = new Request("http://x/v2/a/manifests/latest", { method: "PUT", body: "{}", headers: { origin: "https://page.example" } });
    await gateAndVerify(env({ CLOISTER_MODE: "dev", ALLOWED_ORIGINS: "app.example" }), 0, { policy: GOLDEN_POLICY, req, maxBytes: MAX_BYTES, asks: { method: "oci:manifest", need: scopeOf("oci", ["write", "a"]) } });
    expect(recorded(warn)).toEqual([{
      target: "lease_gate", op: "verify", outcome: "refused",
      code: ERR_UNAUTHENTICATED, reason: "a web page asked, and ALLOWED_ORIGINS does not name its origin",
      route: "/v2/a/manifests/latest", method: "oci:manifest", scope: "oci:write:a",
      origin: "https://page.example", not_origins: ["app.example"],
    }]);
  });

  it("a request that needs a valid lease alone is recorded with no scope", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const req = new Request("http://x/mcp", { method: "POST", body: "{}" });
    await gateAndVerify(env({ CLOISTER_MODE: "dev" }), 0, { policy: GOLDEN_POLICY, req, maxBytes: MAX_BYTES, asks: { method: "ping", need: LEASE_ALONE } }, { denyWhenOff: true });
    expect(recorded(warn)).toMatchObject([{ route: "/mcp", method: "ping", scope: null }]);
  });

  // Where the body says what is asked, a request refused before its
  // signature over that body verifies has asked for nothing the gate read.
  it("a request whose body says what it asks is recorded without it where it is refused unread", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const req = new Request("http://x/mcp", { method: "POST", body: "{}" });
    const read = vi.fn((): Asked => ({ method: "ping", need: LEASE_ALONE }));
    const v = await gateAndVerify(env({ CLOISTER_MODE: "dev", DEV_CA_MASTER: base64Encode(new Uint8Array(32)) }), 0, { policy: GOLDEN_POLICY, req, maxBytes: MAX_BYTES, read });
    expect(v).toMatchObject({ kind: "reject", asked: undefined });
    expect(recorded(warn)).toEqual([{
      target: "lease_gate", op: "verify", outcome: "refused",
      code: ERR_UNAUTHENTICATED, reason: "lease auth header malformed: missing_required_header Authorization",
      route: "/mcp",
    }]);
    expect(read).not.toHaveBeenCalled();
  });

  it("failing closed for want of a CA bundle is recorded, with the error that says why", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const req = new Request("http://x/mcp", { method: "POST", body: "{}" });
    await gateAndVerify(env({}), 0, { policy: GOLDEN_POLICY, req, maxBytes: MAX_BYTES, asks: { method: "tools/list", need: LEASE_ALONE } });
    const events = recorded(warn);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ code: ERR_CA_UNAVAILABLE, reason: "CA bundle unavailable", scope: null });
    expect(events[0].err).toEqual({
      type: "CaUnavailableError",
      message: "no CA trust anchor: set INTERLACE_ROOT_PUBKEY (prod / notme-in-loop) or CLOISTER_MODE=dev + DEV_CA_MASTER (turnkey dev)",
    });
  });

  it("a dev master that is no Ed25519 public key fails closed for want of a CA bundle, recorded by the setting's name and not its value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const req = new Request("http://x/mcp", { method: "POST", body: "{}" });
    const master = "a".repeat(64);
    await gateAndVerify(env({ CLOISTER_MODE: "dev", DEV_CA_MASTER: master }), 0, { policy: GOLDEN_POLICY, req, maxBytes: MAX_BYTES, asks: { method: "tools/list", need: LEASE_ALONE } });
    const events = recorded(warn);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ code: ERR_CA_UNAVAILABLE, reason: "CA bundle unavailable", scope: null });
    expect(events[0].err).toEqual({
      type: "CaUnavailableError",
      message: "DEV_CA_MASTER is 48 bytes, and an Ed25519 public key is 32",
    });
    expect(JSON.stringify(events[0])).not.toContain(master);
  });

  it("a pinned root that is no Ed25519 public key fails closed for want of a CA bundle, recorded by the setting's name and not its value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const req = new Request("http://x/mcp", { method: "POST", body: "{}" });
    const pinned = "a".repeat(64);
    await gateAndVerify(env({ INTERLACE_ROOT_PUBKEY: pinned }), 0, { policy: GOLDEN_POLICY, req, maxBytes: MAX_BYTES, asks: { method: "tools/list", need: LEASE_ALONE } });
    const events = recorded(warn);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ code: ERR_CA_UNAVAILABLE, reason: "CA bundle unavailable", scope: null });
    expect(events[0].err).toEqual({
      type: "CaUnavailableError",
      message: "INTERLACE_ROOT_PUBKEY is 48 bytes, and an Ed25519 public key is 32",
    });
    expect(JSON.stringify(events[0])).not.toContain(pinned);
  });

  it("a refusal because notme served no bundle is recorded with why the bundle was refused", async () => {
    _resetCache();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const NOTME = { fetch: async () => new Response("", { status: 503 }) };
    const req = new Request("http://x/mcp", { method: "POST", body: "{}" });
    await gateAndVerify(env({ INTERLACE_ROOT_PUBKEY: base64Encode(new Uint8Array(32)), NOTME }), 0, { policy: GOLDEN_POLICY, req, maxBytes: MAX_BYTES, asks: { method: "tools/list", need: LEASE_ALONE } });
    const events = recorded(warn);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ code: ERR_CA_UNAVAILABLE, reason: "CA bundle unavailable", scope: null });
    expect(events[0].err).toEqual({
      type: "CaUnavailableError",
      message: "notme CA bundle unavailable: fetch returned null (notme unreachable / non-200 / bad JSON / shape mismatch)",
    });
  });

  it("a pass-through gate records nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const req = new Request("http://x/mcp", { method: "POST", body: "{}" });
    const v = await gateAndVerify(env({ CLOISTER_MODE: "dev" }), 0, { policy: GOLDEN_POLICY, req, maxBytes: MAX_BYTES, asks: { method: "ping", need: LEASE_ALONE } });
    expect(v.kind).toBe("off");
    expect(recorded(warn)).toEqual([]);
  });

  it("a verifier refusal is recorded with its reason, and none of the request's header bytes", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const req = new Request("http://x/mcp", {
      method: "POST", body: "{}",
      headers: { Authorization: "Signet CERTBYTES", "X-Signet-Sig": "SIGBYTES", "X-Signet-Nonce": "NONCEBYTES", "X-Signet-Ts": "not-a-number" },
    });
    const v = await gateAndVerify(env({ CLOISTER_MODE: "dev", DEV_CA_MASTER: base64Encode(new Uint8Array(32)) }), 0, { policy: GOLDEN_POLICY, req, maxBytes: MAX_BYTES, asks: { method: "tools/list", need: LEASE_ALONE } });
    expect(v.kind).toBe("reject");
    const events = recorded(warn);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ outcome: "refused", route: "/mcp", method: "tools/list", scope: null });
    if (v.kind === "reject") expect(events[0]).toMatchObject({ code: v.code, reason: v.message });
    // The verifier refused, not the CA-bundle step before it.
    expect(events[0].reason).toMatch(/^lease auth header malformed: /);
    for (const material of ["CERTBYTES", "SIGBYTES", "NONCEBYTES"]) expect(JSON.stringify(events[0])).not.toContain(material);
  });
});

// The gate reads notme's bundle with the cluster's ledger (ADR-0007, amended
// 2026-12-23): once the cluster has accepted a bundle from the root, a fetch
// that returns an older one is read as the newer.
describe("gateAndVerify takes no CA bundle older than one the cluster has accepted", () => {
  afterEach(() => {
    _resetCache();
    vi.restoreAllMocks();
  });

  it("serves the newer bundle the cluster accepted when notme serves an older one", async () => {
    _resetCache();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const root = await makeRootKey();
    const nowMs = Date.now();
    const issuedAt = Math.floor(nowMs / 1000);
    let served = await signedBundle(root, { seqno: 2, issuedAt });
    const NOTME = { fetch: async () => Response.json(served) };
    const gateEnv = Object.assign({}, poolEnv, { INTERLACE_ROOT_PUBKEY: root.publicKeyB64, NOTME }) as Env;
    const ask = () =>
      gateAndVerify(gateEnv, nowMs, {
        policy: GOLDEN_POLICY, req: new Request("http://x/mcp", { method: "POST", body: "{}" }),
        maxBytes: MAX_BYTES, asks: { method: "tools/list", need: LEASE_ALONE },
      });

    await ask();
    _resetCache(); // another isolate, which holds nothing
    served = await signedBundle(root, { seqno: 1, issuedAt: issuedAt - 60 });
    await ask();

    const bundleEvents = warn.mock.calls.map((args) => JSON.parse(String(args[0]))).filter((e) => e.target === "ca_bundle");
    expect(bundleEvents).toEqual([
      { target: "ca_bundle", op: "get", outcome: "older_than_accepted", offered_seqno: 1, held_seqno: 2 },
    ]);
  });
});
