/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// ADR-0042 dev-mode proof. Drives the REAL `defaultLeaseVerifier` (no injected
// verifier) through `VaultProxyRoute` with `CLOISTER_MODE=dev`: the static dev
// CA bundle (built from DEV_CA_MASTER) replaces the notme fetch, and the
// service the run's harness uses admits the run's peer — but the full
// cert-chain + Ed25519 + scope + replay pipeline still runs. A dev-signed
// request is accepted, and the vault's Durable Object injects the credential
// it reads from the binding the service names, where a run in custody gives
// its key; the same request with dev mode OFF is refused 503 (safe-closed, no
// notme, no anchor). This proves the dev seams relax only the trust-anchor SOURCE,
// never per-request verification.
//
// The identity is one a run's authority issued (cli/lib/harness/dev-authority.mjs,
// the one `cloister run` makes), and DEV_CA_MASTER and DEV_CA_EPOCH are what a
// run gives its gateway for it (`runVariables`, cli/lib/harness/launch.mjs), so
// the gateway's real pipeline is shown to admit the certificate a run issues.

import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RUN_EPOCH, devAuthority, type DevAuthority } from "../../cli/lib/harness/dev-authority.mjs";
import {
  DEFAULT_BUNDLE_ID_NAME,
  VaultProxyRoute,
  applyDevRun,
  gatedLeaseVerifier,
} from "../../src/routes/vault-proxy-route.ts";
import { instantiate } from "../../src/manifest/runtime.ts";
import { Router } from "../../src/router.ts";
import { devCaBundle } from "../../src/storage/ca-bundle-source.ts";
import type { CredentialStore } from "../../src/routes/vault-proxy-credential-store.ts";
import {
  passthroughToUpstream,
  type ProxyCallReceipt,
  type ReceiptEmitter,
  type UpstreamFetcher,
  type VaultProxyService,
} from "../../src/routes/vault-proxy.ts";
import { hexEncode } from "../../src/wire/hex.ts";
import type { Env } from "../../src/types.ts";
import { declared } from "../helpers/declared.ts";
import { answer, refusal } from "../helpers/vault-outcome.ts";
import { signLease, type EphemeralIdentity } from "../../src/harness-shim/lease-signer.ts";
import { GOLDEN_POLICY } from "../helpers/signed-request.ts";

/** A run's authority, and the identity of a certificate it issued: made once, before the tests. */
let run: { authority: DevAuthority; identity: EphemeralIdentity };
beforeAll(async () => {
  const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null });
  const issued = await authority.issue();
  run = {
    authority,
    identity: {
      certB64:     issued.certDerB64Url,
      privSeedB64: issued.ephemeralPrivSeedB64Url,
      pubKeyB64:   issued.ephemeralPubB64Url,
    },
  };
});
const CLOISTER_URL = "https://cloister.test/vault/proxy/anthropic/v1/messages";
const VAULTED_KEY = "sk-ant-dev-secret";
/** The binding the service names, which a run in custody gives the gateway its key under (`runVariables`). */
const KEY_BINDING = "ANTHROPIC_API_KEY";

// The certificate is valid from the second it was issued for five minutes,
// so the dev verifier's live clock passes the window and skew checks.
function devEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...(env as unknown as Env),
    CLOISTER_MODE:    "dev",
    DEV_CA_MASTER:    run.authority.masterPubB64Std,
    DEV_CA_EPOCH:     String(RUN_EPOCH),
    DEV_RUN_SERVICE:  "anthropic",
    DEV_RUN_PEER:     run.authority.peerFp,
    DEV_RUN_MODE:     "custody",
    INTERLACE_ROOT_PUBKEY: "",
    ...overrides,
  };
}

// anthropic service with defaultAllowedSubs = [] (deny-all) — the run must
// admit its peer for the request to pass.
function anthropicService(): VaultProxyService {
  return {
    name:               "anthropic",
    upstreamBaseUrl:    "https://api.anthropic.com",
    injection:          { kind: "headerNamed", name: "x-api-key" },
    defaultAllowedSubs: [],
    rateLimitPerMinute: 0,
    credentialBinding:  KEY_BINDING,
  };
}

/** Gives the vault's Durable Object the key as a run gives its gateway one: as the binding the service names. */
async function giveKey(bundleIdName: string): Promise<void> {
  await runInDurableObject(env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName(bundleIdName)), (inst) => {
    const vault = inst as unknown as { env: Env };
    vault.env = Object.assign(Object.create(vault.env) as Env, { [KEY_BINDING]: VAULTED_KEY });
  });
}

/**
 * The route, with the vault's Durable Object given the key. No leaseVerifier
 * → the REAL defaultLeaseVerifier runs.
 */
async function custodyRoute(bundleIdName: string): Promise<VaultProxyRoute> {
  await giveKey(bundleIdName);
  return new VaultProxyRoute({
    leaseVerifier: gatedLeaseVerifier(GOLDEN_POLICY), services: (name) => (name === "anthropic" ? anthropicService() : null),
    bundleIdName,
  });
}

/** A vault that records whether a call reached it, and answers none. */
function watchedVault(): { store: CredentialStore; asked: () => number } {
  let asked = 0;
  return {
    store: { forward: async () => { asked += 1; return { kind: "unknown" }; } },
    asked: () => asked,
  };
}

beforeEach(async () => {
  const stub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
  await runInDurableObject(stub, async (_: unknown, state: { storage: { sql: { exec: (q: string) => void } } }) => {
    state.storage.sql.exec("DELETE FROM seen_nonces");
    state.storage.sql.exec("DELETE FROM peer_lease_counters");
  });
});

describe("vault proxy — CLOISTER_MODE=dev (ADR-0042)", () => {
  it("dev-signed request passes the REAL gate via the static dev bundle (no notme); key injected", async () => {
    const body = new TextEncoder().encode(JSON.stringify({ model: "claude-sonnet-5", messages: [] }));
    const { headers } = await signLease({ method: "POST", url: CLOISTER_URL, body, identity: run.identity });

    const req = new Request(CLOISTER_URL, { method: "POST", headers: new Headers(Object.entries(headers)), body });
    const res = await (await custodyRoute("dev-mode-custody")).handle(req, devEnv());

    expect(res.status).toBe(200);
    // The tests' network echoes what the upstream received (vitest.config.ts).
    const echoed = await res.json() as { headers: Array<[string, string]> };
    expect(new Headers(echoed.headers).get("x-api-key")).toBe(VAULTED_KEY); // vaulted key injected; harness sent none
  });

  it("dev mode OFF → same request fails closed (ADR-0053 rule 5: 503, safe-closed, no notme, no anchor)", async () => {
    const body = new TextEncoder().encode(JSON.stringify({ model: "claude-sonnet-5", messages: [] }));
    const { headers } = await signLease({ method: "POST", url: CLOISTER_URL, body, identity: run.identity });

    const vault = watchedVault();
    const route = new VaultProxyRoute({
      leaseVerifier: gatedLeaseVerifier(GOLDEN_POLICY), credentials: vault.store,
      services: (name) => (name === "anthropic" ? anthropicService() : null),
    });

    const req = new Request(CLOISTER_URL, { method: "POST", headers: new Headers(Object.entries(headers)), body });
    // ADR-0053: dev mode off (CLOISTER_MODE="") + no pinned anchor → the gate
    // ENFORCES (rule 5, not a silent off) and resolveCABundle fails closed (no
    // notme, no anchor) → 503. Still safe-closed: the vault is never asked.
    const res = await route.handle(req, devEnv({ CLOISTER_MODE: "" }));

    expect(res.status).toBe(503);
    expect(vault.asked()).toBe(0);
  });
});

// The lease signs the body's bytes as sent (interlace-spec 0.1.0 §3.2). The
// request the vault forwards is made from the bytes the lease verified, and
// its receipt counts them (credential-isolation/v1 `requestSizeBytes`), on
// each path a call takes to an upstream. Each makes its request on the test
// worker's network, whose echo answers with the bytes it received
// (`bodyHex`, vitest.config.ts), and the vault returns the answer as the
// upstream wrote it.
describe("vault proxy — the body's bytes", () => {
  // A gzip header, a byte order mark, and bytes no UTF-8 reads.
  const BYTES = new Uint8Array([0x1F, 0x8B, 0x08, 0x00, 0xEF, 0xBB, 0xBF, 0xFF, 0xFE, 0x80, 0x00]);
  const services = (name: string) => (name === "anthropic" ? anthropicService() : null);
  const PATHS: Array<[name: string, overrides: Partial<Env>, route: (receipts: ReceiptEmitter) => Promise<VaultProxyRoute>]> = [
    ["the vault's Durable Object", {}, async (receipts) => {
      await giveKey(DEFAULT_BUNDLE_ID_NAME);
      return new VaultProxyRoute({ leaseVerifier: gatedLeaseVerifier(GOLDEN_POLICY), services, receipts });
    }],
    ["an audit passthrough", { DEV_RUN_MODE: "audit" }, async (receipts) =>
      new VaultProxyRoute({ leaseVerifier: gatedLeaseVerifier(GOLDEN_POLICY), services, receipts })],
  ];

  /** Call through one path with a lease over BYTES; what the upstream received, in hex, and the receipts. */
  async function sent(
    [, overrides, routed]: (typeof PATHS)[number],
    body: () => BodyInit,
  ): Promise<{ request: Request; status: number; receivedHex: string; receipts: ProxyCallReceipt[] }> {
    const { headers } = await signLease({ method: "POST", url: CLOISTER_URL, body: BYTES, identity: run.identity });
    const receipts: ProxyCallReceipt[] = [];
    const route = await routed({ emit: (r) => { receipts.push(r); } });
    const request = new Request(CLOISTER_URL, {
      method: "POST", headers: new Headers(Object.entries(headers)), body: body(),
    });
    const res = await route.handle(request, devEnv(overrides));
    const { bodyHex } = await res.json() as { bodyHex: string };
    return { request, status: res.status, receivedHex: bodyHex, receipts };
  }

  for (const path of PATHS) {
    it(`${path[0]}: forwards a body that is not UTF-8 as the caller signed it, and counts its bytes`, async () => {
      const { status, receivedHex, receipts } = await sent(path, () => BYTES);
      expect(status).toBe(200);
      expect(receivedHex).toBe(hexEncode(BYTES));
      expect(receipts.map((r) => r.requestSizeBytes)).toEqual([BYTES.length]);
    });

    it(`${path[0]}: counts the bytes of a body sent with no Content-Length`, async () => {
      const stream = () => new ReadableStream({
        type: "bytes",
        start(controller) {
          controller.enqueue(BYTES.slice(0, 5));
          controller.enqueue(BYTES.slice(5));
          controller.close();
        },
      });
      const { request, status, receivedHex, receipts } = await sent(path, stream);
      expect(request.headers.get("content-length")).toBeNull();
      expect(status).toBe(200);
      expect(receivedHex).toBe(hexEncode(BYTES));
      expect(receipts.map((r) => r.requestSizeBytes)).toEqual([BYTES.length]);
    });
  }
});

describe("dev-mode seams are pure + gated (ADR-0042)", () => {
  it("devCaBundle: null outside dev mode, static bundle in dev", () => {
    expect(devCaBundle(devEnv({ CLOISTER_MODE: "prod" }))).toBeNull();
    expect(devCaBundle({ ...devEnv(), DEV_CA_MASTER: "" } as Env)).toBeNull();
    const b = devCaBundle(devEnv());
    expect(b?.keys.active).toBe(run.authority.masterPubB64Std);
    expect(b?.epoch).toBe(RUN_EPOCH);
  });

  it("applyDevRun: the service the run's harness uses admits the run's peer, and in audit sends the harness's own credential on", () => {
    const cfg = anthropicService(); // headerNamed x-api-key, which admits nobody
    const peer = run.authority.peerFp;
    const admitting = { ...cfg, defaultAllowedSubs: [peer] };
    for (const over of [{}, { DEV_RUN_MODE: "" }]) expect(applyDevRun(cfg, devEnv(over))).toEqual(admitting);
    expect(applyDevRun(cfg, devEnv({ DEV_RUN_MODE: "audit" }))).toEqual({ ...admitting, injection: { kind: "passthrough" } });
    expect(applyDevRun({ ...cfg, defaultAllowedSubs: ["another"] }, devEnv())?.defaultAllowedSubs).toEqual(["another", peer]);
  });

  it("applyDevRun: every other service, and every one where no run gives a peer or dev mode is off, is as it is declared", () => {
    const cfg = anthropicService();
    const declaredAs: Array<[cfg: VaultProxyService | null, over: Partial<Env>]> = [
      [{ ...cfg, name: "openai" }, {}], [cfg, { CLOISTER_MODE: "prod" }], [cfg, { DEV_RUN_PEER: "" }], [cfg, { DEV_RUN_SERVICE: "" }], [null, {}],
    ];
    for (const [service, over] of declaredAs) expect(applyDevRun(service, devEnv({ DEV_RUN_MODE: "audit", ...over }))).toBe(service);
  });
});

describe("a run's gateway whose backend names a vault service (ADR-0092)", () => {
  it("asks the backend's server with the credential the service names, and does not admit the run's peer to that service", async () => {
    // The server asks for its token (`MCP_HOST`, vitest.config.ts), which the
    // service names, as `.env.local` gives it to a run's gateway.
    const router = new Router(instantiate(declared({
      vaultProxyServices: [{
        name: "tickets", upstreamBaseUrl: "https://mcp.test/a-run/mcp", injection: { authorizationBearer: null }, credentialBinding: "MCP_SERVER_TOKEN",
      }],
      routes: [
        { path: "/mcp", kind: { mcp: { backends: [{ name: "tickets", handlesPrefix: "tickets_", kind: { mcpProxy: {
          vaultService: "tickets", protocolMode: "next", dynamicTools: true, stripPrefix: "tickets_",
        } } }] } } },
        { path: "/vault/proxy", kind: { vaultProxy: { bundleIdName: "" } } },
      ],
    })));
    const body = new TextEncoder().encode(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "tickets_echo", arguments: { of: "a run" }, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
    }));
    const answered = async (path: string) => {
      const url = `https://localhost${path}`;
      const { headers } = await signLease({ method: "POST", url, body, identity: run.identity });
      const ctx = createExecutionContext();
      const request = new Request(url, { method: "POST", headers: new Headers([...Object.entries(headers), ["content-type", "application/json"], ["mcp-protocol-version", "2026-07-28"]]), body });
      const response = await router.handle(request, devEnv(), ctx);
      const text = await response.text();
      await waitOnExecutionContext(ctx);
      return { status: response.status, text };
    };
    const called = await answered("/mcp");
    expect(called.status).toBe(200);
    const { result } = JSON.parse(called.text) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(result.content[0]!.text)).toEqual({ of: "a run" });
    expect((await answered("/vault/proxy/tickets")).status).toBe(404);
  });
});

describe("vault proxy — audit passthrough (ADR-0040 amendment)", () => {
  it("forwards the harness's own auth + anthropic-beta, injects nothing, needs no credential, hides the lease", async () => {
    const body = new TextEncoder().encode(JSON.stringify({ model: "claude-sonnet-5", messages: [] }));
    const { headers } = await signLease({ method: "POST", url: CLOISTER_URL, body, identity: run.identity });
    const HARNESS_OAUTH = "Bearer max-oauth-token-xyz";

    let seen: Record<string, string | null> = {};
    const upstream: UpstreamFetcher = {
      fetch: async (r) => {
        seen = {
          auth:        r.headers.get("authorization"),
          beta:        r.headers.get("anthropic-beta"),
          xApiKey:     r.headers.get("x-api-key"),
          signetSig:   r.headers.get("x-signet-sig"),
          harnessAuth: r.headers.get("x-harness-authorization"),
        };
        return new Response("data: ok\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    };

    // No vault bound: a passthrough needs none.
    const route = new VaultProxyRoute({
      leaseVerifier: gatedLeaseVerifier(GOLDEN_POLICY), services: (n) => (n === "anthropic" ? anthropicService() : null),
      upstream,
    });

    const h = new Headers(Object.entries(headers));
    h.set("x-harness-authorization", HARNESS_OAUTH); // shim side-channels the harness's OAuth
    h.set("anthropic-beta", "oauth-2024-01");
    const req = new Request(CLOISTER_URL, { method: "POST", headers: h, body });

    const res = await route.handle(req, devEnv({ DEV_RUN_MODE: "audit", VAULT_STORE: undefined }) as unknown as Env);

    expect(res.status).toBe(200);
    expect(seen.auth).toBe(HARNESS_OAUTH);     // harness's own auth restored upstream
    expect(seen.beta).toBe("oauth-2024-01");   // preserved
    expect(seen.xApiKey).toBeNull();           // nothing injected — audit, not custody
    expect(seen.signetSig).toBeNull();         // lease headers NOT leaked upstream
    expect(seen.harnessAuth).toBeNull();       // side-channel consumed
  });

  // The passthrough once wrote the upstream's URL itself and left the query
  // out, so `/v1/messages?beta=true` reached the upstream as `/v1/messages`:
  // another request than the one the harness made, and the one the receipt
  // says was forwarded. It is written by `upstreamUrl` now, as the custody
  // path's is (ADR-0082, amended 2026-12-20).
  it("sends the upstream the path and the query the caller sent", async () => {
    const cases: Array<[sent: string, upstream: string]> = [
      ["/v1/messages?beta=true", "https://api.anthropic.com/v1/messages?beta=true"],
      ["/v1/messages?a=1&a=2&b=%2F%3F%23&c", "https://api.anthropic.com/v1/messages?a=1&a=2&b=%2F%3F%23&c"],
      ["/v1/messages", "https://api.anthropic.com/v1/messages"],
      ["/v1/models/x%2Fy?limit=5", "https://api.anthropic.com/v1/models/x%2Fy?limit=5"],
    ];
    for (const [sent, expected] of cases) {
      const url = `https://cloister.test/vault/proxy/anthropic${sent}`;
      const body = new TextEncoder().encode(JSON.stringify({ model: "claude-sonnet-5", messages: [] }));
      const { headers } = await signLease({ method: "POST", url, body, identity: run.identity });

      const requested: string[] = [];
      const upstream: UpstreamFetcher = {
        fetch: async (r) => { requested.push(r.url); return new Response("ok", { status: 200 }); },
      };
      const route = new VaultProxyRoute({
        leaseVerifier: gatedLeaseVerifier(GOLDEN_POLICY), services: (n) => (n === "anthropic" ? anthropicService() : null),
        upstream,
      });

      const res = await route.handle(
        new Request(url, { method: "POST", headers: new Headers(Object.entries(headers)), body }),
        devEnv({ DEV_RUN_MODE: "audit", VAULT_STORE: undefined }) as unknown as Env,
      );

      expect(res.status, sent).toBe(200);
      expect(requested, sent).toEqual([expected]);
    }
  });

  // What a caller chooses is the path and the query, never the host: every
  // request the passthrough makes is to the declared base's origin, whatever
  // the caller's path. The route parses the path from the request's URL, so
  // these are the paths a caller can make it hold. Each is given with the
  // request it becomes, or null where the URL as a parser reads it names no
  // service and nothing is requested.
  it("requests the declared upstream's origin, whatever path the caller sends", async () => {
    const hostile: Array<[sent: string, upstream: string | null]> = [
      ["/@evil.example/x", "https://api.anthropic.com/@evil.example/x"],
      ["//evil.example/x", "https://api.anthropic.com//evil.example/x"],
      // A parser folds `..` into the segment before it, the service's name.
      ["/..//evil.example", null],
      // It reads a backslash as a slash in an https:// URL.
      ["/\\\\evil.example/x", "https://api.anthropic.com///evil.example/x"],
      ["/https://evil.example/x", "https://api.anthropic.com/https://evil.example/x"],
      ["/x?next=https://evil.example/", "https://api.anthropic.com/x?next=https://evil.example/"],
      ["/.evil.example", "https://api.anthropic.com/.evil.example"],
      ["/:8443/x", "https://api.anthropic.com/:8443/x"],
    ];
    for (const [sent, expected] of hostile) {
      const url = `https://cloister.test/vault/proxy/anthropic${sent}`;
      // The URL the server observes is the one a URL parser writes, and it is
      // what the lease signs.
      const observed = new Request(url).url;
      const { headers } = await signLease({ method: "GET", url: observed, body: new Uint8Array(0), identity: run.identity });

      const requested: string[] = [];
      const upstream: UpstreamFetcher = {
        fetch: async (r) => { requested.push(r.url); return new Response("ok", { status: 200 }); },
      };
      const route = new VaultProxyRoute({
        leaseVerifier: gatedLeaseVerifier(GOLDEN_POLICY), services: (n) => (n === "anthropic" ? anthropicService() : null),
        upstream,
      });

      const res = await route.handle(
        new Request(url, { method: "GET", headers: new Headers(Object.entries(headers)) }),
        devEnv({ DEV_RUN_MODE: "audit", VAULT_STORE: undefined }) as unknown as Env,
      );

      if (expected === null) {
        expect(res.status, sent).toBe(404);
        expect(requested, sent).toEqual([]);
        continue;
      }
      expect(res.status, sent).toBe(200);
      expect(requested, sent).toEqual([expected]);
      expect(new URL(requested[0]!).origin, sent).toBe("https://api.anthropic.com");
    }
  });

  it("refuses a path that does not begin with /, and requests nothing", async () => {
    let called = false;
    const upstream: UpstreamFetcher = {
      fetch: async () => { called = true; return new Response("no", { status: 200 }); },
    };
    const cfg: VaultProxyService = { ...anthropicService(), injection: { kind: "passthrough" } };
    for (const path of ["@evil.example/x", ".evil.example", ":8443/x", "evil.example"]) {
      const res = refusal(await passthroughToUpstream(
        cfg,
        path,
        new Request("https://cloister.test/vault/proxy/anthropic/x"),
        upstream,
        "sha256:dev-mode-caller",
      ));
      expect(res.status, path).toBe(400);
      expect(await res.json(), path).toEqual({
        error:  "bad_request",
        reason: "the upstream path is neither empty nor begins with /",
      });
    }
    expect(called).toBe(false);
  });

  // A declared base may have a path of its own, and a request is made at the
  // base or beneath it. The route's parse of the request resolves a `..`
  // before a path reaches the passthrough, so this calls it as no route can:
  // `upstreamUrl` asks a URL parser where the URL is, and the passthrough
  // answers its refusal.
  it("refuses a path that climbs out of the declared base, and requests nothing", async () => {
    const requested: string[] = [];
    const upstream: UpstreamFetcher = {
      fetch: async (req) => { requested.push(req.url); return new Response("ok", { status: 200 }); },
    };
    const cfg: VaultProxyService = {
      ...anthropicService(),
      upstreamBaseUrl: "https://api.anthropic.com/v1",
      injection:       { kind: "passthrough" },
    };
    const call = (path: string) => passthroughToUpstream(
      cfg,
      path,
      new Request("https://cloister.test/vault/proxy/anthropic/x"),
      upstream,
      "sha256:dev-mode-caller",
    );
    for (const path of ["/../admin", "/%2e%2e/admin", "/x/../../admin"]) {
      const res = refusal(await call(path));
      expect(res.status, path).toBe(400);
      expect(await res.json(), path).toEqual({ error: "bad_request", reason: "the upstream path leaves the declared base" });
    }
    expect(requested).toEqual([]);
    // Beneath the base, the request is made.
    expect(answer(await call("/messages")).status).toBe(200);
    expect(requested).toEqual(["https://api.anthropic.com/v1/messages"]);
  });
});
