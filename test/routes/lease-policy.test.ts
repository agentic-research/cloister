/// <reference types="@cloudflare/vitest-pool-workers/types" />
// The lease check applies the policy the gateway declares (`[gateway.policy]`;
// ADR-0007, amended 2026-12-23). The gateway is built from a declaration as it
// is when it starts (`gatewayHandler`): the shipped declaration's routes, with
// a maximum certificate lifetime of its own. Every route it gates by a lease
// refuses a certificate valid for longer than that maximum, at a time inside
// the certificate's window, and lets one valid for exactly that maximum past
// the lifetime check, so each route applies the declared value itself. The
// two requests to a route differ only in their certificate's window, which
// nothing before the lease check reads, so the refusal of the one shows the
// other reaches the check too.

import { env, createExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import declaration from "../../gateway/gateway.json";
import { gatewayHandler } from "../../src/gateway.ts";
import type { Env } from "../../src/types.ts";
import { ERR_UNAUTHENTICATED } from "../../src/routes/lease-middleware.ts";
import { _resetPreAuthBuckets } from "../../src/routes/pre-auth-budget.ts";
import { _resetCache } from "../../src/storage/ca-bundle-cache.ts";
import { testAuthority, windowAt } from "../helpers/lease-cert.ts";
import { signedMcpRequest, signedRequest } from "../helpers/signed-request.ts";

const MAX = 600;
const BASE = "https://localhost";
const PEER_FP = `sha256:${"ab".repeat(32)}`;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A lease-gated route of the shipped declaration, and a request to it a certificate of scope "*" is enough for. */
interface GatedRoute {
  /** The route's kind, as the declaration names it. */
  readonly kind: string;
  /** The path the request names, which the refusal log records. */
  readonly path: string;
  /**
   * What the refusal log names the request by, and what the request needs of
   * a lease, as the log writes it (SCOPES.md §2), where the request's path
   * says both. A certificate is refused before the body is read.
   */
  readonly asked: { readonly method: string; readonly scope: string } | Record<string, never>;
  request(certB64: string, tsMs: number): Promise<Request>;
}

const ROUTES: readonly GatedRoute[] = [
  {
    kind: "mcp", path: "/mcp", asked: {},
    request: async (certB64, tsMs) =>
      (await signedMcpRequest({ method: "ping", url: `${BASE}/mcp`, tsMs, certB64 })).request,
  },
  {
    kind: "disclosure", path: `/interlace/peers/${PEER_FP}`,
    asked: { method: "disclosure", scope: `disclosure:sha256%3A${"ab".repeat(32)}` },
    request: async (certB64, tsMs) => (await signedRequest({
      method: "GET", url: `${BASE}/interlace/peers/${PEER_FP}`, body: new Uint8Array(0), tsMs, certB64,
    })).request,
  },
  {
    kind: "ociRegistry", path: "/v2/lease-policy/probe/blobs/uploads/",
    asked: { method: "oci-write", scope: "oci:write:lease-policy/probe" },
    request: async (certB64, tsMs) => (await signedRequest({
      url: `${BASE}/v2/lease-policy/probe/blobs/uploads/`, body: new Uint8Array(0), tsMs, certB64,
    })).request,
  },
  {
    kind: "vaultProxy", path: "/vault/proxy/anthropic/v1/messages",
    asked: { method: "vaultProxy", scope: "vault:proxy:anthropic" },
    request: async (certB64, tsMs) => (await signedRequest({
      url: `${BASE}/vault/proxy/anthropic/v1/messages`, body: utf8("{}"), tsMs, certB64,
    })).request,
  },
  {
    kind: "wellKnownIdentityBridge", path: "/oauth/token", asked: {},
    request: async (certB64, tsMs) => (await signedRequest({
      url: `${BASE}/oauth/token`,
      body: utf8("grant_type=client_credentials&scope=tool%3Abead_create%3A%2A"),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      tsMs, certB64,
    })).request,
  },
];

/** The lease gate's refusals among the lines the gateway logged. */
function gateRefusals(warn: MockInstance): Array<Record<string, unknown>> {
  return warn.mock.calls
    .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    .filter((entry) => entry.target === "lease_gate" && entry.outcome === "refused");
}

describe("every lease-gated route applies the declared maximum certificate lifetime", () => {
  const gateway = gatewayHandler({ ...declaration, policy: { maxCertLifetimeSeconds: MAX } });
  let warn: MockInstance;

  beforeEach(() => {
    _resetCache();
    _resetPreAuthBuckets();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => { warn.mockRestore(); });

  it("the shipped declaration gates each of these routes", () => {
    const kinds = declaration.routes.map((route) => Object.keys(route.kind)[0]);
    for (const route of ROUTES) expect(kinds).toContain(route.kind);
  });

  async function answered(route: GatedRoute, lifetimeSeconds: number): Promise<Response> {
    const authority = await testAuthority();
    const bundle = await authority.caBundle();
    const nowMs = Date.now();
    const certB64 = await authority.mint({ scope: "*" }, windowAt(nowMs, lifetimeSeconds));
    // The gateway's identity is the operator's to give: the shipped
    // declaration names no actor fingerprint, and the identity bridge serves
    // only for one (`resolveActorFingerprint`).
    const gatewayEnv = Object.assign({}, env, {
      INTERLACE_ACTOR_FP: `sha256:${"cd".repeat(32)}`,
      INTERLACE_ROOT_PUBKEY: authority.masterPubkeyB64Std,
      NOTME: { fetch: async () => Response.json(bundle) } as unknown as Env["NOTME"],
      NOTME_JWT: undefined,
    }) as Env;
    return gateway.fetch!(await route.request(certB64, nowMs) as Request<unknown, IncomingRequestCfProperties>,
      gatewayEnv, createExecutionContext());
  }

  it.each(ROUTES.map((route) => [route.kind, route] as const))(
    "%s refuses a certificate valid for a second longer than the maximum",
    async (_kind, route) => {
      const res = await answered(route, MAX + 1);
      await res.arrayBuffer();
      expect(gateRefusals(warn)).toEqual([{
        target:  "lease_gate",
        op:      "verify",
        outcome: "refused",
        code:    ERR_UNAUTHENTICATED,
        reason:  `cert lifetime ${MAX + 1}s exceeds the gateway's maximum (${MAX}s)`,
        route:   route.path,
        ...route.asked,
      }]);
    },
  );

  it.each(ROUTES.map((route) => [route.kind, route] as const))(
    "%s lets a certificate valid for the maximum past the lease check",
    async (_kind, route) => {
      const res = await answered(route, MAX);
      await res.arrayBuffer();
      expect(gateRefusals(warn)).toEqual([]);
    },
  );
});
