// SPDX-License-Identifier: AGPL-3.0-or-later
//
// authenticateBundleRequest (ADR-0047 §20) — tested against REAL notme wire
// format: an EdDSA at+jwt token + an ES256 EC DPoP proof + an EC cnf.jkt
// (cloister-0ae913). The crypto verify itself is notme's SDK
// (`@agentic-research/dpop`, tested in notme); these tests exercise CLOISTER's
// composition — the audience/issuer/scope pins, that a forged token or proof is
// refused, and the §20.9 token-or-deny + §20.10 sub cross-check.

import { describe, it, expect, beforeAll } from "vitest";
import { authenticateBundleRequest, type BundleAuthContext } from "../../src/routes/bundle-auth.ts";
import { grantedScopes, scopeGrants, deriveSubjectFp } from "../../src/routes/bundle-token-verify.ts";
import { scopeOf } from "../../src/routes/lease-scope.ts";
import { base64UrlEncode } from "../../src/wire/base64.ts";
import { generateEd25519, generateP256, rawEd25519Pub, jktOf, mintToken, buildProof } from "./dpop-fixtures.ts";

const SUB = "rosary";
const AUD = "cloister";
const ISS = "https://auth.notme.bot";
const NEED = scopeOf("vault", ["proxy", "anthropic"]);
const SCOPE = NEED.text;
const HTM = "POST";
const HTU = "https://cloister.example/vault/anthropic";

let edKp: CryptoKeyPair; // notme token-signing key
let notmePub: Uint8Array;
let ec: { keyPair: CryptoKeyPair; jwk: JsonWebKey }; // client DPoP key
let jkt: string;

beforeAll(async () => {
  edKp = await generateEd25519();
  notmePub = await rawEd25519Pub(edKp);
  ec = await generateP256();
  jkt = await jktOf(ec.jwk);
});

function baseCtx(over: Partial<BundleAuthContext>): BundleAuthContext {
  return {
    token: null,
    proof: null,
    notmePub,
    resolvedKid: "9408457aefd071cec127c1f985399308", // the fixture mints with kid "9408457aefd071cec127c1f985399308" (dpop-fixtures.ts)
    expectedSub: SUB,
    audience: AUD,
    requiredScope: NEED,
    issuer: ISS,
    htm: HTM,
    htu: HTU,
    checkAndRecordJti: () => false,
    isRevoked: () => false,
    ...over,
  };
}

const validToken = (over = {}) =>
  mintToken({ signingKey: edKp.privateKey, sub: SUB, jkt, scope: SCOPE, audience: AUD, issuer: ISS, ...over });
const validProof = (token: string, over = {}) =>
  buildProof({ accessToken: token, keyPair: ec.keyPair, jwk: ec.jwk, htm: HTM, htu: HTU, ...over });

async function validCredentials(tokenOverrides = {}, proofOverrides = {}) {
  const token = await validToken(tokenOverrides);
  const proof = await validProof(token, proofOverrides);
  return { token, proof };
}

/** A compact JWS's signed part, and its signature. */
function splitSignature(jws: string): [signed: string, signature: string] {
  const end = jws.lastIndexOf(".");
  return [jws.slice(0, end), jws.slice(end + 1)];
}

describe("authenticateBundleRequest — real notme format (ES256 proof + EdDSA token)", () => {
  it("valid token + proof → ok, subjectFp derived from the verified sub", async () => {
    const r = await authenticateBundleRequest(baseCtx(await validCredentials()));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.sub).toBe(SUB);
      expect(r.subjectFp).toBe(await deriveSubjectFp(SUB));
    }
  });

  it("a token another key signed denies, though it says all a valid one does (§20.1)", async () => {
    const forger = await generateEd25519();
    const r = await authenticateBundleRequest(baseCtx(await validCredentials({ signingKey: forger.privateKey })));
    expect(r).toEqual({ ok: false, reason: "dpop-verify" });
  });

  it("a token's signature is checked as notme's Ed25519, whatever algorithm its header names (§20.1)", async () => {
    // One with no signature, and one a holder of notme's public key, which
    // notme publishes, makes with it as an HMAC key.
    const [unsigned] = splitSignature(await validToken({ headerOverrides: { alg: "none" } }));
    const [signed] = splitSignature(await validToken({ headerOverrides: { alg: "HS256" } }));
    const hmacKey = await crypto.subtle.importKey(
      "raw", notmePub as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
    );
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(signed)));
    for (const token of [`${unsigned}.`, `${signed}.${base64UrlEncode(mac)}`]) {
      const r = await authenticateBundleRequest(baseCtx({ token, proof: await validProof(token) }));
      expect(r).toEqual({ ok: false, reason: "dpop-verify" });
    }
  });

  it("§20.9 — no token denies (token-or-deny, no positional fallthrough)", async () => {
    const r = await authenticateBundleRequest(
      baseCtx({
        token: null,
        proof: await buildProof({ keyPair: ec.keyPair, jwk: ec.jwk, htm: HTM, htu: HTU }),
      }),
    );
    expect(r).toEqual({ ok: false, reason: expect.stringContaining("token-or-deny") });
  });

  it("no dpop proof denies", async () => {
    const r = await authenticateBundleRequest(baseCtx({ token: await validToken(), proof: null }));
    expect(r).toEqual({ ok: false, reason: "no dpop proof" });
  });

  it("§20.10 — token.sub != expectedSub denies (cross-bundle substitution)", async () => {
    const credentials = await validCredentials({ sub: "mache" });
    const r = await authenticateBundleRequest(
      baseCtx({ ...credentials, expectedSub: SUB }),
    );
    expect(r).toEqual({ ok: false, reason: expect.stringContaining("sub mismatch") });
  });

  it("accepts a space-delimited multi-scope token that contains the required scope", async () => {
    const r = await authenticateBundleRequest(
      baseCtx(await validCredentials({ scope: "vault:read vault:proxy:anthropic openid" })),
    );
    expect(r.ok).toBe(true);
  });

  it("nbf in the future denies (not-yet-valid)", async () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const r = await authenticateBundleRequest(
      baseCtx(await validCredentials({ nbfOverride: future })),
    );
    expect(r).toEqual({ ok: false, reason: "not yet valid" });
  });

  it("wrong token typ denies (cross-token-type confusion)", async () => {
    const r = await authenticateBundleRequest(
      baseCtx(await validCredentials({ headerOverrides: { typ: "JWT" } })),
    );
    expect(r).toEqual({ ok: false, reason: "typ" });
  });

  it("missing kid denies (revocation must not no-op on undefined)", async () => {
    const r = await authenticateBundleRequest(
      baseCtx(await validCredentials({ omitKid: true })),
    );
    expect(r).toEqual({ ok: false, reason: "kid" });
  });

  it("header kid != the kid that resolved notmePub denies (cloister-9fbec8 revocation binding)", async () => {
    // Attacker signs with the verifying key but points the header kid at a
    // different (non-revoked) kid. Both are valid-shape 128-bit kids, so the
    // denial is the parity check, not the shape guard.
    const credentials = await validCredentials({ headerOverrides: { kid: "ffffffffffffffffffffffffffffffff" } });
    const r = await authenticateBundleRequest(
      baseCtx({ ...credentials, resolvedKid: "9408457aefd071cec127c1f985399308" }),
    );
    expect(r).toEqual({ ok: false, reason: expect.stringContaining("kid mismatch") });
  });

  it("malformed kid shape denies (ADR-012 R4 — not a jkt / full hash / case-variant)", async () => {
    // A kid must be lowercase hex, 16 or 32 chars. A base64url jkt, an
    // uppercased value, or arbitrary text is rejected BEFORE the parity check
    // so it can never be smuggled into a kid-keyed comparison.
    for (const bad of ["other-kid", "9408457AEFD071CEC127C1F985399308", "not_hex_at_all!!", "abc"]) {
      const credentials = await validCredentials({ headerOverrides: { kid: bad } });
      const r = await authenticateBundleRequest(
        baseCtx({ ...credentials, resolvedKid: bad }),
      );
      expect(r).toEqual({ ok: false, reason: expect.stringContaining("kid shape") });
    }
  });

  it("legacy 64-bit (16-hex) kid passes the shape guard during migration", async () => {
    // A 16-hex kid is accepted at the shape gate (it reaches the parity check
    // and fails THAT, not the shape guard) — proving the 64→128 transition
    // isn't broken. signet-3723b6 tightens this to 32-only at the flag-day.
    const credentials = await validCredentials({ headerOverrides: { kid: "9408457aefd071ce" } });
    const r = await authenticateBundleRequest(baseCtx({ ...credentials, resolvedKid: "ffffffffffffffff" }));
    expect(r).toEqual({ ok: false, reason: expect.stringContaining("kid mismatch") });
  });

  it("audience mismatch denies (confused-deputy defense)", async () => {
    const r = await authenticateBundleRequest(
      baseCtx(await validCredentials({ audience: "someone-else" })),
    );
    expect(r).toEqual({ ok: false, reason: "audience" });
  });

  it("multi-audience token denies even when it CONTAINS the expected aud", async () => {
    // cloister is deliberately stricter than the SDK here. RFC 7519
    // (and `validateClaims`) accept an `aud` array if ANY element matches; a
    // token minted for cloister AND another resource server is precisely the
    // confused-deputy shape the bundle path exists to reject. Pinning it means
    // a later SDK cannot silently relax it back to SDK semantics.
    const r = await authenticateBundleRequest(
      baseCtx(await validCredentials({ audience: [AUD, "someone-else"] })),
    );
    expect(r).toEqual({ ok: false, reason: "audience" });
  });

  it("nbf inside the clock-skew window is ACCEPTED (60s tolerance restored)", async () => {
    // This test previously asserted the opposite. The notme-dffc5c re-vendor
    // moved the nbf check into the SDK, which defaults to zero tolerance, and
    // silently dropped the `nbf > now + 60` allowance this file used to carry.
    // notme mints `nbf: iat` on EVERY access token, so any negative clock skew
    // between issuer and verifier denied a legitimate token — fail-closed, but
    // a real availability regression.
    //
    // notme-18450e exposed `clockTolerance` on VerifyDPoPOptions; bundle-auth
    // passes 60. The assertion flip IS the fix landing: a test that pinned a
    // known-wrong behavior is only useful if it fails when the behavior is
    // corrected.
    const skewed = Math.floor(Date.now() / 1000) + 30;
    const r = await authenticateBundleRequest(
      baseCtx(await validCredentials({ nbfOverride: skewed })),
    );
    expect(r.ok).toBe(true);
  });

  it("nbf beyond the tolerance window still denies", async () => {
    // The tolerance is bounded, not disabled — an hour into the future is
    // still not-yet-valid.
    const far = Math.floor(Date.now() / 1000) + 3600;
    const r = await authenticateBundleRequest(
      baseCtx(await validCredentials({ nbfOverride: far })),
    );
    expect(r).toEqual({ ok: false, reason: "not yet valid" });
  });

  it("issuer mismatch denies", async () => {
    const r = await authenticateBundleRequest(
      baseCtx(await validCredentials({ issuer: "https://evil.example" })),
    );
    expect(r).toEqual({ ok: false, reason: "issuer" });
  });

  it("insufficient scope denies", async () => {
    const credentials = await validCredentials();
    const r = await authenticateBundleRequest(
      baseCtx({ ...credentials, requiredScope: scopeOf("vault", ["proxy", "openai"]) }),
    );
    expect(r).toEqual({ ok: false, reason: "scope" });
  });

  it("wildcard '*' admin scope on a bundle token denies (specific guard, not generic scope-miss)", async () => {
    // Asserts the dedicated admin-forbid branch fires — a bare ok:false here would
    // also pass if the guard were deleted (scopeGrants('*',req) already returns false).
    const r = await authenticateBundleRequest(
      baseCtx(await validCredentials({ scope: "vault:read *" })),
    );
    expect(r).toEqual({ ok: false, reason: expect.stringContaining("wildcard/admin") });
  });

  it("replayed proof jti denies", async () => {
    const credentials = await validCredentials();
    const r = await authenticateBundleRequest(
      baseCtx({ ...credentials, checkAndRecordJti: () => true }),
    );
    expect(r).toEqual({ ok: false, reason: "replay (jti seen)" });
  });

  it("atomically records a fresh proof and rejects concurrent reuse", async () => {
    const credentials = await validCredentials();
    const seen = new Set<string>();
    const checkAndRecordJti = (proofJti: string) => {
      if (seen.has(proofJti)) return true;
      seen.add(proofJti);
      return false;
    };

    const results = await Promise.all([
      authenticateBundleRequest(baseCtx({ ...credentials, checkAndRecordJti })),
      authenticateBundleRequest(baseCtx({ ...credentials, checkAndRecordJti })),
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, reason: "replay (jti seen)" }]);
  });

  it("does not record a proof jti until stateless validation succeeds", async () => {
    const token = await validToken();
    const proof = await validProof(token, { htu: "https://cloister.example/vault/evil" });
    let calls = 0;

    const r = await authenticateBundleRequest(
      baseCtx({
        token,
        proof,
        checkAndRecordJti: () => {
          calls += 1;
          return false;
        },
      }),
    );

    expect(r.ok).toBe(false);
    expect(calls).toBe(0);
  });

  it("requires ath bound to the exact compact access-token bytes", async () => {
    const token = await validToken();
    const proof = await buildProof({ keyPair: ec.keyPair, jwk: ec.jwk, htm: HTM, htu: HTU });
    const r = await authenticateBundleRequest(baseCtx({ token, proof }));
    expect(r).toEqual({ ok: false, reason: "ath missing" });
  });

  it("rejects a proof whose ath was computed from another valid token", async () => {
    const token = await validToken();
    const otherToken = await validToken();
    const proof = await validProof(otherToken);
    const r = await authenticateBundleRequest(baseCtx({ token, proof }));
    expect(r).toEqual({ ok: false, reason: "ath mismatch" });
  });

  it("keeps HTTP method tokens case-sensitive", async () => {
    const token = await validToken();
    const proof = await validProof(token, { htm: "post" });
    const r = await authenticateBundleRequest(baseCtx({ token, proof }));
    expect(r).toEqual({ ok: false, reason: "dpop-verify" });
  });

  it("matches htu after removing request query and fragment", async () => {
    const credentials = await validCredentials();
    const r = await authenticateBundleRequest(
      baseCtx({ ...credentials, htu: `${HTU}?page=2#ignored` }),
    );
    expect(r.ok).toBe(true);
  });

  it("rejects proof iat outside the fixed 60-second freshness window", async () => {
    const token = await validToken();
    const proof = await validProof(token, {
      payloadOverrides: { iat: Math.floor(Date.now() / 1000) - 61 },
    });
    const r = await authenticateBundleRequest(baseCtx({ token, proof }));
    expect(r).toEqual({ ok: false, reason: "dpop-verify" });
  });

  it("revoked signing key denies", async () => {
    const credentials = await validCredentials();
    const r = await authenticateBundleRequest(
      baseCtx({ ...credentials, isRevoked: () => true }),
    );
    expect(r).toEqual({ ok: false, reason: "revoked" });
  });

  it("proof key not bound to the token's cnf.jkt denies (§20.2 proof-of-possession)", async () => {
    const other = await generateP256(); // a different proof key than the token's jkt
    const token = await validToken();
    const r = await authenticateBundleRequest(
      baseCtx({
        token,
        proof: await buildProof({
          accessToken: token,
          keyPair: other.keyPair,
          jwk: other.jwk,
          htm: HTM,
          htu: HTU,
        }),
      }),
    );
    expect(r.ok).toBe(false);
  });

  it("a proof that names the token's key and is signed by another denies (§20.2 proof-of-possession)", async () => {
    // The key's thumbprint is the token's cnf.jkt: only the signature is not its own.
    const other = await generateP256();
    const token = await validToken();
    const proof = await validProof(token, { keyPair: other.keyPair });
    const r = await authenticateBundleRequest(baseCtx({ token, proof }));
    expect(r).toEqual({ ok: false, reason: "dpop-verify" });
  });

  it("htu mismatch denies (RFC 9449 request binding)", async () => {
    const token = await validToken();
    const proof = await validProof(token, { htu: "https://cloister.example/vault/evil" });
    const r = await authenticateBundleRequest(baseCtx({ token, proof }));
    expect(r.ok).toBe(false);
  });

  it("expired token denies", async () => {
    const past = Math.floor(Date.now() / 1000) - 1000;
    const credentials = await validCredentials({ expOverride: past, iatOverride: past - 300 });
    const r = await authenticateBundleRequest(baseCtx(credentials));
    expect(r.ok).toBe(false);
  });
});

describe("policy helpers", () => {
  it("scopeGrants: a granted scope covers the need by the lease scope grammar, component by component", () => {
    const openai = scopeOf("vault", ["proxy", "openai"]);
    expect(scopeGrants("vault:proxy:anthropic", NEED)).toBe(true);
    expect(scopeGrants("vault:proxy:*", NEED)).toBe(true);
    expect(scopeGrants("vault:*:*", NEED)).toBe(true);
    expect(scopeGrants("vault:proxy:anthropic", openai)).toBe(false);
    expect(scopeGrants("openid vault:proxy:openai", openai)).toBe(true);
    // A vault scope has two components, so `vault:*` is no scope, and grants nothing;
    // no prefix of a scope's text is compared (SCOPES.md §3).
    expect(scopeGrants("vault:*", NEED)).toBe(false);
    expect(scopeGrants("vault:proxy:anthro*", NEED)).toBe(false);
    // So `vault:proxy:anthropic:admin`, with three, is no scope either (threat
    // model §20.4), and `vault:proxy:*` covers every service's need, a name that
    // holds ":" included, and a need of no other kind.
    expect(scopeGrants("vault:proxy:anthropic:admin", NEED)).toBe(false);
    expect(scopeGrants("vault:proxy:*", scopeOf("vault", ["proxy", "anthropic:admin"]))).toBe(true);
    expect(scopeGrants("vault:proxy:*", scopeOf("oci", ["proxy", "anthropic"]))).toBe(false);
    // Scope-tokens are one space apart (RFC 6749 §3.3): a tab is in no scope.
    expect(scopeGrants("openid\tvault:proxy:anthropic", NEED)).toBe(false);
  });

  it("grantedScopes reads each scope-token by the grammar and leaves out another vocabulary's", () => {
    expect(grantedScopes("vault:read vault:proxy:anthropic openid *").map((s) => s.text))
      .toEqual(["vault:proxy:anthropic", "*"]);
    expect(grantedScopes("")).toEqual([]);
  });

  it("deriveSubjectFp is sha256:<12-hex> and stable", async () => {
    const fp = await deriveSubjectFp("rosary");
    expect(fp).toMatch(/^sha256:[0-9a-f]{24}$/);
    expect(await deriveSubjectFp("rosary")).toBe(fp);
  });
});
