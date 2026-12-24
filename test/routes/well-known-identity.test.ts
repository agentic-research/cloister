/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Tests for the multi-format identity discovery bridge (cloister-c9922f).
//
// Exercises all five concrete paths the `WellKnownIdentityBridgeRoute`
// handles plus an end-to-end JWT round-trip: cloister's `/oauth/token`
// produces a JWS compact form whose signature, when fed back through
// the JWK published at `/.well-known/jwks.json`, verifies under
// Web Crypto's Ed25519 primitive. That assertion proves the bridge is
// a working OIDC IdP from the consumer's point of view.

import { env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  MAX_TOKEN_REQUEST_BYTES,
  WellKnownIdentityBridgeRoute,
} from "../../src/routes/well-known-identity.ts";
import { fingerprintFromPubkey } from "../../src/routes/actor-fingerprint.ts";
import { IDENTITY_BRIDGE_PATHS } from "../../src/manifest/route-claims.ts";
import type { Env } from "../../src/types.ts";
import type { Gateway } from "../../src/manifest/types.ts";
import type { TokenGate } from "../../src/routes/well-known-identity.ts";
import {
  ERR_CA_UNAVAILABLE,
  ERR_SCOPE_DENIED,
  type LeaseErrorCode,
  type VerifiedLease,
} from "../../src/routes/lease-middleware.ts";
import { needText } from "../../src/routes/lease-scope.ts";
import { signLease, type EphemeralIdentity } from "../../src/harness-shim/lease-signer.ts";
import { base64UrlEncode } from "../../src/wire/base64.ts";
import { INTERLACE_RECEIPT_HEADER, sha256 } from "../../src/wire/receipts.ts";
import {
  CERT_ADMIN_B64,
  EPHEMERAL_PRIV_SEED_B64,
  EPHEMERAL_PUBKEY_B64,
  MASTER_PUBKEY_B64_STD,
  NOT_AFTER,
  NOT_BEFORE,
} from "../wire/fixtures/cert-chain.ts";
import {
  ACTOR_FINGERPRINT, ACTOR_KEY_B64, ACTOR_KEY_B64URL, ACTOR_KEY_HEX, MISCONFIGURED_ACTORS, OTHER_KEY_B64, OTHER_KEY_B64URL,
} from "../helpers/actor.ts";
import { receiptKey, servedReceiptKey, verifiedReceipt, type ReceiptKey } from "../helpers/receipt-key.ts";
import { inRun } from "../helpers/run-authority.ts";

// ── Fixtures ──────────────────────────────────────────────────────────────

// The declared actor is the helper's, whose key signs nothing here. A test
// that verifies a signature generates a keypair of its own: Web Crypto end
// to end, so the JWKS publishes the exact bytes a verifier would consume.
const HOST         = "cloister.test";
const BASE_URL     = `https://${HOST}`;

function makeManifest(overrides: Partial<Gateway> = {}): Gateway {
  return {
    metadata: { name: "cloister-test", version: "0.0.0" },
    actor: {
      fingerprint:     ACTOR_FINGERPRINT,
      algorithm:       "ed25519",
      pubkeyBinding:   "INTERLACE_MASTER_PUBKEY",
      attestationRepo: "",
      tunnelEndpoint:  "",
    },
    policy: {
      maxCertLifetimeSeconds: 300,
      requireInterlock:       false,
      minAlgorithm:           "ed25519",
    },
    routes: [],
    ...overrides,
  };
}

/** The manifest of a gateway whose actor is `publicKey`, fingerprint and all. */
async function manifestOf(publicKey: Uint8Array): Promise<Gateway> {
  return makeManifest({ actor: { ...makeManifest().actor, fingerprint: await fingerprintFromPubkey(publicKey) } });
}

function envWith(
  extras: Record<string, string | null> = {},
  jwtSigner?: Env["NOTME_JWT"],
): Env {
  return Object.assign({}, env, {
    INTERLACE_MASTER_PUBKEY: ACTOR_KEY_B64,
    ...extras,
    // NOTME_JWT is UNBOUND unless a test asks for it. miniflare binds the name
    // globally from wrangler.toml (a fetch stub, so workerd starts), and an RPC
    // stub is a Proxy — `typeof x.issuerPublicKey === "function"` is true for
    // it. So inheriting the ambient binding would silently put every test on
    // the delegated path, where JWKS correctly 503s because the stub cannot
    // answer. Tests of the pre-delegation path must be able to say "no signer".
    NOTME_JWT: jwtSigner,
  }) as Env;
}

function makeReq(path: string, init: RequestInit = {}): Request {
  return new Request(`${BASE_URL}${path}`, init);
}

// ── match() — method + path discrimination ────────────────────────────────

describe("WellKnownIdentityBridgeRoute.match", () => {
  it("matches GET on each /.well-known/* identity path", () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    expect(route.match(makeReq(IDENTITY_BRIDGE_PATHS.oidcDiscovery))).toBe(true);
    expect(route.match(makeReq(IDENTITY_BRIDGE_PATHS.jwks))).toBe(true);
    expect(route.match(makeReq(IDENTITY_BRIDGE_PATHS.webfinger))).toBe(true);
    expect(route.match(makeReq(IDENTITY_BRIDGE_PATHS.nostr))).toBe(true);
  });

  it("matches POST on /oauth/token only (not GET)", () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    expect(route.match(makeReq(IDENTITY_BRIDGE_PATHS.oauthToken, { method: "POST" }))).toBe(true);
    expect(route.match(makeReq(IDENTITY_BRIDGE_PATHS.oauthToken, { method: "GET" }))).toBe(false);
  });

  it("rejects POST on discovery paths (GET-only per RFC 8414 / 7033 / NIP-05)", () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    expect(route.match(makeReq(IDENTITY_BRIDGE_PATHS.oidcDiscovery, { method: "POST" }))).toBe(false);
    expect(route.match(makeReq(IDENTITY_BRIDGE_PATHS.jwks, { method: "POST" }))).toBe(false);
    expect(route.match(makeReq(IDENTITY_BRIDGE_PATHS.webfinger, { method: "POST" }))).toBe(false);
    expect(route.match(makeReq(IDENTITY_BRIDGE_PATHS.nostr, { method: "POST" }))).toBe(false);
  });

  it("does not match unrelated paths", () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    expect(route.match(makeReq("/health"))).toBe(false);
    expect(route.match(makeReq("/.well-known/interlace/index.json"))).toBe(false);
    expect(route.match(makeReq("/mcp"))).toBe(false);
    expect(route.match(makeReq("/.well-known/openid-config"))).toBe(false);  // typo
    expect(route.match(makeReq("/oauth/authorize"))).toBe(false);
  });
});

// ── Identity disable lever ────────────────────────────────────────────────

describe("WellKnownIdentityBridgeRoute — disable", () => {
  it("returns 404 across all paths when actor.fingerprint is empty", async () => {
    const disabled = makeManifest({
      actor: {
        ...makeManifest().actor,
        fingerprint: "",
      },
    });
    const route = new WellKnownIdentityBridgeRoute(disabled);
    for (const p of [IDENTITY_BRIDGE_PATHS.oidcDiscovery, IDENTITY_BRIDGE_PATHS.jwks, IDENTITY_BRIDGE_PATHS.webfinger, IDENTITY_BRIDGE_PATHS.nostr]) {
      const res = await route.handle(makeReq(p), envWith());
      expect(res.status).toBe(404);
    }
    const post = await route.handle(
      makeReq(IDENTITY_BRIDGE_PATHS.oauthToken, { method: "POST", body: "grant_type=client_credentials",
        headers: { "content-type": "application/x-www-form-urlencoded" } }),
      envWith(),
    );
    expect(post.status).toBe(404);
  });
});

// ── Settings that name no actor (ADR-0007, amended 2026-12-24) ────────────

describe("WellKnownIdentityBridgeRoute — settings that name no actor", () => {
  const PATHS = Object.values(IDENTITY_BRIDGE_PATHS);

  it.each(MISCONFIGURED_ACTORS)("answers every path 503 for %s, logged by the setting's name", async (_what, { declared, env: given, message, unsaid }) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const asks: GateAsk[] = [];
      const manifest = makeManifest({ actor: { ...makeManifest().actor, fingerprint: declared } });
      // A signer is bound, as notme's is: its key is not published for an
      // actor nobody can name, and it signs no token in that actor's `kid`.
      let asked = 0;
      const signer: Env["NOTME_JWT"] = {
        async signJwt() { asked++; return { ok: true, signature: new Uint8Array(64), kid: "d" }; },
        async issuerPublicKey() { asked++; return { ok: true, publicRawB64: OTHER_KEY_B64, kid: "d" }; },
      };
      const route = new WellKnownIdentityBridgeRoute(manifest, passingGate(asks));
      for (const path of PATHS) {
        const token = path === IDENTITY_BRIDGE_PATHS.oauthToken;
        const request = token ? tokenRequest("grant_type=client_credentials&scope=tool%3Abead_create%3A%2A") : makeReq(path);
        const res = await route.handle(request, envWith(given, signer));
        expect(res.status, path).toBe(503);
        expect(res.headers.get("cache-control"), path).toBe("no-store");
        expect(await res.json(), path).toEqual(token
          ? { error: "temporarily_unavailable", error_description: "token issuance unavailable" }
          : { error: "actor_misconfigured" });
      }
      expect(asks).toEqual([]);
      expect(asked).toBe(0);
      const logged = error.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown);
      expect(logged).toEqual(PATHS.map(() => (
        { target: "identity_bridge", op: "publish_actor", outcome: "actor_misconfigured", err: { type: "ActorConfigError", message } }
      )));
      for (const text of unsaid) expect(JSON.stringify(logged).includes(text), text).toBe(false);
    } finally {
      error.mockRestore();
    }
  });

  it("publishes the declared actor in a run too, whose authority signs no token (ADR-0042, amended 2026-12-24)", async () => {
    const res = await new WellKnownIdentityBridgeRoute(makeManifest()).handle(makeReq(IDENTITY_BRIDGE_PATHS.jwks), inRun(envWith()));
    expect(res.status).toBe(200);
    const { keys } = await res.json() as { keys: { x: string; kid: string }[] };
    expect(keys.map(({ x, kid }) => ({ x, kid }))).toEqual([{ x: ACTOR_KEY_B64URL, kid: ACTOR_FINGERPRINT }]);
  });
});

// ── /.well-known/openid-configuration ─────────────────────────────────────

describe("WellKnownIdentityBridgeRoute — OIDC discovery", () => {
  it("returns valid OIDC discovery JSON with spec-required fields", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const res = await route.handle(makeReq(IDENTITY_BRIDGE_PATHS.oidcDiscovery), envWith());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    const body = await res.json() as Record<string, unknown>;
    // RFC 8414 / OIDC Discovery 1.0 — issuer + jwks_uri + token_endpoint
    // plus the alg/subject/response/grant arrays we declare support for.
    expect(body.issuer).toBe(BASE_URL);
    expect(body.jwks_uri).toBe(`${BASE_URL}${IDENTITY_BRIDGE_PATHS.jwks}`);
    expect(body.token_endpoint).toBe(`${BASE_URL}${IDENTITY_BRIDGE_PATHS.oauthToken}`);
    expect(body.id_token_signing_alg_values_supported).toEqual(["EdDSA"]);
    expect(body.subject_types_supported).toEqual(["public"]);
    expect(body.response_types_supported).toEqual(["id_token"]);
    expect(body.grant_types_supported).toEqual(["client_credentials"]);
  });

  it("jwks_uri resolves to a real route (round-trip)", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const disc = await route.handle(makeReq(IDENTITY_BRIDGE_PATHS.oidcDiscovery), envWith());
    const body = await disc.json() as { jwks_uri: string };
    // Use the published URI to re-enter the route.
    const url = new URL(body.jwks_uri);
    const jwks = await route.handle(new Request(body.jwks_uri, { method: "GET" }), envWith());
    expect(url.pathname).toBe(IDENTITY_BRIDGE_PATHS.jwks);
    expect(jwks.status).toBe(200);
  });
});

// ── /.well-known/jwks.json ────────────────────────────────────────────────

describe("WellKnownIdentityBridgeRoute — JWKS", () => {
  it("publishes the master pubkey in standard JWK format (OKP/Ed25519)", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const res = await route.handle(makeReq(IDENTITY_BRIDGE_PATHS.jwks), envWith());
    expect(res.status).toBe(200);
    // RFC 8037 §2 — Ed25519 JWK MUST carry kty=OKP, crv=Ed25519, and
    // base64url-no-pad encoded `x`.
    expect(await res.json()).toEqual({
      keys: [{ kty: "OKP", crv: "Ed25519", x: ACTOR_KEY_B64URL, kid: ACTOR_FINGERPRINT, alg: "EdDSA", use: "sig" }],
    });
  });

  it("an off-the-shelf JOSE consumer can use the JWK to verify a signature", async () => {
    // Generate a real Ed25519 keypair, export the public half as
    // base64-standard (the binding format), serve via the route's JWKS,
    // then verify a known signature using Web Crypto + the published JWK.
    const kp = await crypto.subtle.generateKey(
      { name: "Ed25519" },
      true,
      ["sign", "verify"],
    ) as CryptoKeyPair;
    const rawPub = new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer);
    const pubB64Std = b64Encode(rawPub);

    const route = new WellKnownIdentityBridgeRoute(await manifestOf(rawPub));
    const res = await route.handle(
      makeReq(IDENTITY_BRIDGE_PATHS.jwks),
      envWith({ INTERLACE_MASTER_PUBKEY: pubB64Std }),
    );
    const body = await res.json() as { keys: Array<{ x: string; kty: string; crv: string }> };
    const jwk = body.keys[0]!;

    // Reconstruct the verifier key from the JWK's `x` (base64url) and
    // assert it round-trips through Web Crypto's `importKey("jwk", ...)`.
    const verifier = await crypto.subtle.importKey(
      "jwk",
      jwk as unknown as JsonWebKey,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const message = new TextEncoder().encode("hello-cloister");
    const sig = await crypto.subtle.sign("Ed25519", kp.privateKey, message);
    const ok = await crypto.subtle.verify("Ed25519", verifier, sig, message);
    expect(ok).toBe(true);
  });

  it("503s when the pubkey binding is unset", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    // Empty string for the binding — readEnvString returns undefined.
    const res = await route.handle(
      makeReq(IDENTITY_BRIDGE_PATHS.jwks),
      envWith({ INTERLACE_MASTER_PUBKEY: "" }),
    );
    expect(res.status).toBe(503);
  });

  it("503s when the pubkey binding is null, which workerd binds when the gateway's host declares it and its process lacks the variable (ADR-0090 §5)", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const res = await route.handle(makeReq(IDENTITY_BRIDGE_PATHS.jwks), envWith({ INTERLACE_MASTER_PUBKEY: null }));
    expect(res.status).toBe(503);
  });
});

// ── /.well-known/webfinger ────────────────────────────────────────────────

describe("WellKnownIdentityBridgeRoute — WebFinger", () => {
  it("returns spec-valid JRD with the required content-type", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const resource = `acct:cluster@${HOST}`;
    const res = await route.handle(
      makeReq(`${IDENTITY_BRIDGE_PATHS.webfinger}?resource=${encodeURIComponent(resource)}`),
      envWith(),
    );
    expect(res.status).toBe(200);
    // RFC 7033 §4.2 — Content-Type MUST be application/jrd+json.
    expect(res.headers.get("content-type")).toMatch(/^application\/jrd\+json/);
    const body = await res.json() as { subject: string; links: Array<Record<string, string>> };
    expect(body.subject).toBe(resource);
    // OIDC issuer relation present.
    const issuerLink = body.links.find((l) => l.rel === "http://openid.net/specs/connect/1.0/issuer");
    expect(issuerLink).toBeDefined();
    expect(issuerLink!.href).toBe(BASE_URL);
    // Self-link present, correct type.
    const self = body.links.find((l) => l.rel === "self");
    expect(self).toBeDefined();
    expect(self!.type).toBe("application/jrd+json");
  });

  it("emits wildcard CORS so browser federation clients can read it", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const resource = `acct:cluster@${HOST}`;
    const res = await route.handle(
      makeReq(`${IDENTITY_BRIDGE_PATHS.webfinger}?resource=${encodeURIComponent(resource)}`),
      envWith(),
    );
    // RFC 7033 §5 — server SHOULD make cross-origin access available.
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("returns 400 when resource is missing (RFC 7033 §4.2)", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const res = await route.handle(makeReq(IDENTITY_BRIDGE_PATHS.webfinger), envWith());
    expect(res.status).toBe(400);
  });

  it("returns 404 for an unknown account", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const res = await route.handle(
      makeReq(`${IDENTITY_BRIDGE_PATHS.webfinger}?resource=acct:someone-else@${HOST}`),
      envWith(),
    );
    expect(res.status).toBe(404);
  });
});

// ── /.well-known/nostr.json (NIP-05) ──────────────────────────────────────

describe("WellKnownIdentityBridgeRoute — Nostr NIP-05", () => {
  it("publishes the cluster's pubkey as 64-char lowercase hex", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const res = await route.handle(
      makeReq(`${IDENTITY_BRIDGE_PATHS.nostr}?name=cluster`),
      envWith(),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ names: { cluster: ACTOR_KEY_HEX }, relays: {} });
  });

  it("writes the same hex whatever form the binding holds the key in", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    for (const written of [ACTOR_KEY_B64URL, `${ACTOR_KEY_B64}\n`]) {
      const res = await route.handle(makeReq(IDENTITY_BRIDGE_PATHS.nostr), envWith({ INTERLACE_MASTER_PUBKEY: written }));
      expect(res.status, JSON.stringify(written)).toBe(200);
      expect((await res.json() as { names: Record<string, string> }).names).toEqual({ cluster: ACTOR_KEY_HEX });
    }
  });

  it("503s while no key is bound", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const res = await route.handle(makeReq(IDENTITY_BRIDGE_PATHS.nostr), envWith({ INTERLACE_MASTER_PUBKEY: "" }));
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("nostr: master pubkey binding unset");
  });

  it("emits wildcard CORS so JS clients can fetch it (NIP-05 requirement)", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const res = await route.handle(
      makeReq(`${IDENTITY_BRIDGE_PATHS.nostr}?name=cluster`),
      envWith(),
    );
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("returns empty names mapping for unknown name query (NIP-05 default)", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const res = await route.handle(
      makeReq(`${IDENTITY_BRIDGE_PATHS.nostr}?name=other`),
      envWith(),
    );
    const body = await res.json() as { names: Record<string, string> };
    expect(body.names).toEqual({});
  });

  it("returns the cluster mapping when no name is supplied", async () => {
    // NIP-05 servers MAY return the full mapping when no name is given;
    // we choose to surface only the canonical `cluster` entry.
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const res = await route.handle(makeReq(IDENTITY_BRIDGE_PATHS.nostr), envWith());
    const body = await res.json() as { names: Record<string, string> };
    expect(Object.keys(body.names)).toEqual(["cluster"]);
  });
});

// ── /oauth/token ──────────────────────────────────────────────────────────

// The caller a passing gate verified. Distinct from ACTOR_FINGERPRINT (the
// cluster's), so a token in the cluster's name cannot pass for one in the
// caller's (ADR-0086).
const CALLER_FP = "sha256:caller-lease-fingerprint";

type GateAsk = Parameters<TokenGate>[2] & { denyWhenOff?: boolean };

/**
 * A gate that verifies every request as CALLER_FP, recording what it was
 * asked. The certificate it read is valid for `remainingSeconds` past the
 * second the gate is asked at: an hour unless a test names less.
 */
function passingGate(asks: GateAsk[], remainingSeconds = 3600): TokenGate {
  return async (_env, nowMs, verify, opts = {}) => {
    asks.push({ ...verify, denyWhenOff: opts.denyWhenOff });
    const lease = {
      peerFp:   CALLER_FP,
      scope:    "tool:bead_create:*",
      notAfter: Math.floor(nowMs / 1000) + remainingSeconds,
    } as unknown as VerifiedLease;
    return { kind: "pass", lease };
  };
}

/** A gate that refuses every request with `code`, recording what it was asked. */
function refusingGate(code: LeaseErrorCode, asks: GateAsk[] = []): TokenGate {
  return async (_env, _now, verify, opts = {}) => {
    asks.push({ ...verify, denyWhenOff: opts.denyWhenOff });
    return { kind: "reject", code, message: "refused" };
  };
}

function tokenRequest(body: string): Request {
  return makeReq(IDENTITY_BRIDGE_PATHS.oauthToken, {
    method:  "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
}


describe("WellKnownIdentityBridgeRoute — /oauth/token", () => {
  it("end-to-end: POST client_credentials → JWT → JWKS-verifiable signature", async () => {
    // Build a real keypair so the JWKS publishes a key whose private
    // half exists for the test. The stand-in for NOTME_JWT below signs
    // with that private key and serves its public half, as notme's signer
    // does, without the real notme worker. The actor's own key is another.
    const kp = await crypto.subtle.generateKey(
      { name: "Ed25519" },
      true,
      ["sign", "verify"],
    ) as CryptoKeyPair;
    const rawPub = new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer);
    const pubB64Std = b64Encode(rawPub);

    // Contract: the NOTME_JWT RPC entrypoint (notme ADR-015 / PR #62), NOT
    // `POST /internal/sign-jwt` — notme replaced that path with a 404 because
    // an `/internal/` prefix is publicly routable and so is not an access
    // control. The stub asserts the RPC shape, including that cloister passes
    // the two segments SEPARATELY rather than the joined signing input, and
    // returns raw signature BYTES rather than a base64url string.
    const jwtSigner: Env["NOTME_JWT"] = {
      async signJwt({ issuer, headerB64, payloadB64 }) {
        expect(issuer).toBe(BASE_URL);
        expect(headerB64).not.toContain(".");
        expect(payloadB64).not.toContain(".");
        const sig = await crypto.subtle.sign(
          "Ed25519",
          kp.privateKey,
          new TextEncoder().encode(`${headerB64}.${payloadB64}`),
        );
        return { ok: true, signature: new Uint8Array(sig), kid: "delegated-test" };
      },
      async issuerPublicKey() {
        return { ok: true, publicRawB64: pubB64Std, kid: "delegated-test" };
      },
    };

    const asks: GateAsk[] = [];
    const route = new WellKnownIdentityBridgeRoute(makeManifest(), passingGate(asks));
    const form = "grant_type=client_credentials&scope=tool%3Abead_create%3A%2A&audience=https%3A%2F%2Frp.example";
    const tokenRes = await route.handle(tokenRequest(form), envWith({}, jwtSigner));
    expect(tokenRes.status).toBe(200);
    // The gate checked the caller's lease for exactly the scope the token
    // carries, over the exact bytes sent, and an off gate would have denied.
    expect(asks).toHaveLength(1);
    expect(needText(asks[0]!.need)).toBe("tool:bead_create:*");
    expect(Array.from(asks[0]!.body)).toEqual(Array.from(new TextEncoder().encode(form)));
    expect(asks[0]!.denyWhenOff).toBe(true);
    expect(tokenRes.headers.get("cache-control")).toBe("no-store");
    const token = await tokenRes.json() as {
      access_token: string;
      token_type:   string;
      expires_in:   number;
      scope?:       string;
    };
    expect(token.token_type).toBe("Bearer");
    expect(token.expires_in).toBe(300);
    expect(token.scope).toBe("tool:bead_create:*");

    // Decompose JWS compact form and verify the signature with the
    // JWK published at /.well-known/jwks.json, which the route asks the
    // signer for (the round-trip is the assertion).
    const parts = token.access_token.split(".");
    expect(parts.length).toBe(3);
    const [hB64, pB64, sB64] = parts as [string, string, string];

    const jwksRes = await route.handle(makeReq(IDENTITY_BRIDGE_PATHS.jwks), envWith({}, jwtSigner));
    const { keys } = await jwksRes.json() as { keys: Array<JsonWebKey> };
    const verifier = await crypto.subtle.importKey(
      "jwk",
      keys[0]!,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const signingInput = new TextEncoder().encode(`${hB64}.${pB64}`);
    const sigBytes = b64UrlDecode(sB64);
    const ok = await crypto.subtle.verify("Ed25519", verifier, sigBytes, signingInput);
    expect(ok).toBe(true);

    // JWT claims sanity check.
    const payload = JSON.parse(new TextDecoder().decode(b64UrlDecode(pB64))) as Record<string, unknown>;
    expect(payload.iss).toBe(BASE_URL);
    expect(payload.aud).toBe("https://rp.example");
    // The token is the caller's, never the cluster's (ADR-0086).
    expect(payload.sub).toBe(CALLER_FP);
    expect(payload.sub).not.toBe(ACTOR_FINGERPRINT);
    expect(payload.scope).toBe("tool:bead_create:*");
    expect(typeof payload.iat).toBe("number");
    expect(typeof payload.exp).toBe("number");
    expect((payload.exp as number) - (payload.iat as number)).toBe(300);

    // JWT header sanity check.
    const header = JSON.parse(new TextDecoder().decode(b64UrlDecode(hB64))) as Record<string, unknown>;
    expect(header.alg).toBe("EdDSA");
    expect(header.typ).toBe("JWT");
    expect(header.kid).toBe(ACTOR_FINGERPRINT);
  });

  // The token lives no longer than the gateway's declared maximum, and ends
  // with the certificate whose lease authorized it. The clock is fixed, so
  // each time is exact.
  describe("the token's life", () => {
    const NOW_MS = 1_800_000_000_500;
    const NOW_SEC = 1_800_000_000;
    // notme's signer, standing in: the endpoint checks the signature's
    // length, and these tests read the token's claims.
    const signer: Env["NOTME_JWT"] = {
      async signJwt() { return { ok: true, signature: new Uint8Array(64), kid: "delegated-test" }; },
      async issuerPublicKey() { return { ok: false, code: "unused", message: "not asked" }; },
    };
    afterEach(() => { vi.useRealTimers(); });

    async function issued(manifest: Gateway, gate: TokenGate) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NOW_MS);
      const res = await new WellKnownIdentityBridgeRoute(manifest, gate).handle(
        tokenRequest("grant_type=client_credentials&scope=tool%3Abead_create%3A%2A"),
        envWith({}, signer),
      );
      expect(res.status).toBe(200);
      const token = await res.json() as { access_token: string; expires_in: number };
      const claims = JSON.parse(new TextDecoder().decode(b64UrlDecode(token.access_token.split(".")[1]!))) as {
        iat: number; exp: number;
      };
      return { expiresIn: token.expires_in, iat: claims.iat, exp: claims.exp };
    }

    it("lives as long as the gateway's declared maximum, and asks the gate to apply it", async () => {
      const asks: GateAsk[] = [];
      const manifest = makeManifest({
        policy: { maxCertLifetimeSeconds: 120, requireInterlock: false, minAlgorithm: "ed25519" },
      });
      expect(await issued(manifest, passingGate(asks))).toEqual({ expiresIn: 120, iat: NOW_SEC, exp: NOW_SEC + 120 });
      expect(asks).toHaveLength(1);
      expect(asks[0]!.policy).toEqual(manifest.policy);
    });

    it("ends with the certificate whose lease authorized it: refused from the second after its last", async () => {
      // The certificate is accepted through NOW_SEC + 45 (RFC 5280 §4.1.2.5),
      // and a JWT is refused from its exp on (RFC 7519 §4.1.4).
      expect(await issued(makeManifest(), passingGate([], 45))).toEqual({
        expiresIn: 46, iat: NOW_SEC, exp: NOW_SEC + 46,
      });
    });

    it("is checked and issued at one clock reading", async () => {
      const seen: number[] = [];
      const gate: TokenGate = async (env, nowMs, verify, opts) => {
        seen.push(nowMs);
        return passingGate([])(env, nowMs, verify, opts);
      };
      const { iat } = await issued(makeManifest(), gate);
      expect(seen).toEqual([NOW_MS]);
      expect(iat).toBe(Math.floor(NOW_MS / 1000));
    });
  });

  it("rejects non-form content-types with invalid_request", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const res = await route.handle(
      makeReq(IDENTITY_BRIDGE_PATHS.oauthToken, {
        method:  "POST",
        headers: { "content-type": "application/json" },
        body:    '{"grant_type":"client_credentials"}',
      }),
      envWith(),
    );
    expect(res.status).toBe(400);
    const body = await res.json() as Record<string, unknown>;
    expect(body.error).toBe("invalid_request");
  });

  it("rejects unsupported grant types per RFC 6749 §5.2", async () => {
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const res = await route.handle(
      makeReq(IDENTITY_BRIDGE_PATHS.oauthToken, {
        method:  "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body:    "grant_type=password&username=x&password=y",
      }),
      envWith(),
    );
    expect(res.status).toBe(400);
    const body = await res.json() as Record<string, unknown>;
    expect(body.error).toBe("unsupported_grant_type");
  });

  it("returns 503 temporarily_unavailable when no token signer is bound", async () => {
    // NOTME_JWT unset, as under raw workerd, where notme runs outside the
    // gateway's process (`fetchJwtSignature`).
    const route = new WellKnownIdentityBridgeRoute(makeManifest(), passingGate([]));
    const res = await route.handle(
      tokenRequest("grant_type=client_credentials&scope=tool%3Abead_create%3A%2A"),
      envWith(),
    );
    expect(res.status).toBe(503);
    const body = await res.json() as Record<string, unknown>;
    expect(body.error).toBe("temporarily_unavailable");
  });

  it("refuses a caller without a lease, and signs nothing", async () => {
    // The real gate. The test env runs CLOISTER_MODE=dev with no authority, so
    // the gate is off; an off gate still refuses this endpoint (denyWhenOff),
    // because the token would have no caller to name.
    let signed = false;
    const jwtSigner: Env["NOTME_JWT"] = {
      async signJwt() { signed = true; return { ok: false, code: "unused", message: "unused" }; },
      async issuerPublicKey() { return { ok: false, code: "unused", message: "unused" }; },
    };
    const route = new WellKnownIdentityBridgeRoute(makeManifest());
    const res = await route.handle(
      tokenRequest("grant_type=client_credentials&scope=tool%3Abead_create%3A%2A"),
      envWith({}, jwtSigner),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Signet");
    const body = await res.json() as Record<string, unknown>;
    expect(body.error).toBe("invalid_client");
    expect(signed).toBe(false);
  });

  it("a lease the gate refuses is invalid_client; a CA outage is temporarily_unavailable", async () => {
    const denied = await new WellKnownIdentityBridgeRoute(makeManifest(), refusingGate(ERR_SCOPE_DENIED))
      .handle(tokenRequest("grant_type=client_credentials&scope=%2A"), envWith());
    expect(denied.status).toBe(401);
    expect((await denied.json() as Record<string, unknown>).error).toBe("invalid_client");

    const outage = await new WellKnownIdentityBridgeRoute(makeManifest(), refusingGate(ERR_CA_UNAVAILABLE))
      .handle(tokenRequest("grant_type=client_credentials&scope=tool%3Abead_create%3A%2A"), envWith());
    expect(outage.status).toBe(503);
    expect((await outage.json() as Record<string, unknown>).error).toBe("temporarily_unavailable");
  });

  // The parameter is read by the lease scope grammar (SCOPES.md §2), so a
  // list of two, and a scope of interlace-spec 0.1.0, are each refused with
  // what the grammar says of them.
  it("a request must name exactly one scope, and is refused before any gate work", async () => {
    for (const [form, description] of [
      ["grant_type=client_credentials", "request exactly one scope: the request names none"],
      ["grant_type=client_credentials&scope=", "request exactly one scope: the request names none"],
      ["grant_type=client_credentials&scope=tool%3Abead_create%3A%2A+tool%3Abead_list%3A%2A",
        "request exactly one scope: a tool scope has 2 components, and it has 4"],
      ["grant_type=client_credentials&scope=read%3A%2A",
        "request exactly one scope: its kind is none of tool, disclosure, oci, vault"],
    ] as const) {
      const asks: GateAsk[] = [];
      const res = await new WellKnownIdentityBridgeRoute(makeManifest(), passingGate(asks))
        .handle(tokenRequest(form), envWith());
      expect(res.status, form).toBe(400);
      expect(await res.json(), form).toEqual({ error: "invalid_scope", error_description: description });
      expect(asks, form).toHaveLength(0);
    }
  });

  // The gate verifies the bytes the caller sent (interlace-spec 0.1.0 §3.2),
  // and the form is their text, as `request.text()` reads it. A byte UTF-8
  // does not read is U+FFFD in the text, whose UTF-8 is EF BF BD, so a gate
  // asked about the text's bytes would be asked about another body.
  it("asks the gate about the bytes sent, a byte UTF-8 does not read included, and reads the form from their text", async () => {
    const form = "grant_type=client_credentials&scope=tool%3Abead_create%3A%2A&audience=https%3A%2F%2Frp.example";
    const sent = new Uint8Array([...new TextEncoder().encode(form), 0xFF]);
    const asks: GateAsk[] = [];
    const res = await new WellKnownIdentityBridgeRoute(makeManifest(), passingGate(asks)).handle(
      makeReq(IDENTITY_BRIDGE_PATHS.oauthToken, {
        method:  "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body:    sent,
      }),
      envWith(),
    );
    await res.arrayBuffer();
    expect(asks).toHaveLength(1);
    expect(needText(asks[0]!.need)).toBe("tool:bead_create:*");
    expect(Array.from(asks[0]!.body)).toEqual(Array.from(sent));
  });

  // `request.text()` keeps a leading byte order mark, and so does the form
  // parser (the URL Standard decodes each name "without BOM"), so the first
  // name is not `grant_type`, as it was not when the route read `text()`.
  it("reads a form that starts with a byte order mark as request.text() reads it, so its first name is not grant_type", async () => {
    const form = "grant_type=client_credentials&scope=tool%3Abead_create%3A%2A";
    const asks: GateAsk[] = [];
    const res = await new WellKnownIdentityBridgeRoute(makeManifest(), passingGate(asks)).handle(
      makeReq(IDENTITY_BRIDGE_PATHS.oauthToken, {
        method:  "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body:    new Uint8Array([0xEF, 0xBB, 0xBF, ...new TextEncoder().encode(form)]),
      }),
      envWith(),
    );
    expect(res.status).toBe(400);
    expect((await res.json() as Record<string, unknown>).error).toBe("unsupported_grant_type");
    expect(asks).toHaveLength(0);
  });

  // The endpoint reads a form before its lease is checked, so it reads no
  // more than a bound: the one the MCP TypeScript SDK's token endpoint holds
  // a form to. A field the endpoint does not read pads the form.
  const formOf = (length: number) => {
    const form = "grant_type=client_credentials&scope=tool%3Abead_create%3A%2A&pad=";
    return form + "a".repeat(length - form.length);
  };

  it("refuses a form one byte past the bound as invalid_request, before the gate is asked", async () => {
    const asks: GateAsk[] = [];
    const res = await new WellKnownIdentityBridgeRoute(makeManifest(), passingGate(asks))
      .handle(tokenRequest(formOf(MAX_TOKEN_REQUEST_BYTES + 1)), envWith());
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error:             "invalid_request",
      error_description: `request body must not exceed ${MAX_TOKEN_REQUEST_BYTES} bytes`,
    });
    expect(asks).toHaveLength(0);
  });

  it("reads a form of the bound and asks the gate about all of it", async () => {
    const asks: GateAsk[] = [];
    const res = await new WellKnownIdentityBridgeRoute(makeManifest(), passingGate(asks))
      .handle(tokenRequest(formOf(MAX_TOKEN_REQUEST_BYTES)), envWith());
    await res.arrayBuffer();
    expect(asks).toHaveLength(1);
    expect(asks[0]!.body.byteLength).toBe(MAX_TOKEN_REQUEST_BYTES);
  });
});

// ── Receipts (RECEIPTS.md §2.6; ADR-0007, amended 2026-12-23) ─────────────
//
// The endpoint admits a request by the caller's lease, so the 200 that
// carries a token carries its receipt, over the answer's bytes and the
// request the lease signed (§2.1, §5), as every lease-gated route's 2xx
// does. No refusal carries one: not a lease the gate refuses, and not a 503
// after it admitted one. The gate is the real one. The static dev bundle
// (CLOISTER_MODE=dev with DEV_CA_MASTER, ADR-0042) is the authority, so the
// fixture's admin certificate, whose scope is `*`, verifies with no notme;
// its window spans more than the 300 seconds `makeManifest` declares, so the
// gateway here declares the golden certificates' own lifetime. No delegated
// receipt signer is bound, so the gateway signs with its own key, made when
// the test runs.

describe("WellKnownIdentityBridgeRoute — a token answer carries its receipt (RECEIPTS.md §2.6)", () => {
  // One deployment signs with one key at its epoch. The gateway records the
  // key there before it signs and refuses another key at a recorded epoch
  // (ADR-0007, amended 2026-12-24), and the pool keeps the cluster's trust
  // store for the whole file, so these tests share one key.
  let key: ReceiptKey;
  beforeAll(async () => {
    key = await receiptKey();
  });

  const ADMIN: EphemeralIdentity = {
    certB64:     CERT_ADMIN_B64,
    privSeedB64: EPHEMERAL_PRIV_SEED_B64,
    pubKeyB64:   EPHEMERAL_PUBKEY_B64,
  };
  const FORM = "grant_type=client_credentials&scope=tool%3Abead_create%3A%2A";
  const manifest = makeManifest({
    policy: { maxCertLifetimeSeconds: NOT_AFTER - NOT_BEFORE, requireInterlock: false, minAlgorithm: "ed25519" },
  });

  /** A token signer that signs every request, with a key made when the test runs. */
  async function tokenSigner(): Promise<Env["NOTME_JWT"]> {
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
    return {
      async signJwt({ headerB64, payloadB64 }) {
        const signature = await crypto.subtle.sign(
          "Ed25519", pair.privateKey, new TextEncoder().encode(`${headerB64}.${payloadB64}`),
        );
        return { ok: true, signature: new Uint8Array(signature), kid: "receipt-test" };
      },
      async issuerPublicKey() { return { ok: false, code: "unused", message: "unused" }; },
    };
  }

  function receiptEnv(signingKey: string, jwtSigner: Env["NOTME_JWT"]): Env {
    return Object.assign(
      envWith({
        CLOISTER_MODE:       "dev",
        DEV_CA_MASTER:       MASTER_PUBKEY_B64_STD,
        DEV_CA_EPOCH:        "7",
        RECEIPT_SIGNING_KEY: signingKey,
      }, jwtSigner),
      { NOTME_RECEIPTS: undefined },
    ) as Env;
  }

  /** A token request the admin certificate's lease signs, and the canonical bytes it signs (interlace-spec 0.1.0 §3.2). */
  async function signedTokenRequest(form: string): Promise<{ request: Request; canonical: Uint8Array; nonce: Uint8Array }> {
    const url = `${BASE_URL}${IDENTITY_BRIDGE_PATHS.oauthToken}`;
    const body = new TextEncoder().encode(form);
    const tsMs = Date.now();
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const { headers } = await signLease({ method: "POST", url, body, identity: ADMIN, tsMs, nonce });
    const head = new TextEncoder().encode(`POST\n${url}\n${tsMs}\n${base64UrlEncode(nonce)}\n`);
    const canonical = new Uint8Array(head.length + body.length);
    canonical.set(head, 0);
    canonical.set(body, head.length);
    const request = new Request(url, {
      method:  "POST",
      headers: new Headers({ ...headers, "content-type": "application/x-www-form-urlencoded" }),
      body,
    });
    return { request, canonical, nonce };
  }

  it("a token the gate admits is answered with a receipt over the answer's bytes and the request the lease signed", async () => {
    const { request, canonical, nonce } = await signedTokenRequest(FORM);

    const res = await new WellKnownIdentityBridgeRoute(manifest).handle(request, receiptEnv(key.setting, await tokenSigner()));

    expect(res.status).toBe(200);
    const receipt = await verifiedReceipt(res, key);
    expect(await servedReceiptKey(env, receipt.epoch)).toEqual(key.publicKey);
    expect(receipt.status).toBe(200);
    expect(receipt.nonce).toEqual(nonce);
    expect(receipt.requestHash).toEqual(await sha256(canonical));
    const body = new Uint8Array(await res.arrayBuffer());
    expect(receipt.bodyHash).toEqual(await sha256(body));
    expect((JSON.parse(new TextDecoder().decode(body)) as { token_type: string }).token_type).toBe("Bearer");
  });

  it("a 503 after the gate admitted the lease carries no receipt", async () => {
    const { request } = await signedTokenRequest(FORM);
    const refusing: Env["NOTME_JWT"] = {
      async signJwt() { return { ok: false, code: "ISSUER_NOT_DELEGATED", message: "refused" }; },
      async issuerPublicKey() { return { ok: false, code: "unused", message: "unused" }; },
    };

    const res = await new WellKnownIdentityBridgeRoute(manifest).handle(request, receiptEnv(key.setting, refusing));

    expect(res.status).toBe(503);
    expect((await res.json() as Record<string, unknown>).error).toBe("temporarily_unavailable");
    expect(res.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
  });

  it("a lease the gate refuses is answered with no receipt", async () => {
    // The lease signs one form and the request carries another, so its
    // signature does not verify over the bytes sent.
    const { request } = await signedTokenRequest(FORM);
    const sent = new Request(request.url, {
      method:  "POST",
      headers: request.headers,
      body:    `${FORM}&audience=https%3A%2F%2Frp.example`,
    });

    const res = await new WellKnownIdentityBridgeRoute(manifest).handle(sent, receiptEnv(key.setting, await tokenSigner()));

    expect(res.status).toBe(401);
    expect((await res.json() as Record<string, unknown>).error).toBe("invalid_client");
    expect(res.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
  });
});

// ── base64 helpers (test-local) ───────────────────────────────────────────

function b64Encode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function b64UrlDecode(s: string): Uint8Array {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/")
    + "===".slice((s.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

describe("JWKS publishes the key that SIGNS, not a copy of it", () => {
  // The property the delegated path exists for. A signer that holds a key of
  // its own is asked for it, and no setting holds a copy: the actor's binding
  // holds the actor's master key, which signs no token.
  const signerServing = (publicRawB64: string): Env["NOTME_JWT"] => ({
    async signJwt() {
      return { ok: true as const, signature: new Uint8Array(64), kid: "d" };
    },
    async issuerPublicKey() {
      return { ok: true as const, publicRawB64, kid: "d" };
    },
  });
  const jwks = (jwtSigner: Env["NOTME_JWT"], extras: Record<string, string | null> = {}, init: RequestInit = {}) =>
    new WellKnownIdentityBridgeRoute(makeManifest()).handle(makeReq(IDENTITY_BRIDGE_PATHS.jwks, init), envWith(extras, jwtSigner));

  it("serves the signer's key, under the actor's fingerprint, beside the actor's own key or none", async () => {
    for (const bound of [ACTOR_KEY_B64, ""]) {
      const res = await jwks(signerServing(OTHER_KEY_B64), { INTERLACE_MASTER_PUBKEY: bound });
      expect(res.status).toBe(200);
      const { keys } = await res.json() as { keys: { x: string; kid: string }[] };
      expect(keys.map(({ x, kid }) => ({ x, kid }))).toEqual([{ x: OTHER_KEY_B64URL, kid: ACTOR_FINGERPRINT }]);
    }
  });

  it("answers a reader that holds the signer's key with a 304, and with the page once the signer has another", async () => {
    const held = (await jwks(signerServing(OTHER_KEY_B64))).headers.get("etag") ?? "";
    const holding = { headers: { "if-none-match": held } };
    expect((await jwks(signerServing(OTHER_KEY_B64), {}, holding)).status).toBe(304);

    const res = await jwks(signerServing(ACTOR_KEY_B64), {}, holding);
    expect(res.status).toBe(200);
    const { keys } = await res.json() as { keys: { x: string }[] };
    expect(keys.map(({ x }) => x)).toEqual([ACTOR_KEY_B64URL]);
  });

  it("503s rather than publishing the master when the signer refuses", async () => {
    // Falling back to the actor's key here would publish the MASTER while
    // notme signs delegated, wearing a 200.
    const res = await jwks({
      async signJwt() { return { ok: false as const, code: "ISSUER_NOT_DELEGATED", message: "no" }; },
      async issuerPublicKey() { return { ok: false as const, code: "ISSUER_NOT_DELEGATED", message: "no" }; },
    });
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("jwks: issuer not delegated");
  });

  it("503s rather than publishing the master when the signer throws", async () => {
    const res = await jwks({
      async signJwt(): Promise<never> { throw new Error("down"); },
      async issuerPublicKey(): Promise<never> { throw new Error("down"); },
    });
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("jwks: signer unreachable");
  });

  it.each([
    ["not base64", "not a key!", "the signer's key is not base64 (RFC 4648 §4 or §5)"],
    ["of another length", "bm90LWEta2V5", "the signer's key is 9 bytes, and an Ed25519 public key is 32"],
  ])("503s when the signer serves a key that is %s, logged with none of its text", async (_what, served, message) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await jwks(signerServing(served));
      expect(res.status).toBe(503);
      expect(await res.text()).toBe("jwks: signer key malformed");
      const logged = warn.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown);
      expect(logged).toEqual([
        { target: "jwks", op: "issuer_public_key", outcome: "signer_key_malformed", err: { type: "RangeError", message } },
      ]);
      expect(JSON.stringify(logged).includes(served)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("publishes the actor's own key only when NO signer is bound", async () => {
    // The pre-delegation deployment shape, still supported.
    const res = await jwks(undefined);
    expect(res.status).toBe(200);
    const { keys } = await res.json() as { keys: { x: string }[] };
    expect(keys.map(({ x }) => x)).toEqual([ACTOR_KEY_B64URL]);
  });
});
