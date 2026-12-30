/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Gap-2 proof (cloister-caab2d / ADR-0040 named risk).
//
// Most of the vault-proxy suite stubs the lease verifier (`admitsAs`,
// `helpers/vault-caller.ts`). This file drives the REAL `verifyAndUpsertLease` pipeline
// through `VaultProxyRoute` — real cert-chain verify, real Web Crypto Ed25519
// signature check, real scope + replay, real workerd TRUST_STORE DO. Only the
// CA-bundle *fetch* is replaced with an injected test bundle (bundle fetching
// is covered separately in ca-bundle tests); the crypto that gates the proxy
// is not stubbed.
//
// Critically, the request is signed by `src/harness-shim/lease-signer.ts` —
// the SAME signer the harness shim uses in production. So this test proves the
// signer↔gate contract end-to-end: a shim-signed request passes the live gate
// and the vaulted credential is injected upstream; a tampered signature is
// rejected 401.

import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { VaultProxyRoute, vaultProxyNeed, type LeaseVerifier } from "../../src/routes/vault-proxy-route.ts";
import { verifyAndUpsertLease } from "../../src/routes/lease-middleware.ts";
import type { CredentialStore } from "../../src/routes/vault-proxy-credential-store.ts";
import type { VaultProxyService } from "../../src/routes/vault-proxy.ts";
import type { CABundle } from "../../src/storage/ca-bundle-cache.ts";
import type { Env } from "../../src/types.ts";
import { signLease, type EphemeralIdentity } from "../../src/harness-shim/lease-signer.ts";
import {
  EPHEMERAL_PRIV_SEED_B64,
  EPHEMERAL_PUBKEY_B64,
  NOT_BEFORE,
} from "../wire/fixtures/cert-chain.ts";
import { testAuthority, type TestAuthority } from "../helpers/lease-cert.ts";
import { GOLDEN_POLICY } from "../helpers/signed-request.ts";

// The harness's lease: a certificate for the one service it calls,
// `vault:proxy:openai` (SCOPES.md §4), minted by an authority made for the
// test, for the fixture's ephemeral key and peer (sha256:abc123def456).
let authority: TestAuthority;
let IDENTITY: EphemeralIdentity;
const PEER_FP = "sha256:abc123def456";

/** The harness's identity under a certificate whose scope is `scope`. */
async function identityFor(scope: string): Promise<EphemeralIdentity> {
  return {
    certB64:     await authority.mint({ scope, peerFp: PEER_FP }),
    privSeedB64: EPHEMERAL_PRIV_SEED_B64,
    pubKeyB64:   EPHEMERAL_PUBKEY_B64,
  };
}

beforeAll(async () => {
  authority = await testAuthority();
  IDENTITY = await identityFor("vault:proxy:openai");
});

// A URL already in normalized form so `new Request(url).url === url` — the
// signature binds the exact URL the server observes.
const CLOISTER_URL = "https://cloister.test/vault/proxy/openai/v1/chat/completions";
const HAPPY_NOW_MS = (NOT_BEFORE + 100) * 1000;
const VAULTED_KEY = "sk-vaulted-openai-secret";

function fixedNonce(seed: number): Uint8Array {
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = (seed + i * 31) & 0xff;
  return out;
}

function openaiService(): VaultProxyService {
  return {
    name:               "openai",
    upstreamBaseUrl:    "https://api.openai.com",
    injection:          { kind: "authorizationBearer" },
    defaultAllowedSubs: [PEER_FP],
    rateLimitPerMinute: 0,
    credentialBinding:  "",
  };
}

// Real verifier, bundle injected + clock pinned. This is `defaultLeaseVerifier`
// with the CA-bundle fetch swapped for a bundle naming the test authority's
// master and `nowMs` fixed so the certificate's validity window + signature
// line up deterministically. The need is the route's own (`vaultProxyNeed`).
function realVerifier(): LeaseVerifier {
  const bundle: CABundle = {
    epoch:     7,
    seqno:     1,
    keys:      { active: authority.masterPubkeyB64Std },
    keyId:     "active",
    issuedAt:  1_700_000_050,
    signature: "",
  };
  return async (request, verifierEnv, parsed) => {
    const verdict = await verifyAndUpsertLease({
      policy: GOLDEN_POLICY, req: request, maxBytes: Number.POSITIVE_INFINITY,
      asks: { method: "vaultProxy", need: vaultProxyNeed(parsed) },
      env: verifierEnv, bundle, nowMs: HAPPY_NOW_MS,
    });
    return verdict.kind === "pass"
      ? { ok: true, lease: verdict.lease, body: verdict.body }
      : { ok: false, status: 401 };
  };
}

/** The route, with the vault's Durable Object holding the vaulted key for the peer. */
async function custodyRoute(): Promise<VaultProxyRoute> {
  const bundleIdName = "lease-gate-custody";
  const vault = env.VAULT_STORE!.get(env.VAULT_STORE!.idFromName(bundleIdName));
  await vault.putCredential(PEER_FP, "openai", {
    upstream: openaiService().upstreamBaseUrl, credential: VAULTED_KEY, allowedSubs: ["*"],
  });
  return new VaultProxyRoute({
    services:      (name) => (name === "openai" ? openaiService() : null),
    leaseVerifier: realVerifier(),
    bundleIdName,
  });
}

/** The route, with a vault that records whether a call reached it. */
function watchedRoute(): { route: VaultProxyRoute; asked: () => number } {
  let asked = 0;
  const credentials: CredentialStore = {
    forward: async () => { asked += 1; return { kind: "unknown" }; },
  };
  return {
    route: new VaultProxyRoute({
      credentials,
      services:      (name) => (name === "openai" ? openaiService() : null),
      leaseVerifier: realVerifier(),
    }),
    asked: () => asked,
  };
}

// Same replay-state reset the lease-middleware integration test uses — the
// seen_nonces ledger is durable across tests within the DO.
beforeEach(async () => {
  const stub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
  await runInDurableObject(stub, async (_, state) => {
    state.storage.sql.exec("DELETE FROM seen_nonces");
    state.storage.sql.exec("DELETE FROM peer_lease_counters");
  });
});

describe("vault proxy — real lease gate (shim-signed)", () => {
  it("shim-signed request passes the live gate and the vaulted key is injected upstream", async () => {
    const body = new TextEncoder().encode(JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }));
    const { headers } = await signLease({
      method: "POST", url: CLOISTER_URL, body,
      identity: IDENTITY, tsMs: HAPPY_NOW_MS, nonce: fixedNonce(1),
    });

    const req = new Request(CLOISTER_URL, {
      method: "POST", headers: new Headers(Object.entries(headers)), body,
    });
    const res = await (await custodyRoute()).handle(req, env as unknown as Env);

    expect(res.status).toBe(200);
    // The harness's request carried NO OpenAI key; the vault injected the
    // vaulted one on the way upstream. That is the credential isolation. The
    // tests' network echoes what the upstream received (vitest.config.ts).
    const echoed = await res.json() as { headers: Array<[string, string]> };
    expect(new Headers(echoed.headers).get("authorization")).toBe(`Bearer ${VAULTED_KEY}`);
  });

  it("tampered signature is rejected 401 (gate is real)", async () => {
    const body = new TextEncoder().encode(JSON.stringify({ model: "gpt-4o", messages: [] }));
    const { headers } = await signLease({
      method: "POST", url: CLOISTER_URL, body,
      identity: IDENTITY, tsMs: HAPPY_NOW_MS, nonce: fixedNonce(2),
    });
    // Flip the last base64url char of the signature — still well-formed, but
    // no longer verifies against the canonical bytes.
    const sig = headers["x-signet-sig"];
    headers["x-signet-sig"] = sig.slice(0, -1) + (sig.endsWith("A") ? "B" : "A");

    const { route, asked } = watchedRoute();

    const req = new Request(CLOISTER_URL, {
      method: "POST", headers: new Headers(Object.entries(headers)), body,
    });
    const res = await route.handle(req, env as unknown as Env);

    expect(res.status).toBe(401);
    expect(asked()).toBe(0);
  });

  it("a lease for another service is refused 401, and the upstream is not called", async () => {
    const body = new TextEncoder().encode(JSON.stringify({ model: "gpt-4o", messages: [] }));
    const { headers } = await signLease({
      method: "POST", url: CLOISTER_URL, body,
      identity: await identityFor("vault:proxy:anthropic"), tsMs: HAPPY_NOW_MS, nonce: fixedNonce(3),
    });
    const { route, asked } = watchedRoute();

    const req = new Request(CLOISTER_URL, {
      method: "POST", headers: new Headers(Object.entries(headers)), body,
    });
    const res = await route.handle(req, env as unknown as Env);

    expect(res.status).toBe(401);
    expect(asked()).toBe(0);
  });

  it("bare request with no lease headers (stock harness) is rejected 401", async () => {
    const body = new TextEncoder().encode(JSON.stringify({ model: "gpt-4o", messages: [] }));
    const { route, asked } = watchedRoute();

    const req = new Request(CLOISTER_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    const res = await route.handle(req, env as unknown as Env);

    expect(res.status).toBe(401);
    expect(asked()).toBe(0);
  });
});
