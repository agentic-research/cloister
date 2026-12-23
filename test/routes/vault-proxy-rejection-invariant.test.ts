/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The rejection-shape invariant for /vault/proxy/*, made executable
// (cloister-d97415 follow-on; formalizes the "third observation" recorded on
// cloister-1b2961 as prose).
//
// ── Why this file exists ─────────────────────────────────────────────────────
//
// cloister-1b2961 asked why `parseVaultProxyPath` returns a bare `null` for
// both reject kinds instead of a discriminated union. The answer is a security
// property: every rejection on this surface must be indistinguishable, so the
// proxy cannot be used to enumerate which services exist or which credentials
// are stored. That answer lived only in a doc comment and a test header.
//
// This repo's own rule is that an invariant with no rail is a comment. The
// invariant is behavioural, not structural — it is about what the bytes on the
// wire look like — so it is asserted here against the route and the vault
// rather than grepped for in source.
//
// ── What the invariant actually is, precisely ────────────────────────────────
//
// Not "everything returns 404". The route and the vault's Durable Object use
// three statuses for what they refuse, and the distinctions they DO draw are
// the ones a caller is entitled to:
//
//   401  no verified lease                          (caller is unauthenticated)
//   404  service not declared                    ─┐
//   404  peer not in the declaration's allowedSubs │
//   404  no stored credential                      ├ collapsed (the oracle-relevant set)
//   404  peer not in the stored row's allowedSubs  │
//   404  credential stored for another upstream   ─┘
//   429  the service's declared rate, for this caller, spent (with Retry-After)
//
// The load-bearing collapse is the 404 set: "that service does not exist" and
// "it exists and you have no credential for it" MUST be byte-identical, or an
// authenticated peer can enumerate the service table. The route refuses the
// first two itself and the vault the rest, so these tests run through both:
// the route, with the vault's Durable Object behind it, as production composes
// them. threat-model §9.4.b says why; these tests are what keep it true.
//
// The body is constant across ALL rejection statuses too — that is what makes
// adding a discriminated reject kind a regression rather than a feature.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { VaultProxyRoute, type LeaseVerifier } from "../../src/routes/vault-proxy-route.ts";
import { CONSTANT_TIME_ERROR_BODY, parseVaultProxyPath, type VaultProxyService } from "../../src/routes/vault-proxy.ts";
import type { VerifiedLease } from "../../src/routes/lease-middleware.ts";
import type { Env } from "../../src/types.ts";
import { NOT_AFTER } from "../wire/fixtures/cert-chain.ts";

const PEER = `sha256:${"d9".repeat(32)}`;
const BASE = "https://openai.example";

/** A verifier that passes every call as PEER's. */
const verified: LeaseVerifier = async () => {
  const lease: VerifiedLease = {
    peerFp:       PEER,
    scope:        "vault-proxy:openai",
    epoch:        1,
    notAfter:     NOT_AFTER,
    certFp:       "c",
    nonce:        new Uint8Array(16),
    requestCanon: new Uint8Array(),
    certDer:      new Uint8Array(0),
    sig:          new Uint8Array(64),
  };
  return { ok: true, lease };
};

function openai(over: Partial<VaultProxyService> = {}): VaultProxyService {
  return {
    name:               "openai",
    upstreamBaseUrl:    BASE,
    injection:          { kind: "authorizationBearer" },
    defaultAllowedSubs: ["*"],
    rateLimitPerMinute: 0,
    ...over,
  };
}

/**
 * One call through the route, to a vault of its own (`bundleIdName`), which
 * holds what `stored` puts in it. No call here reaches an upstream.
 */
async function refusal(
  bundleIdName: string,
  opts: {
    verifier?: LeaseVerifier;
    service?: VaultProxyService | null;
    stored?: { upstream: string; allowedSubs: string[] };
    calls?: number;
  } = {},
): Promise<Response> {
  if (opts.stored !== undefined) {
    const vault = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName(bundleIdName));
    await vault.putCredential(PEER, "openai", { ...opts.stored, credential: "sk-never-sent" });
  }
  const service = opts.service === undefined ? openai() : opts.service;
  const route = new VaultProxyRoute({
    leaseVerifier: opts.verifier ?? verified,
    services:      (name) => (name === "openai" ? service : null),
    bundleIdName,
  });
  let res: Response | undefined;
  for (let i = 0; i < (opts.calls ?? 1); i++) {
    res = await route.handle(
      new Request("https://gateway.test/vault/proxy/openai/v1/x", { method: "POST", body: "{}" }),
      env as unknown as Env,
    );
  }
  return res!;
}

/**
 * Read a response fully into a comparable shape: status is kept separate so a
 * test can assert "same bytes, different status" precisely.
 */
async function shapeOf(res: Response) {
  return {
    body: await res.text(),
    headers: [...res.headers.entries()]
      .map(([k, v]) => [k.toLowerCase(), v] as const)
      .sort(([a], [b]) => a.localeCompare(b)),
  };
}

describe("the 404 collapse — the oracle-relevant set", () => {
  it("service-not-declared and no-stored-credential are byte-identical", async () => {
    // (a) service not declared at all: the route refuses it.
    const noService = await refusal("rejection-no-service", { service: null });
    // (b) service declared, caller allowed, but no credential stored: the
    //     vault refuses it.
    const noCredential = await refusal("rejection-no-credential");

    expect(noService.status).toBe(404);
    expect(noCredential.status).toBe(404);
    // The whole point: an attacker holding a valid lease learns nothing about
    // which services exist from the difference between these two responses.
    expect(await shapeOf(noService)).toEqual(await shapeOf(noCredential));
  });

  it("and so is every other 404, the route's and the vault's", async () => {
    const reference = await shapeOf(await refusal("rejection-reference", { service: null }));
    const others: Array<[string, Response]> = [
      ["peer not in the declaration's allowedSubs",
        await refusal("rejection-declaration-subs", { service: openai({ defaultAllowedSubs: ["sha256:someone-else"] }) })],
      ["peer not in the stored row's allowedSubs",
        await refusal("rejection-row-subs", { stored: { upstream: BASE, allowedSubs: ["sha256:someone-else"] } })],
      ["credential stored for another upstream",
        await refusal("rejection-other-upstream", { stored: { upstream: "https://other.example", allowedSubs: ["*"] } })],
    ];
    for (const [what, res] of others) {
      expect(res.status, what).toBe(404);
      expect(await shapeOf(res), what).toEqual(reference);
    }
  });
});

describe("the rejection body is constant across every rejection status", () => {
  it("401, 404 and 429 all carry CONSTANT_TIME_ERROR_BODY", async () => {
    const cases: Array<[number, Response]> = [
      [401, await refusal("rejection-401", { verifier: async () => ({ ok: false, status: 401 }) })],
      [404, await refusal("rejection-404")],
      // A rate of one call a minute: the first call is spent on the vault's
      // 404, as any call is, and the second is refused for the rate.
      [429, await refusal("rejection-429", { service: openai({ rateLimitPerMinute: 1 }), calls: 2 })],
    ];
    for (const [status, res] of cases) {
      expect(res.status, `expected ${status}`).toBe(status);
      // A discriminated reject kind would show up here as a differing body.
      expect(await res.text()).toBe(CONSTANT_TIME_ERROR_BODY);
    }
  });
});

describe("parseVaultProxyPath exposes no reject kind", () => {
  // The structural half of the same invariant: the parser must not hand a
  // caller something it could accidentally surface. `null` is the whole API.
  it.each([
    ["/vault/read/openai/secret", "malformed_path (wrong prefix)"],
    ["/vault/proxy/OpenAI/v1/foo", "malformed_service (uppercase)"],
    ["/vault/proxy/", "empty service"],
  ])("%s rejects as bare null — %s", (path) => {
    const got = parseVaultProxyPath(path);
    expect(got).toBeNull();
    // Not `toBeFalsy()`: an object carrying a `kind` would be truthy, and the
    // point is that no such object exists to be leaked.
    expect(typeof got).toBe("object");
  });
});
