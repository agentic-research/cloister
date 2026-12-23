/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import leaseCounterVectors from "../../interlace-spec/0.1.0/test-vectors/lease-counter.json";
import {
  ERR_BAD_REQUEST_SIG,
  ERR_CA_UNAVAILABLE,
  ERR_EPOCH_MISMATCH,
  ERR_SCOPE_DENIED,
  ERR_UNAUTHENTICATED,
  canonicalRequestBytes,
  certFingerprint,
  deriveRequestScope,
  leaseErrorResponse,
  LEASE_HEADERS,
  parseAuthHeaders,
  scopeAllows,
  verifyAndUpsertLease,
} from "../../src/routes/lease-middleware.ts";
import type { CABundle } from "../../src/storage/ca-bundle-cache.ts";
import {
  CERT_FULL_B64,
  CERT_MINIMAL_B64,
  CERT_WRONG_MASTER_B64,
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
import { signedRequest } from "../helpers/signed-request.ts";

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

// ── canonicalRequestBytes ────────────────────────────────────────────────

describe("canonicalRequestBytes", () => {
  it("produces deterministic bytes for the same inputs", () => {
    const nonce = new Uint8Array(16).fill(0xAB);
    const a = canonicalRequestBytes("POST", "http://x/mcp", "1000", nonce, utf8('{"a":1}'));
    const b = canonicalRequestBytes("POST", "http://x/mcp", "1000", nonce, utf8('{"a":1}'));
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it("changes when any input changes", () => {
    const nonce = new Uint8Array(16).fill(0xAB);
    const base       = canonicalRequestBytes("POST", "http://x/mcp", "1000", nonce, utf8('{"a":1}'));
    const diffMethod = canonicalRequestBytes("GET",  "http://x/mcp", "1000", nonce, utf8('{"a":1}'));
    const diffUrl    = canonicalRequestBytes("POST", "http://x/health", "1000", nonce, utf8('{"a":1}'));
    const diffTs     = canonicalRequestBytes("POST", "http://x/mcp", "1001", nonce, utf8('{"a":1}'));
    const diffNonce  = canonicalRequestBytes("POST", "http://x/mcp", "1000", new Uint8Array(16).fill(0xCD), utf8('{"a":1}'));
    const diffBody   = canonicalRequestBytes("POST", "http://x/mcp", "1000", nonce, utf8('{"a":2}'));

    const baseStr = new TextDecoder().decode(base);
    expect(new TextDecoder().decode(diffMethod)).not.toBe(baseStr);
    expect(new TextDecoder().decode(diffUrl)).not.toBe(baseStr);
    expect(new TextDecoder().decode(diffTs)).not.toBe(baseStr);
    expect(new TextDecoder().decode(diffNonce)).not.toBe(baseStr);
    expect(new TextDecoder().decode(diffBody)).not.toBe(baseStr);
  });

  it("uses LF separators in the documented order", () => {
    const nonce = new Uint8Array(3).fill(0x00);  // base64-encodes to "AAAA" (no padding)
    const bytes = canonicalRequestBytes("POST", "http://x/mcp", "1000", nonce, utf8("BODY"));
    const text  = new TextDecoder().decode(bytes);
    expect(text).toBe("POST\nhttp://x/mcp\n1000\nAAAA\nBODY");
  });

  // §3.2: "<body>: the raw request body". The form is the four fields' UTF-8
  // and then the body's bytes, as the reference implementation passes them.
  it("appends the body's bytes after the fourth LF as they are, a byte order mark and bytes no UTF-8 reads included", () => {
    const nonce = new Uint8Array(3).fill(0x00);
    const head = utf8("POST\nhttp://x/mcp\n1000\nAAAA\n");
    const bodies = [
      new Uint8Array([0xEF, 0xBB, 0xBF, 0x7B, 0x7D]),  // a byte order mark, then {}
      new Uint8Array([0x00, 0xFF, 0xFE, 0x80]),        // no UTF-8 text is written so
      new Uint8Array(0),
    ];
    for (const body of bodies) {
      const bytes = canonicalRequestBytes("POST", "http://x/mcp", "1000", nonce, body);
      expect(Array.from(bytes)).toEqual([...head, ...body]);
    }
  });

  // Decoding reads 0xFF as U+FFFD, whose UTF-8 is EF BF BD, and the Encoding
  // Standard's UTF-8 decode (TextDecoder's default) drops a leading byte order
  // mark, so a form written from a body's decoded text would be one form for
  // each pair here.
  it("gives two bodies that decode to one text two forms", () => {
    const nonce = new Uint8Array(16).fill(0xAB);
    const form = (body: number[]) =>
      Array.from(canonicalRequestBytes("POST", "http://x/mcp", "1000", nonce, new Uint8Array(body)));
    expect(form([0xFF])).not.toEqual(form([0xEF, 0xBF, 0xBD]));
    expect(form([0xEF, 0xBB, 0xBF, 0x7B, 0x7D])).not.toEqual(form([0x7B, 0x7D]));
  });
});

// ── deriveRequestScope ──────────────────────────────────────────────────

describe("deriveRequestScope", () => {
  it("tools/list → tools:list", () => {
    expect(deriveRequestScope("tools/list", undefined)).toBe("tools:list");
  });

  it("tools/call name=X args.repo=R → X:R", () => {
    expect(deriveRequestScope("tools/call", { name: "bead_create", arguments: { repo: "/r/foo" } }))
      .toBe("bead_create:/r/foo");
  });

  // SEP-2575's discovery method (cloister-dabbe1). Before its entry existed,
  // it derived "unknown:<method>" — grantable only to a "*" cert, which the
  // grammar's own comment says should never be minted in production. Net:
  // server/discover (a spec MUST, intended as the FIRST call a client makes)
  // was scope-denied for every production cert whenever the gate enforced.
  it("server/discover → server:discover", () => {
    expect(deriveRequestScope("server/discover", undefined)).toBe("server:discover");
  });

  // The gateway does not implement subscriptions/listen, so its scope is the
  // one of any method it does not serve, which only a "*" cert grants.
  it("subscriptions/listen → unknown:subscriptions/listen, as any method the gateway does not implement", () => {
    expect(deriveRequestScope("subscriptions/listen", { notifications: { toolsListChanged: true } }))
      .toBe("unknown:subscriptions/listen");
    expect(scopeAllows("subscriptions:listen", deriveRequestScope("subscriptions/listen", undefined))).toBe(false);
  });

  it("a cert scoped server:discover grants exactly the derived discover scope", () => {
    // The grammar entry and the grant compose: this is what makes the spec's
    // MUST reachable by a NON-admin cert. Before, only "*" could pass.
    expect(scopeAllows("server:discover", deriveRequestScope("server/discover", undefined))).toBe(true);
    // And it grants nothing else — no accidental widening.
    expect(scopeAllows("server:discover", "tools:list")).toBe(false);
    expect(scopeAllows("server:discover", deriveRequestScope("tools/call", { name: "bead_list" }))).toBe(false);
  });

  it("genuinely unknown methods still derive the ungrantable unknown: scope", () => {
    // Deny-by-default is correct for methods the grammar has never heard of;
    // the fix for SEP-2575 methods must not accidentally open this up.
    expect(deriveRequestScope("some/new-method", undefined)).toBe("unknown:some/new-method");
  });

  it("tools/call name=X without repo → X:*", () => {
    expect(deriveRequestScope("tools/call", { name: "lsp_hover", arguments: { file: "/a.rs" } }))
      .toBe("lsp_hover:*");
    expect(deriveRequestScope("tools/call", { name: "tools/list" }))
      .toBe("tools/list:*");
  });

  it("tools/call without name → tools:call:no_name", () => {
    expect(deriveRequestScope("tools/call", {})).toBe("tools:call:no_name");
    expect(deriveRequestScope("tools/call", undefined)).toBe("tools:call:no_name");
  });

  it("unknown method → unknown:<method>", () => {
    expect(deriveRequestScope("foo/bar", undefined)).toBe("unknown:foo/bar");
  });
});

// ── scopeAllows ──────────────────────────────────────────────────────────

describe("scopeAllows", () => {
  it("admin '*' allows anything", () => {
    expect(scopeAllows("*", "bead_create:/r/foo")).toBe(true);
    expect(scopeAllows("*", "anything:goes")).toBe(true);
  });

  it("exact match allows", () => {
    expect(scopeAllows("bead_create:/r/foo", "bead_create:/r/foo")).toBe(true);
  });

  it("exact non-match rejects", () => {
    expect(scopeAllows("bead_create:/r/foo", "bead_create:/r/bar")).toBe(false);
    expect(scopeAllows("bead_create:/r/foo", "bead_close:/r/foo")).toBe(false);
  });

  it("'X:*' grants any 'X:something'", () => {
    expect(scopeAllows("bead_create:*", "bead_create:/r/foo")).toBe(true);
    expect(scopeAllows("bead_create:*", "bead_create:/r/bar")).toBe(true);
    expect(scopeAllows("bead_create:*", "bead_create:")).toBe(true);
  });

  it("'X:*' does NOT grant 'Y:something'", () => {
    expect(scopeAllows("bead_create:*", "bead_close:/r/foo")).toBe(false);
  });

  it("'X:*' does NOT grant bare 'X' (must include the colon)", () => {
    expect(scopeAllows("bead_create:*", "bead_create")).toBe(false);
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

function happyHeaders(): Record<string, string> {
  return {
    "authorization":  `Signet ${CERT_FULL_B64}`,
    "x-signet-sig":   SAMPLE_SIG_B64,
    "x-signet-ts":    String(SAMPLE_TS_MS),
    "x-signet-nonce": SAMPLE_NONCE_B64,
  };
}

const SAMPLE_PARAMS = {
  name: "bead_create",
  arguments: { repo: "/repos/foo" },
} as const;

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
// the first test recording the (cert_fp, nonce) tuple causes every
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

    const result = await verifyAndUpsertLease({
      req, body, id: 1,
      method: "tools/call",
      params: SAMPLE_PARAMS,
      env, bundle: makeBundle(),
      nowMs: HAPPY_NOW_MS,
    });

    if ("code" in result) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
    expect(result.peerFp).toBe("sha256:abc123def456");
    expect(result.scope).toBe("bead_create:/repos/foo");
    expect(result.epoch).toBe(7);
    expect(result.certFp).toMatch(/^[0-9a-f]{64}$/);
    expect(result.requestCanon).toEqual(SAMPLE_SIGNED_BYTES);
  });

  it("carries the bytes the caller signed, with its timestamp, not the gateway's clock", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call",
      params: SAMPLE_PARAMS,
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

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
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

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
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

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
      env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_UNAUTHENTICATED });
    if ("code" in result) {
      expect(result.message).toMatch(/missing required Interlace claims/i);
    }
  });

  it("rejects cert with epoch ahead of bundle → ERR_EPOCH_MISMATCH (503)", async () => {
    // Cert claims epoch=7; serve bundle.epoch=5 (cert > bundle = "claims newer than reality").
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
      env, bundle: makeBundle({ epoch: 5 }), nowMs: HAPPY_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_EPOCH_MISMATCH });
  });

  it("rejects cert revoked (bundle.epoch > cert.epoch by more than rotation window)", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    // Bundle two epochs ahead, no prevKeyId → cert.epoch=7 invalid.
    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
      env, bundle: makeBundle({ epoch: 9 }), nowMs: HAPPY_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_EPOCH_MISMATCH });
  });

  it("accepts cert one epoch behind during rotation window (prevKeyId set)", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    // bundle.epoch = 8, but prevKeyId points to the same master that
    // signed our cert at epoch 7. cert.epoch=7 is accepted.
    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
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

  it("rejects when bundle has empty active key → ERR_CA_UNAVAILABLE (503)", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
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
      "authorization":  `Signet ${CERT_FULL_B64}`,
      "x-signet-sig":   SAMPLE_NEAR_NB_SIG_B64,
      "x-signet-ts":    String(SAMPLE_NEAR_NB_TS_MS),
      "x-signet-nonce": SAMPLE_NEAR_NB_NONCE_B64,
    };
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers });

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
      env, bundle: makeBundle(), nowMs: NEAR_NB_PAST_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_UNAUTHENTICATED });
    if ("code" in result) expect(result.message).toMatch(/validity window/i);
  });

  it("rejects request after cert.not_after → ERR_UNAUTHENTICATED", async () => {
    // NEAR_NA edge envelope; same defense-in-depth setup as the not_before
    // test, just past the upper end.
    const headers = {
      "authorization":  `Signet ${CERT_FULL_B64}`,
      "x-signet-sig":   SAMPLE_NEAR_NA_SIG_B64,
      "x-signet-ts":    String(SAMPLE_NEAR_NA_TS_MS),
      "x-signet-nonce": SAMPLE_NEAR_NA_NONCE_B64,
    };
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers });

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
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
      "authorization":  `Signet ${CERT_FULL_B64}`,
      "x-signet-sig":   SAMPLE_NEAR_NB_SIG_B64,
      "x-signet-ts":    String(SAMPLE_NEAR_NB_TS_MS),
      "x-signet-nonce": SAMPLE_NEAR_NB_NONCE_B64,
    };
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers });

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
      env, bundle: makeBundle(), nowMs: NEAR_NB_HAPPY_NOW_MS,
    });

    expect("code" in result).toBe(false);
  });

  it("rejects when canonical bytes don't match (different body) → ERR_BAD_REQUEST_SIG", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    // Body differs from what the signature was computed over → sig fails.
    const result = await verifyAndUpsertLease({
      req,
      body: utf8('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bead_create","arguments":{"repo":"/repos/BAR"}}}'),
      id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
      env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_BAD_REQUEST_SIG });
  });

  it("rejects when timestamp header doesn't match the signed canonical → ERR_BAD_REQUEST_SIG", async () => {
    const h = happyHeaders();
    h["x-signet-ts"] = String(SAMPLE_TS_MS + 1);  // off by one ms
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: h });

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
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

      const result = await verifyAndUpsertLease({
        req, body: SAMPLE_BODY, id: 1,
        method: "tools/call", params: SAMPLE_PARAMS,
        env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
      });

      expect(result, text).toEqual({ code: ERR_UNAUTHENTICATED, message: "lease auth header malformed: malformed_ts" });
    }
  });

  it("rejects scope mismatch — cert grants bead_create:/repos/foo but request hits a different repo → ERR_SCOPE_DENIED (403)", async () => {
    // Re-derive a sig that covers the alternate body (so we get past the
    // sig check and reach the scope check). We can't do that without the
    // ephemeral private key, so instead we keep the signed body but
    // override the parsed `params` (the verifier derives the requested
    // scope from `method` + `params`, not from the body string).
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call",
      params: { name: "bead_create", arguments: { repo: "/repos/BAR" } },
      env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
    });

    expect(result).toMatchObject({ code: ERR_SCOPE_DENIED });
    if ("code" in result) expect(result.message).toMatch(/scope/i);
  });

  it("rejects when ephemeral pubkey in cert doesn't match the signing key (tampered cert)", async () => {
    // Flip a byte in the SPKI region of the cert. The cert chain verify
    // will fail (signature over TbsCertificate is broken).
    const certBytes = b64uDecode(CERT_FULL_B64);
    certBytes[40] ^= 0x80;
    const tamperedB64 = b64uEncode(certBytes);
    const h = happyHeaders();
    h["authorization"] = `Signet ${tamperedB64}`;
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: h });

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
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
    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
      env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
    });
    if ("code" in result) throw new Error(`expected ok, got ${result.code}: ${result.message}`);

    const after = await trustStub.getLeaseCounter("sha256:abc123def456");
    expect(after).not.toBeNull();
    expect(after?.seq).toBeGreaterThan(beforeSeq);
  });

  it("the counter chain folds the X-Signet-Ts the caller signed: the spec's envelope request leaves the spec's genesis hash", async () => {
    // ADR-0007, amendment 2026-12-22; interlace-spec 0.1.0 §4.1. The
    // SAMPLE_* request is the spec's: its cert is lease-counter.json's
    // fixed cert, and its nonce and X-Signet-Ts are the genesis vector's.
    // The gateway reads it 5 s after it was signed, inside the ±60 s
    // bound. A peer derives the chain from what it signed, so the head
    // is the spec's; only updated_at records the gateway's clock.
    const genesis = leaseCounterVectors.vectors.find((v) => v.seq === 1);
    if (!genesis) throw new Error("lease-counter.json holds no genesis vector");
    expect(genesis.inputs.nonce_b64).toBe(SAMPLE_NONCE_B64);
    expect(genesis.inputs.ts_ms).toBe(SAMPLE_TS_MS);

    const nowMs = SAMPLE_TS_MS + 5_000;
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
      env, bundle: makeBundle(), nowMs,
    });
    if ("code" in result) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
    expect(result.certFp).toBe(genesis.inputs.cert_fp);

    const trustStub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
    expect(await trustStub.getLeaseCounter("sha256:abc123def456")).toEqual({
      peer_fingerprint: "sha256:abc123def456",
      seq:              genesis.seq,
      last_chain_hash:  genesis.expected_last_chain_hash,
      last_cert_fp:     genesis.inputs.cert_fp,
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
  const verify = (req: Request, body: Uint8Array, nowMs: number) => verifyAndUpsertLease({
    req, body, id: 1,
    method: "tools/call", params: SAMPLE_PARAMS,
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

// ── Replay defense (cloister-c5c846 / threat-model §6.2.3) ───────────────

describe("verifyAndUpsertLease — replay defense", () => {
  const baseArgs = () => ({
    body: SAMPLE_BODY,
    id: 1,
    method: "tools/call",
    params: SAMPLE_PARAMS,
    env, bundle: makeBundle(), nowMs: HAPPY_NOW_MS,
  });

  it("first call with envelope succeeds; identical replay rejected with ERR_REPLAY (-32004 / 401)", async () => {
    const req1 = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
    const req2 = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const first  = await verifyAndUpsertLease({ ...baseArgs(), req: req1 });
    const second = await verifyAndUpsertLease({ ...baseArgs(), req: req2 });

    expect("code" in first).toBe(false);  // first: clean pass
    if ("code" in first) return;

    expect("code" in second).toBe(true);  // second: replay rejected
    if (!("code" in second)) return;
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
    const first = await verifyAndUpsertLease({ ...baseArgs(), req: original });
    expect("code" in first).toBe(false);

    // The retry: same envelope (same nonce), different params — exactly what
    // an implementation would produce if it treated the retry as "the same
    // request continued" instead of a new signed request.
    const retry = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
    const second = await verifyAndUpsertLease({
      ...baseArgs(),
      req: retry,
      params: { ...SAMPLE_PARAMS, inputResponses: [{ requestId: "r1", value: "yes" }] },
    });

    expect("code" in second).toBe(true);
    if (!("code" in second)) return;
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
    await verifyAndUpsertLease({ ...baseArgs(), req: req1 });

    const trustStub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
    const seqBeforeReplay = (await trustStub.getLeaseCounter("sha256:abc123def456"))?.seq ?? 0;
    expect(seqBeforeReplay).toBe(1);

    // Replay attempt
    const req2 = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });
    const replay = await verifyAndUpsertLease({ ...baseArgs(), req: req2 });
    expect("code" in replay).toBe(true);

    const seqAfterReplay = (await trustStub.getLeaseCounter("sha256:abc123def456"))?.seq ?? 0;
    expect(seqAfterReplay).toBe(seqBeforeReplay);  // unchanged
  });
});

// ── Clock-skew bound (cloister-c7e3e3 / threat-model §6.2.7) ─────────────

describe("verifyAndUpsertLease — clock-skew bound", () => {
  it("rejects when |nowMs - ts| > MAX_CLOCK_SKEW_MS (60s) → ERR_CLOCK_SKEW", async () => {
    // SAMPLE_TS_MS sits in the middle of validity. nowMs 65s past ts
    // exceeds the 60s tolerance — clock-skew fires before any cert work.
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
      env, bundle: makeBundle(), nowMs: SAMPLE_TS_MS + 65_000,
    });

    expect(result).toMatchObject({ code: -32008 });  // ERR_CLOCK_SKEW
    if ("code" in result) expect(result.message).toMatch(/skew/i);
  });

  it("rejects when nowMs is more than 60s in the past relative to ts → ERR_CLOCK_SKEW", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
      env, bundle: makeBundle(), nowMs: SAMPLE_TS_MS - 65_000,
    });

    expect(result).toMatchObject({ code: -32008 });
  });

  it("accepts skew within tolerance (±60s)", async () => {
    const req = new Request(SAMPLE_URL, { method: SAMPLE_METHOD, headers: happyHeaders() });

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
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

    const result = await verifyAndUpsertLease({
      req, body: SAMPLE_BODY, id: 1,
      method: "tools/call", params: SAMPLE_PARAMS,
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
