/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import leaseCounterVectors from "../../interlace-spec/0.1.0/test-vectors/lease-counter.json";
import {
  ERR_BAD_REQUEST_SIG,
  ERR_CA_UNAVAILABLE,
  ERR_EPOCH_MISMATCH,
  ERR_SCOPE_DENIED,
  ERR_UNAUTHENTICATED,
  certFingerprint,
  leaseErrorResponse,
  LEASE_HEADERS,
  parseAuthHeaders,
  verifyAndUpsertLease,
  type Asked,
} from "../../src/routes/lease-middleware.ts";
import { LEASE_ALONE, scopeOf } from "../../src/routes/lease-scope.ts";
import type { CABundle } from "../../src/storage/ca-bundle-cache.ts";
import { hexEncode } from "../../src/wire/hex.ts";
import {
  CERT_ADMIN_B64,
  CERT_FULL_B64,
  CERT_MINIMAL_B64,
  CERT_WRONG_MASTER_B64,
  EPHEMERAL_PUBKEY_B64,
  MASTER_PUBKEY_B64_STD,
  NOT_AFTER,
  NOT_BEFORE,
  SAMPLE_BODY_JSON,
  SAMPLE_METHOD,
  SAMPLE_NEAR_NA_NONCE_B64,
  SAMPLE_NEAR_NA_SIG_B64,
  SAMPLE_NEAR_NA_TS_MS,
  SAMPLE_NEAR_NB_NONCE_B64,
  SAMPLE_NEAR_NB_SIG_B64,
  SAMPLE_NEAR_NB_TS_MS,
  SAMPLE_NONCE_B64,
  SAMPLE_SIG_B64,
  SAMPLE_TS_MS,
  SAMPLE_URL,
} from "../wire/fixtures/cert-chain.ts";
import { makeRootKey } from "../helpers/ca-bundle.ts";
import { testAuthority, windowAt } from "../helpers/lease-cert.ts";
import { leaseCheck } from "../helpers/lease-check.ts";
import { otherEncodings } from "../helpers/other-encodings.ts";
import { signedRequest, DEFAULT_NOW_MS, GOLDEN_POLICY } from "../helpers/signed-request.ts";

// ── Fixture helpers ──────────────────────────────────────────────────────

function b64(bytes: number[] | Uint8Array): string {
  const arr = Array.isArray(bytes) ? new Uint8Array(bytes) : bytes;
  let bin = "";
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A text's UTF-8 bytes: a body as the lease signs it. */
function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function makeReq(headers: Record<string, string> = {}, options: RequestInit = {}): Request {
  return new Request("http://x/mcp", { method: "POST", headers, ...options });
}

const VALID_CERT_B64  = b64(new Uint8Array(64).fill(0xAB));
const VALID_SIG_B64   = b64(new Uint8Array(64).fill(0xCD));
const VALID_NONCE_B64 = b64(new Uint8Array(16).fill(0xEF));

function validHeaders(): Record<string, string> {
  return {
    "authorization":  `Signet ${VALID_CERT_B64}`,
    "x-signet-sig":   VALID_SIG_B64,
    "x-signet-ts":    "1700000000000",
    "x-signet-nonce": VALID_NONCE_B64,
  };
}

// ── parseAuthHeaders ─────────────────────────────────────────────────────
//
// The cases are LLO's credential-isolation/v1 envelope vectors
// (`adversarial-malformed-envelope.json` at LLO 484eff73) and the reference
// validator's checks, with the canonical-text cases each check implies.

/** `valid` with its last character changed to `last`: the same bytes, written with stray bits. */
function strayBits(valid: string, last: string): string {
  return valid.slice(0, -1) + last;
}

describe("parseAuthHeaders", () => {
  it("parses all four headers when present and well-formed", () => {
    const req = makeReq(validHeaders());
    const result = parseAuthHeaders(req);
    if ("kind" in result) throw new Error(`expected ParsedAuthHeaders, got ${result.kind}`);
    expect(result.certDer.length).toBe(64);
    expect(result.sig.length).toBe(64);
    expect(result.tsText).toBe("1700000000000");
    expect(result.ts).toBe(1_700_000_000_000);
    expect(result.nonce.length).toBe(16);
  });

  it("names a missing header, in the reference validator's order", () => {
    for (const header of LEASE_HEADERS) {
      const h = validHeaders();
      delete h[header.toLowerCase()];
      expect(parseAuthHeaders(makeReq(h))).toEqual({ kind: "missing_required_header", header });
    }
    // With several missing, the first in the order is named.
    expect(parseAuthHeaders(makeReq({}))).toEqual({ kind: "missing_required_header", header: "Authorization" });
    const h = validHeaders();
    delete h["x-signet-ts"];
    delete h["x-signet-nonce"];
    expect(parseAuthHeaders(makeReq(h))).toEqual({ kind: "missing_required_header", header: "X-Signet-Nonce" });
  });

  it("reads a header that is present but empty as malformed, not missing", () => {
    for (const [header, kind] of [
      ["x-signet-nonce", "malformed_nonce"],
      ["x-signet-ts", "malformed_ts"],
      ["x-signet-sig", "malformed_sig"],
      ["authorization", "malformed_cert"],
    ] as const) {
      const h = validHeaders();
      h[header] = "";
      expect(parseAuthHeaders(makeReq(h))).toEqual({ kind });
    }
  });

  it("refuses a nonce of fewer than 16 bytes", () => {
    const h = validHeaders();
    h["x-signet-nonce"] = b64(new Uint8Array(15).fill(0xEF));
    expect(parseAuthHeaders(makeReq(h))).toEqual({ kind: "malformed_nonce" });
  });

  it("refuses a nonce written any way but its one base64url text", () => {
    const bytes = new Uint8Array(16).fill(0xEF);
    for (const text of [
      `${VALID_NONCE_B64}==`,                       // padded
      btoa(String.fromCharCode(...bytes)),         // standard alphabet, padded
      strayBits(VALID_NONCE_B64, "x"),             // the same bytes, a stray bit set
      `${VALID_NONCE_B64.slice(0, 11)} ${VALID_NONCE_B64.slice(11)}`, // a space inside
      `${VALID_NONCE_B64}AAA`,                     // a length no bytes are written in
    ]) {
      const h = validHeaders();
      h["x-signet-nonce"] = text;
      expect(parseAuthHeaders(makeReq(h)), text).toEqual({ kind: "malformed_nonce" });
    }
  });

  it("refuses a timestamp written any way but the one decimal text of its value", () => {
    for (const text of [
      "1.7e12",            // LLO's vector: an exponent
      "1700000000000.0",   // a point
      "01700000000000",    // a leading zero
      "+1700000000000",    // a sign
      "1700000000000abc",  // trailing text, which a prefix parse reads as 1700000000000
      "1_700_000_000_000", // separators
      "0x18BCFE56800",     // hex
      "yesterday",
      "0",
      "-100",
      "9007199254740993",  // past Number.MAX_SAFE_INTEGER: no number holds it exactly
    ]) {
      const h = validHeaders();
      h["x-signet-ts"] = text;
      expect(parseAuthHeaders(makeReq(h)), text).toEqual({ kind: "malformed_ts" });
    }
  });

  it("refuses a signature that is not 64 bytes, or not its one base64url text", () => {
    for (const text of [
      b64(new Uint8Array(63).fill(0xCD)),
      b64(new Uint8Array(65).fill(0xCD)),
      `${VALID_SIG_B64}==`,
      strayBits(VALID_SIG_B64, "R"),               // the same bytes, a stray bit set
    ]) {
      const h = validHeaders();
      h["x-signet-sig"] = text;
      expect(parseAuthHeaders(makeReq(h)), text).toEqual({ kind: "malformed_sig" });
    }
  });

  it("refuses a certificate not written `Signet <base64url>`", () => {
    for (const text of [
      `Bearer ${VALID_CERT_B64}`,          // another scheme
      `signet ${VALID_CERT_B64}`,          // the scheme is case-sensitive (§3.1)
      `Signet  ${VALID_CERT_B64}`,         // two spaces
      `Signet\t${VALID_CERT_B64}`,         // a tab
      VALID_CERT_B64,                       // no scheme
      "Signet",                             // no certificate
      `Signet ${VALID_CERT_B64}==`,        // padded
      `Signet ${strayBits(VALID_CERT_B64, "x")}`, // the same bytes, a stray bit set
      "Signet not!valid!base64!@#",
    ]) {
      const h = validHeaders();
      h["authorization"] = text;
      expect(parseAuthHeaders(makeReq(h)), text).toEqual({ kind: "malformed_cert" });
    }
  });

  it("checks the headers in the reference validator's order: nonce, timestamp, signature, certificate", () => {
    const h = validHeaders();
    h["x-signet-nonce"] = "AAAA";
    h["x-signet-ts"] = "1.7e12";
    h["x-signet-sig"] = "AAAA";
    h["authorization"] = "Bearer x";
    expect(parseAuthHeaders(makeReq(h))).toEqual({ kind: "malformed_nonce" });
    h["x-signet-nonce"] = VALID_NONCE_B64;
    expect(parseAuthHeaders(makeReq(h))).toEqual({ kind: "malformed_ts" });
    h["x-signet-ts"] = "1700000000000";
    expect(parseAuthHeaders(makeReq(h))).toEqual({ kind: "malformed_sig" });
    h["x-signet-sig"] = VALID_SIG_B64;
    expect(parseAuthHeaders(makeReq(h))).toEqual({ kind: "malformed_cert" });
  });
});

// ── leaseErrorResponse ──────────────────────────────────────────────────

describe("leaseErrorResponse", () => {
  it("returns 401 for unauthenticated codes", async () => {
    expect(leaseErrorResponse(1, ERR_UNAUTHENTICATED, "test").status).toBe(401);
    expect(leaseErrorResponse(1, ERR_BAD_REQUEST_SIG, "test").status).toBe(401);
  });

  it("returns 403 for scope_denied", async () => {
    const res = leaseErrorResponse(1, ERR_SCOPE_DENIED, "scope mismatch");
    expect(res.status).toBe(403);
  });

  it("returns 503 for ca_unavailable / epoch_mismatch", async () => {
    expect(leaseErrorResponse(1, ERR_CA_UNAVAILABLE, "test").status).toBe(503);
    expect(leaseErrorResponse(1, ERR_EPOCH_MISMATCH, "test").status).toBe(503);
  });

  it("body is JSON-RPC error envelope with the right code", async () => {
    const res = leaseErrorResponse("req-123", ERR_SCOPE_DENIED, "scope mismatch");
    const body = await res.json() as { jsonrpc: string; id: string; error: { code: number; message: string } };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBe("req-123");
    expect(body.error.code).toBe(ERR_SCOPE_DENIED);
    expect(body.error.message).toBe("scope mismatch");
  });
});

// ── certFingerprint ─────────────────────────────────────────────────────

describe("certFingerprint", () => {
  it("produces a 64-char hex digest", async () => {
    const fp = await certFingerprint(new Uint8Array([1, 2, 3]));
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is deterministic", async () => {
    const a = await certFingerprint(new Uint8Array([1, 2, 3]));
    const b = await certFingerprint(new Uint8Array([1, 2, 3]));
    expect(a).toBe(b);
  });

  it("changes when input changes", async () => {
    const a = await certFingerprint(new Uint8Array([1, 2, 3]));
    const b = await certFingerprint(new Uint8Array([1, 2, 4]));
    expect(a).not.toBe(b);
  });
});

// ── verifyAndUpsertLease (full integration) ─────────────────────────────
//
// Exercises the un-stubbed orchestrator end-to-end with a real wasm
// cert-chain verifier, real Web Crypto Ed25519 signature check, real CA
// bundle, and a real workerd TRUST_STORE binding. The fixture
// (test/wire/fixtures/cert-chain.ts) provides a cert + sample request +
// pre-computed Ed25519 signature; same cert + sig used here as the
// happy-path baseline, mutated for unhappy paths.

function makeBundle(overrides: Partial<CABundle> = {}): CABundle {
  return {
    epoch:    7,
    seqno:    1,
    keys:     { active: MASTER_PUBKEY_B64_STD },
    keyId:    "active",
    issuedAt: 1_700_000_050,
    signature: "",  // not verified at this layer
    ...overrides,
  };
}

// The SAMPLE_* envelopes carry CERT_ADMIN, whose scope is "*": every
// certificate in the fixture holds the one ephemeral key the SAMPLE_*
// signatures were made with, and CERT_FULL's scope is 0.1.0's, which no
// scope the grammar reads is (SCOPES.md §2). A test of a narrower scope
// mints its certificate (`testAuthority`).
function happyHeaders(): Record<string, string> {
  return {
    "authorization":  `Signet ${CERT_ADMIN_B64}`,
    "x-signet-sig":   SAMPLE_SIG_B64,
    "x-signet-ts":    String(SAMPLE_TS_MS),
    "x-signet-nonce": SAMPLE_NONCE_B64,
  };
}

const SAMPLE_PARAMS = {
  name: "bead_create",
  arguments: { repo: "/repos/foo" },
} as const;

// What the SAMPLE_* request (a bead_create call for /repos/foo) needs of a lease.
const SAMPLE_NEED = scopeOf("tool", ["bead_create", "/repos/foo"]);

// The SAMPLE_* request's body, as its bytes.
const SAMPLE_BODY = utf8(SAMPLE_BODY_JSON);

// The bytes the caller signed for the SAMPLE_* request (interlace-spec 0.1.0
// §3.2), written from the fixture rather than by canonicalRequestBytes.
const SAMPLE_SIGNED_BYTES = new TextEncoder().encode(
  `${SAMPLE_METHOD}\n${SAMPLE_URL}\n${SAMPLE_TS_MS}\n${SAMPLE_NONCE_B64}\n${SAMPLE_BODY_JSON}`,
);

// Pick a `nowMs` inside [not_before, not_after] — used by the primary
// "happy" envelope (SAMPLE_TS_MS sits 100s into the validity window).
const HAPPY_NOW_MS = (NOT_BEFORE + 100) * 1000;

// "Edge" envelopes (SAMPLE_NEAR_NB / NA) are signed at the validity
// window boundary, so a `nowMs` 5s outside the validity window is still
// within ±60s of their `ts` — passes clock-skew, fails validity.
const NEAR_NB_HAPPY_NOW_MS = SAMPLE_NEAR_NB_TS_MS;            // inside cert validity
const NEAR_NB_PAST_NOW_MS  = (NOT_BEFORE - 5) * 1000;          // 5s before not_before, 10s skew
const NEAR_NA_HAPPY_NOW_MS = SAMPLE_NEAR_NA_TS_MS;            // inside cert validity
const NEAR_NA_FUTURE_NOW_MS = (NOT_AFTER + 5)  * 1000;         // 5s past not_after, 10s skew

// Reset replay-defense + counter state between tests. The fixture's
// SAMPLE_NONCE_B64 is reused by every happy-path test; without this,
// the first test recording its key and that nonce causes every
// subsequent test to be rejected as a replay (correct production
// behavior, hostile to test ergonomics).
beforeEach(async () => {
  const stub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
  await runInDurableObject(stub, async (_, state) => {
    state.storage.sql.exec("DELETE FROM seen_nonces");
    state.storage.sql.exec("DELETE FROM peer_lease_counters");
  });
});

describe("verifyAndUpsertLease", () => {
  it("happy path: full cert + valid sig + matching scope → VerifiedLease", async () => {
    const req  = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
    const body = SAMPLE_BODY;

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(),
      nowMs: HAPPY_NOW_MS,
    });

    if ("code" in result) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
    expect(result.peerFp).toBe("sha256:abc123def456");
    expect(result.scope).toBe("*");
    expect(result.epoch).toBe(7);
    expect(result.certFp).toMatch(/^[0-9a-f]{64}$/);
    expect(result.requestCanon).toEqual(SAMPLE_SIGNED_BYTES);
  });

  it("carries the bytes the caller signed, with its timestamp, not the gateway's clock", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(),
      nowMs: SAMPLE_TS_MS + 5_000, // the gateway reads the request 5 s after it was signed
    });

    if ("code" in result) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
    expect(result.requestCanon).toEqual(SAMPLE_SIGNED_BYTES);
  });

  it("rejects missing Authorization header → ERR_UNAUTHENTICATED (401)", async () => {
    const h = happyHeaders();
    delete h["authorization"];
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: h });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
    });

    expect(result).toEqual({
      code: ERR_UNAUTHENTICATED,
      message: "lease auth header malformed: missing_required_header Authorization",
    });
  });

  it("rejects cert minted by a different master → ERR_UNAUTHENTICATED", async () => {
    const h = happyHeaders();
    h["authorization"] = `Signet ${CERT_WRONG_MASTER_B64}`;
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: h });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_UNAUTHENTICATED });
    if ("code" in result) {
      expect(result.message).toMatch(/cert chain verify failed/i);
    }
  });

  it("rejects cert missing required Interlace claims (peer_fp/scope/epoch)", async () => {
    // CERT_MINIMAL has no Interlace extensions → all three optional fields
    // come back undefined. Phase 1 mandates them.
    const h = happyHeaders();
    h["authorization"] = `Signet ${CERT_MINIMAL_B64}`;
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: h });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_UNAUTHENTICATED });
    if ("code" in result) {
      expect(result.message).toMatch(/missing required Interlace claims/i);
    }
  });

  it("refuses a cert whose scope the grammar does not read as ERR_UNAUTHENTICATED, naming the rule it breaks", async () => {
    // CERT_FULL's scope is 0.1.0's `bead_create:/repos/foo`, which names
    // no kind SCOPES.md §2 defines. The certificate verifies; its claim
    // says nothing a request could be held to, so no request is admitted
    // under it, whatever it needs.
    const h = happyHeaders();
    h["authorization"] = `Signet ${CERT_FULL_B64}`;
    for (const need of [SAMPLE_NEED, LEASE_ALONE] as const) {
      const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: h });
      const result = await leaseCheck({
        policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
        need,
        env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
      });
      expect(result).toEqual({
        code: ERR_UNAUTHENTICATED,
        message: "cert scope is not a scope: its kind is none of tool, disclosure, oci, vault",
      });
    }
  });

  it("rejects cert with epoch ahead of bundle → ERR_EPOCH_MISMATCH (503)", async () => {
    // Cert claims epoch=7; serve bundle.epoch=5 (cert > bundle = "claims newer than reality").
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle({ epoch: 5 }), nowMs: HAPPY_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_EPOCH_MISMATCH });
  });

  it("rejects cert revoked (bundle.epoch > cert.epoch by more than rotation window)", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    // Bundle two epochs ahead, no prevKeyId → cert.epoch=7 invalid.
    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle({ epoch: 9 }), nowMs: HAPPY_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_EPOCH_MISMATCH });
  });

  it("accepts cert one epoch behind during rotation window (prevKeyId set)", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    // bundle.epoch = 8, but prevKeyId points to the same master that
    // signed our cert at epoch 7. cert.epoch=7 is accepted.
    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle({
        epoch: 8,
        keyId: "next",
        prevKeyId: "active",
        keys: { active: MASTER_PUBKEY_B64_STD, next: "AA".repeat(32) },  // rotated to a new key
      }),
      nowMs: HAPPY_NOW_MS,
    });

    if ("code" in result) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
    expect(result.epoch).toBe(7);
  });

  // An empty previous key id is an absent one (interlace-spec 0.1.0 §1.2):
  // the bundle's signed form writes both alike, so neither the key nor the
  // epoch before is taken for a bundle that names none.
  it("takes no previous key and no previous epoch from a bundle whose prevKeyId is empty", async () => {
    const next = (await makeRootKey()).publicKeyB64;
    const cases: Array<[Partial<CABundle>, number]> = [
      [{ keyId: "next", keys: { next, "": MASTER_PUBKEY_B64_STD } }, ERR_UNAUTHENTICATED],
      [{ epoch: 8 }, ERR_EPOCH_MISMATCH],
    ];
    for (const [over, code] of cases) {
      const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
      const result = await leaseCheck({
        policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
        need: SAMPLE_NEED,
        env, bundle: makeBundle({ prevKeyId: "", ...over }), nowMs: HAPPY_NOW_MS,
      });
      expect(result, JSON.stringify(Object.keys(over))).toMatchObject({ code });
    }
  });

  // A key id names a key the bundle lists, and no property an object has
  // whatever it lists.
  it("takes no key by a prevKeyId or a keyId the bundle lists none by, the names an object answers for among them", async () => {
    const next = (await makeRootKey()).publicKeyB64;
    for (const kid of ["old", "constructor", "toString", "__proto__"]) {
      for (const [bundle, code] of [
        [makeBundle({ keyId: "next", prevKeyId: kid, keys: { next } }), ERR_UNAUTHENTICATED],
        [makeBundle({ keyId: kid }), ERR_CA_UNAVAILABLE],
      ] as const) {
        const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
        const result = await leaseCheck({
          policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
          need: SAMPLE_NEED,
          env, bundle, nowMs: HAPPY_NOW_MS,
        });
        expect(result, `${bundle.keyId}, ${bundle.prevKeyId}`).toMatchObject({ code });
      }
    }
  });

  it("rejects when bundle has empty active key → ERR_CA_UNAVAILABLE (503)", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle({ keys: {} }),  // active key id present but key missing
      nowMs: HAPPY_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_CA_UNAVAILABLE });
  });

  it("rejects request before cert.not_before → ERR_UNAUTHENTICATED", async () => {
    // Use the NEAR_NB edge envelope: ts = (not_before + 5s); nowMs 5s
    // before not_before is 10s skew (inside ±60s clock-skew window) so
    // the validity-window check fires, not clock-skew.
    const headers = {
      "authorization":  `Signet ${CERT_ADMIN_B64}`,
      "x-signet-sig":   SAMPLE_NEAR_NB_SIG_B64,
      "x-signet-ts":    String(SAMPLE_NEAR_NB_TS_MS),
      "x-signet-nonce": SAMPLE_NEAR_NB_NONCE_B64,
    };
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs: NEAR_NB_PAST_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_UNAUTHENTICATED });
    if ("code" in result) expect(result.message).toMatch(/validity window/i);
  });

  it("rejects request after cert.not_after → ERR_UNAUTHENTICATED", async () => {
    // NEAR_NA edge envelope; same defense-in-depth setup as the not_before
    // test, just past the upper end.
    const headers = {
      "authorization":  `Signet ${CERT_ADMIN_B64}`,
      "x-signet-sig":   SAMPLE_NEAR_NA_SIG_B64,
      "x-signet-ts":    String(SAMPLE_NEAR_NA_TS_MS),
      "x-signet-nonce": SAMPLE_NEAR_NA_NONCE_B64,
    };
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs: NEAR_NA_FUTURE_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_UNAUTHENTICATED });
    if ("code" in result) expect(result.message).toMatch(/validity window/i);
  });

  it("accepts request at the edge of validity (NEAR_NB envelope, nowMs inside window)", async () => {
    // Sanity: confirm the edge fixture itself works inside the window.
    // Without this, a regression in clock-skew could pass the
    // "rejects before not_before" test for the wrong reason.
    const headers = {
      "authorization":  `Signet ${CERT_ADMIN_B64}`,
      "x-signet-sig":   SAMPLE_NEAR_NB_SIG_B64,
      "x-signet-ts":    String(SAMPLE_NEAR_NB_TS_MS),
      "x-signet-nonce": SAMPLE_NEAR_NB_NONCE_B64,
    };
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs: NEAR_NB_HAPPY_NOW_MS,
    });

    expect("code" in result).toBe(false);
  });

  it("rejects when canonical bytes don't match (different body) → ERR_BAD_REQUEST_SIG", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    // Body differs from what the signature was computed over → sig fails.
    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req,
      body: utf8('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bead_create","arguments":{"repo":"/repos/BAR"}}}'),
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_BAD_REQUEST_SIG });
  });

  it("rejects when timestamp header doesn't match the signed canonical → ERR_BAD_REQUEST_SIG", async () => {
    const h = happyHeaders();
    h["x-signet-ts"] = String(SAMPLE_TS_MS + 1);  // off by one ms
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: h });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_BAD_REQUEST_SIG });
  });

  it("refuses a timestamp written other than as signed, which a prefix parse reads as the signed value", async () => {
    // Each text reads as SAMPLE_TS_MS to Number.parseInt. The signed bytes
    // hold the header's text as sent, and the parse reads only the one text.
    for (const text of [`${SAMPLE_TS_MS}abc`, `0${SAMPLE_TS_MS}`, `${SAMPLE_TS_MS}.0`]) {
      const h = happyHeaders();
      h["x-signet-ts"] = text;
      const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: h });

      const result = await leaseCheck({
        policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
        need: SAMPLE_NEED,
        env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
      });

      expect(result, text).toEqual({ code: ERR_UNAUTHENTICATED, message: "lease auth header malformed: malformed_ts" });
    }
  });

  it("rejects scope mismatch — cert grants tool:bead_create:/repos/foo but request hits a different repo → ERR_SCOPE_DENIED (403)", async () => {
    // A certificate whose scope names the tool for /repos/foo, minted by an
    // authority made for the test, whose master the bundle names. The same
    // certificate admits the call for /repos/foo, so what refuses the call
    // for /repos/BAR is its scope.
    const authority = await testAuthority();
    const certB64 = await authority.mint({ scope: "tool:bead_create:/repos/foo" });
    const bundle = makeBundle({ keys: { active: authority.masterPubkeyB64Std } });
    const call = (repo: string) => signedRequest({
      body: utf8(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bead_create", arguments: { repo } } })),
      certB64,
    });

    const foo = await call("/repos/foo");
    const admitted = await leaseCheck({
      policy: GOLDEN_POLICY, req: foo.request, body: foo.body,
      need: scopeOf("tool", ["bead_create", "/repos/foo"]),
      env, bundle, nowMs: foo.nowMs,
    });
    if ("code" in admitted) throw new Error(`expected ok, got ${admitted.code}: ${admitted.message}`);
    expect(admitted.scope).toBe("tool:bead_create:/repos/foo");

    const bar = await call("/repos/BAR");
    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req: bar.request, body: bar.body,
      need: scopeOf("tool", ["bead_create", "/repos/BAR"]),
      env, bundle, nowMs: bar.nowMs,
    });
    expect(result).toEqual({
      code:    ERR_SCOPE_DENIED,
      message: "cert scope 'tool:bead_create:/repos/foo' does not cover 'tool:bead_create:/repos/BAR'",
    });
  });

  it("rejects when ephemeral pubkey in cert doesn't match the signing key (tampered cert)", async () => {
    // Flip a byte in the SPKI region of the cert. The cert chain verify
    // will fail (signature over TbsCertificate is broken).
    const certBytes = b64uDecode(CERT_ADMIN_B64);
    certBytes[40] ^= 0x80;
    const tamperedB64 = b64uEncode(certBytes);
    const h = happyHeaders();
    h["authorization"] = `Signet ${tamperedB64}`;
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: h });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_UNAUTHENTICATED });
  });

  it("happy path writes a lease counter row to TrustStore", async () => {
    // Read the counter before, run verify, read after — seq should bump.
    const trustStub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
    const before = await trustStub.getLeaseCounter("sha256:abc123def456");
    const beforeSeq = before?.seq ?? 0;

    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
    });
    if ("code" in result) throw new Error(`expected ok, got ${result.code}: ${result.message}`);

    const after = await trustStub.getLeaseCounter("sha256:abc123def456");
    expect(after).not.toBeNull();
    expect(after?.seq).toBeGreaterThan(beforeSeq);
  });

  it("the counter chain folds the X-Signet-Ts the caller signed: the spec's envelope request leaves the spec's chain step over its cert", async () => {
    // ADR-0007, amendment 2026-12-22; interlace-spec 0.1.0 §4.1. The
    // SAMPLE_* request carries the genesis vector's nonce and X-Signet-Ts.
    // Its cert is CERT_ADMIN: the vector's own is CERT_FULL, whose 0.1.0
    // scope the grammar does not read (SCOPES.md §2), so the head is the
    // vector's chain step taken over CERT_ADMIN's fingerprint, the step
    // held first to the vector's own expected hash. The gateway reads the
    // request 5 s after it was signed, inside the ±60 s bound. A peer
    // derives the chain from what it signed; only updated_at records the
    // gateway's clock.
    const genesis = leaseCounterVectors.vectors.find((v) => v.seq === 1);
    if (!genesis) throw new Error("lease-counter.json holds no genesis vector");
    expect(genesis.inputs.nonce_b64).toBe(SAMPLE_NONCE_B64);
    expect(genesis.inputs.ts_ms).toBe(SAMPLE_TS_MS);
    // The step lease-counter.json states: sha256_hex(prev || cert_fp || nonce || ts), as UTF-8, with no separator.
    const step = async (prev: string, certFp: string): Promise<string> => hexEncode(new Uint8Array(
      await crypto.subtle.digest("SHA-256", utf8(`${prev}${certFp}${genesis.inputs.nonce_b64}${genesis.inputs.ts_ms}`)),
    ));
    expect(await step(genesis.inputs.prev_chain_hash, genesis.inputs.cert_fp)).toBe(genesis.expected_last_chain_hash);
    const certFp = hexEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", b64uDecode(CERT_ADMIN_B64))));

    const nowMs = SAMPLE_TS_MS + 5_000;
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs,
    });
    if ("code" in result) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
    expect(result.certFp).toBe(certFp);

    const trustStub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
    expect(await trustStub.getLeaseCounter("sha256:abc123def456")).toEqual({
      peer_fingerprint: "sha256:abc123def456",
      seq:              genesis.seq,
      last_chain_hash:  await step(genesis.inputs.prev_chain_hash, certFp),
      last_cert_fp:     certFp,
      updated_at:       nowMs,
    });
  });
});

// ── The body's bytes (interlace-spec 0.1.0 §3.2) ─────────────────────────
//
// The caller signs the body's bytes as it sends them, and the gateway verifies
// the bytes that arrive. Each request here is signed over its own bytes
// (`signedRequest`), with the fixture's certificate and ephemeral key.

describe("verifyAndUpsertLease — the body's bytes", () => {
  const verify = (req: Request, body: Uint8Array, nowMs: number) => leaseCheck({
    policy: GOLDEN_POLICY, req, body,
    need: SAMPLE_NEED,
    env, bundle: makeBundle(), nowMs,
  });

  it("verifies a body that is not UTF-8 over its bytes as they arrived", async () => {
    const signed = await signedRequest({ body: new Uint8Array([0x00, 0xFF, 0xFE, 0x80, 0xEF, 0xBB, 0xBF]) });
    const result = await verify(signed.request, signed.body, signed.nowMs);
    if ("code" in result) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
    expect(result.peerFp).toBe("sha256:abc123def456");
    // What the receipt hashes (RECEIPTS.md §5) holds the body that arrived.
    const h = signed.request.headers;
    const head = utf8(`POST\n${signed.request.url}\n${h.get("x-signet-ts")}\n${h.get("x-signet-nonce")}\n`);
    expect(Array.from(result.requestCanon)).toEqual([...head, ...signed.body]);
  });

  it("refuses the byte 0xFF under a signature over EF BF BD, the bytes its decoded text writes", async () => {
    const signed = await signedRequest({ body: new Uint8Array([0xEF, 0xBF, 0xBD]) });
    const result = await verify(signed.request, new Uint8Array([0xFF]), signed.nowMs);
    expect(result).toMatchObject({ code: ERR_BAD_REQUEST_SIG });
  });

  it("refuses a body that starts with a byte order mark under a signature over the body without it", async () => {
    const signed = await signedRequest({ body: utf8('{"a":1}') });
    const result = await verify(signed.request, new Uint8Array([0xEF, 0xBB, 0xBF, ...utf8('{"a":1}')]), signed.nowMs);
    expect(result).toMatchObject({ code: ERR_BAD_REQUEST_SIG });
  });
});

// ── The order of the steps (ADR-0053, amended 2026-12-28) ────────────────
//
// What a caller can make the gate do is bounded by what the caller has shown:
// a body is read for one whose certificate the gate admits, a message for one
// whose signature over it verifies, and the ledger is written last.

describe("verifyAndUpsertLease — the order of its steps", () => {
  const ASKED: Asked = { method: "tools/call", need: SAMPLE_NEED };

  /** The sample request, with other headers or another body, and a route that reads what its body asks. */
  function atTheGate(over: { headers?: Record<string, string>; body?: BodyInit; asked?: Asked | Response } = {}) {
    const read = vi.fn((_body: Uint8Array): Asked | Response => over.asked ?? ASKED);
    const req = new Request(SAMPLE_URL, {
      method: SAMPLE_METHOD, headers: over.headers ?? happyHeaders(), body: over.body ?? SAMPLE_BODY,
    });
    return { req, read, maxBytes: SAMPLE_BODY.byteLength, policy: GOLDEN_POLICY, env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS };
  }

  /** How many requests the ledger names, and how many the sample's peer has been counted. */
  async function counted(): Promise<{ nonces: number; seq: number }> {
    const trustStore = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
    const nonces = await runInDurableObject(trustStore, (_, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM seen_nonces").one().n);
    return { nonces, seq: (await trustStore.getLeaseCounter("sha256:abc123def456"))?.seq ?? 0 };
  }

  it("refuses a certificate before it reads any of the body", async () => {
    const under = (certB64: string) => ({ headers: { ...happyHeaders(), authorization: `Signet ${certB64}` } });
    const refused: Array<[string, Partial<ReturnType<typeof atTheGate>>, Parameters<typeof atTheGate>[0]?]> = [
      ["no lease",                     {},                                                 { headers: {} }],
      ["a request signed long before", { nowMs: SAMPLE_TS_MS + 200_000 }],
      ["a bundle with no active key",  { bundle: makeBundle({ keys: { active: "" } }) }],
      ["another master's certificate", {},                                                 under(CERT_WRONG_MASTER_B64)],
      ["one with no Interlace claims", {},                                                 under(CERT_MINIMAL_B64)],
      ["one whose scope is none",      {},                                                 under(CERT_FULL_B64)],
      ["one of an older epoch",        { bundle: makeBundle({ epoch: 9 }) }],
      ["one before its window",        { nowMs: NEAR_NB_PAST_NOW_MS },
        { headers: { ...happyHeaders(), "x-signet-ts": String(SAMPLE_NEAR_NB_TS_MS) } }],
      ["one valid for too long",       { policy: { maxCertLifetimeSeconds: 1 } }],
    ];
    for (const [what, given, over] of refused) {
      const gated = { ...atTheGate(over), ...given };
      expect(await verifyAndUpsertLease(gated), what).toMatchObject({ kind: "reject", asked: undefined });
      expect(gated.req.bodyUsed, what).toBe(false);
      expect(gated.read, what).not.toHaveBeenCalled();
    }
    expect(await counted()).toEqual({ nonces: 0, seq: 0 });
  });

  it("asks the route what a body says once the caller's signature over it verifies", async () => {
    const signed = atTheGate();
    expect(await verifyAndUpsertLease(signed)).toMatchObject({ kind: "pass", body: SAMPLE_BODY, asked: ASKED });
    expect(signed.read.mock.calls).toEqual([[SAMPLE_BODY]]);

    const other = atTheGate({ body: utf8(SAMPLE_BODY_JSON.replace("/repos/foo", () => "/repos/bar")) });
    expect(await verifyAndUpsertLease(other)).toEqual({
      kind: "reject", code: ERR_BAD_REQUEST_SIG, message: "request signature invalid", asked: undefined,
    });
    expect(other.read).not.toHaveBeenCalled();
  });

  it("refuses a body one byte past the route's bound, and hands on one of the bound", async () => {
    const over = { ...atTheGate(), maxBytes: SAMPLE_BODY.byteLength - 1 };
    expect(await verifyAndUpsertLease(over)).toEqual({ kind: "tooLarge" });
    expect(over.read).not.toHaveBeenCalled();
    expect(await counted()).toEqual({ nonces: 0, seq: 0 });

    expect(await verifyAndUpsertLease(atTheGate())).toMatchObject({ kind: "pass", body: SAMPLE_BODY });
  });

  it("a request its route answers, or whose need its scope does not cover, spends no nonce and moves no counter", async () => {
    const response = new Response("no such message", { status: 400 });
    expect(await verifyAndUpsertLease(atTheGate({ asked: response }))).toEqual({ kind: "answered", response });
    expect(await counted()).toEqual({ nonces: 0, seq: 0 });

    const authority = await testAuthority();
    const headers = { ...happyHeaders(), authorization: `Signet ${await authority.mint({ scope: "tool:bead_list:*" })}` };
    const narrow = { ...atTheGate({ headers }), bundle: makeBundle({ keys: { active: authority.masterPubkeyB64Std } }) };
    expect(await verifyAndUpsertLease(narrow)).toEqual({
      kind: "reject", code: ERR_SCOPE_DENIED, asked: ASKED,
      message: "cert scope 'tool:bead_list:*' does not cover 'tool:bead_create:/repos/foo'",
    });
    expect(await counted()).toEqual({ nonces: 0, seq: 0 });

    expect(await verifyAndUpsertLease(atTheGate())).toMatchObject({ kind: "pass" });
    expect(await counted()).toEqual({ nonces: 1, seq: 1 });
  });
});

// ── The declared maximum lifetime (ADR-0007, amended 2026-12-23) ─────────
//
// A certificate is valid from notBefore through notAfter, both included
// (RFC 5280 §4.1.2.5), and its lifetime is notAfter − notBefore, the span
// signet's criteria hold a task certificate to. One longer than the
// policy's maximum is refused at a time inside its window.

describe("verifyAndUpsertLease — the declared maximum lifetime", () => {
  const policy = { maxCertLifetimeSeconds: 600 };

  async function verified(lifetimeSeconds: number) {
    const authority = await testAuthority();
    const window = windowAt(DEFAULT_NOW_MS, lifetimeSeconds);
    const certB64 = await authority.mint({ scope: "*" }, window);
    const signed = await signedRequest({ body: utf8("{}"), certB64, tsMs: DEFAULT_NOW_MS });
    const result = await leaseCheck({
      policy, req: signed.request, body: signed.body,
      need: SAMPLE_NEED,
      env, bundle: makeBundle({ keys: { active: authority.masterPubkeyB64Std } }), nowMs: DEFAULT_NOW_MS,
    });
    return { result, window };
  }

  it("accepts a certificate valid for the maximum, and the lease ends with it", async () => {
    const { result, window } = await verified(600);
    if ("code" in result) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
    expect(result.notAfter).toBe(window.notAfter);
  });

  it("refuses a certificate valid for a second longer", async () => {
    const { result } = await verified(601);
    expect(result).toEqual({
      code:    ERR_UNAUTHENTICATED,
      message: "cert lifetime 601s exceeds the gateway's maximum (600s)",
    });
  });
});

// ── Replay defense (cloister-c5c846 / threat-model §6.2.3) ───────────────

describe("verifyAndUpsertLease — replay defense", () => {
  const baseArgs = () => ({
    body: SAMPLE_BODY,
    need: SAMPLE_NEED,
    env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
  });

  it("first call with envelope succeeds; identical replay rejected with ERR_REPLAY (-32004 / 401)", async () => {
    const req1 = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
    const req2 = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const first  = await leaseCheck({ policy: GOLDEN_POLICY, ...baseArgs(), req: req1 });
    const second = await leaseCheck({ policy: GOLDEN_POLICY, ...baseArgs(), req: req2 });

    assert(!("code" in first));  // first: clean pass

    assert("code" in second);  // second: replay rejected
    expect(second.code).toBe(-32004);  // ERR_REPLAY
    expect(second.message).toMatch(/replayed/i);
  });

  it("an MRTR-style retry reusing the original nonce is ERR_REPLAY (cloister-db14c3)", async () => {
    // MCP 2026-07-28 MRTR (SEP-2322): a server returns input_required and the
    // client RETRIES THE ORIGINAL REQUEST with inputResponses attached. The
    // retry body differs, so it must be freshly signed with a fresh nonce and
    // seen_nonces never sees a duplicate — replay protection and MRTR compose
    // by construction.
    //
    // That composition holds only if reusing the original nonce is still
    // rejected. Pinned here so the property is ENFORCED rather than
    // incidental: a future MRTR adoption cannot quietly introduce a
    // nonce-reuse allowance for "the same logical call".
    const original = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
    const first = await leaseCheck({ policy: GOLDEN_POLICY, ...baseArgs(), req: original });
    expect("code" in first).toBe(false);

    // The retry: same envelope (same nonce), its body the call with
    // inputResponses — exactly what an implementation would produce if it
    // treated the retry as "the same request continued" instead of a new
    // signed request.
    const retry = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
    const second = await leaseCheck({
      policy: GOLDEN_POLICY, ...baseArgs(),
      req: retry,
      body: utf8(JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { ...SAMPLE_PARAMS, inputResponses: { r1: { action: "accept" } } },
      })),
    });

    assert("code" in second);
    // Rejected — as replay if the nonce is checked first, or as a bad
    // signature because the body changed under a signature that covers it.
    // Either is correct and fail-closed; what must never happen is a pass.
    expect([-32004, -32003]).toContain(second.code);
  });

  it("replay rejection short-circuits BEFORE the counter UPSERT", async () => {
    // The counter chain must NOT advance on a replay — otherwise an
    // attacker could use replays to spin the counter and corrupt the
    // chain state observable by peers (threat-model §13.2).
    const req1 = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
    await leaseCheck({ policy: GOLDEN_POLICY, ...baseArgs(), req: req1 });

    const trustStub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
    const seqBeforeReplay = (await trustStub.getLeaseCounter("sha256:abc123def456"))?.seq ?? 0;
    expect(seqBeforeReplay).toBe(1);

    // Replay attempt
    const req2 = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
    const replay = await leaseCheck({ policy: GOLDEN_POLICY, ...baseArgs(), req: req2 });
    expect("code" in replay).toBe(true);

    const seqAfterReplay = (await trustStub.getLeaseCounter("sha256:abc123def456"))?.seq ?? 0;
    expect(seqAfterReplay).toBe(seqBeforeReplay);  // unchanged
  });

  // What names a request is the key that signed it and its nonce, both of
  // which its signature covers or verifies under. The certificate it came
  // with is neither (ADR-0007, amended 2026-12-26).

  it("the ledger names a request by the key its certificate carries and the nonce it sent, with that certificate's digest", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
    expect(await leaseCheck({ policy: GOLDEN_POLICY, ...baseArgs(), req })).not.toHaveProperty("code");

    const trustStore = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
    const ledger = await runInDurableObject(trustStore, (_, state) =>
      state.storage.sql.exec("SELECT ephemeral_pubkey, nonce, cert_fp FROM seen_nonces").toArray());
    expect(ledger).toEqual([{
      ephemeral_pubkey: EPHEMERAL_PUBKEY_B64,
      nonce: SAMPLE_NONCE_B64,
      cert_fp: await certFingerprint(b64uDecode(CERT_ADMIN_B64)),
    }]);
  });

  /** Presents `sent` with the certificate `certB64`, as a gateway that pins `authority` reads it. */
  async function presented(sent: Awaited<ReturnType<typeof signedRequest>>, certB64: string, bundle: CABundle) {
    const headers = new Headers(sent.request.headers);
    headers.set("authorization", `Signet ${certB64}`);
    const answer = await leaseCheck({
      policy: GOLDEN_POLICY, env, bundle, need: LEASE_ALONE, nowMs: sent.nowMs,
      req: new Request(sent.request.url, { method: sent.request.method, headers }), body: sent.body,
    });
    return "code" in answer ? answer.code : "admitted";
  }

  const counted = async () =>
    (await env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster")).getLeaseCounter("sha256:abc123def456"))?.seq;

  it("a request sent again under another certificate for its key is ERR_REPLAY", async () => {
    const authority = await testAuthority();
    const bundle = await authority.caBundle();
    const first = await authority.mint({ scope: "*" }, windowAt(DEFAULT_NOW_MS, 300));
    const renewed = await authority.mint({ scope: "*" }, windowAt(DEFAULT_NOW_MS, 301));
    const sent = await signedRequest({ body: utf8("{}"), certB64: first });

    expect(await presented(sent, first, bundle)).toBe("admitted");
    expect(await presented(sent, renewed, bundle)).toBe(-32004);  // ERR_REPLAY
    expect(await counted()).toBe(1);

    // The other certificate is good: a request with a nonce of its own is admitted under it.
    expect(await presented(await signedRequest({ body: utf8("{}"), certB64: renewed }), renewed, bundle)).toBe("admitted");
    expect(await counted()).toBe(2);
  });

  it("refuses a request whose certificate is not written as its authority signed it, and counts none", async () => {
    const authority = await testAuthority();
    const bundle = await authority.caBundle();
    const cert = await authority.mint({ scope: "*" });
    const forms = otherEncodings(b64uDecode(cert));
    expect(forms.length).toBeGreaterThan(100);

    const answers: string[] = [];
    for (const { what, bytes } of forms) {
      const sent = await signedRequest({ body: utf8("{}"), certB64: cert });
      const answer = await presented(sent, b64(bytes), bundle);
      if (answer !== ERR_UNAUTHENTICATED) answers.push(`${what}: ${answer}`);
    }
    expect(answers).toEqual([]);
    expect(await counted()).toBeUndefined();
  });
});

// ── Clock-skew bound (cloister-c7e3e3 / threat-model §6.2.7) ─────────────

describe("verifyAndUpsertLease — clock-skew bound", () => {
  it("rejects when |nowMs - ts| > MAX_CLOCK_SKEW_MS (60s) → ERR_CLOCK_SKEW", async () => {
    // SAMPLE_TS_MS sits in the middle of validity. nowMs 65s past ts
    // exceeds the 60s tolerance — clock-skew fires before any cert work.
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs: SAMPLE_TS_MS + 65_000,
    });

    expect(result).toMatchObject({ code: -32008 });  // ERR_CLOCK_SKEW
    if ("code" in result) expect(result.message).toMatch(/skew/i);
  });

  it("rejects when nowMs is more than 60s in the past relative to ts → ERR_CLOCK_SKEW", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs: SAMPLE_TS_MS - 65_000,
    });

    expect(result).toMatchObject({ code: -32008 });
  });

  it("accepts skew within tolerance (±60s)", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs: SAMPLE_TS_MS + 30_000,  // 30s skew
    });

    expect("code" in result).toBe(false);  // happy path even with skew
  });

  it("clock-skew check fires BEFORE any wasm cert work (cheap-fail-fast contract)", async () => {
    // Submit a cert that would FAIL chain verify (CERT_WRONG_MASTER) but
    // with a ts more than 60s skew. Expect ERR_CLOCK_SKEW, not the
    // cert-chain-failure code — proves the clock-skew gate runs first.
    const h = happyHeaders();
    h["authorization"] = `Signet ${CERT_WRONG_MASTER_B64}`;
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: h });

    const result = await leaseCheck({
      policy: GOLDEN_POLICY, req, body: SAMPLE_BODY,
      need: SAMPLE_NEED,
      env, bundle: makeBundle(), nowMs: SAMPLE_TS_MS + 200_000,
    });

    expect(result).toMatchObject({ code: -32008 });  // skew, not ERR_UNAUTHENTICATED
  });
});

// ── Local b64url helpers (mirrored from lease-middleware.ts) ─────────────

function b64uDecode(s: string): Uint8Array {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/")
    + "===".slice((s.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64uEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
