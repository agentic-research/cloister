/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The checks a verifier runs on a receipt (RECEIPTS.md §2.2): a peer as the
// answer arrives (§2.2.1), and an auditor later (§2.2.2). Each reads the
// request the receipt answers from the bytes the request's lease signed
// (interlace-spec 0.1.0 §3.2), written here by the writer the gate and the
// shim use.
import { describe, expect, it } from "vitest";
import {
  buildHeadersCommittedBytes,
  decodeReceiptHeader,
  encodeReceiptEnvelope,
  makeReceiptSignerFromKeypair,
  sha256,
  signCommitmentToHeader,
  type ReceiptCommitment,
} from "../../src/wire/receipts.ts";
import {
  verifyReceiptPLive,
  verifyReceiptVArchival,
  type PLiveVerifyArgs,
  type VArchivalVerifyArgs,
} from "../../src/wire/receipt-verify.ts";
import { base64UrlEncode } from "../../src/wire/base64.ts";
import { MAX_CLOCK_SKEW_MS, canonicalRequestBytes } from "../../src/wire/lease-envelope.ts";

// RFC 8032 §7.1 test 1's keypair, a published vector, as in receipts.test.ts.
const SEED = new Uint8Array([
  0x9d, 0x61, 0xb1, 0x9d, 0xef, 0xfd, 0x5a, 0x60,
  0xba, 0x84, 0x4a, 0xf4, 0x92, 0xec, 0x2c, 0xc4,
  0x44, 0x49, 0xc5, 0x69, 0x7b, 0x32, 0x69, 0x19,
  0x70, 0x3b, 0xac, 0x03, 0x1c, 0xae, 0x7f, 0x60,
]);
const PUB = new Uint8Array([
  0xd7, 0x5a, 0x98, 0x01, 0x82, 0xb1, 0x0a, 0xb7,
  0xd5, 0x4b, 0xfe, 0xd3, 0xc9, 0x64, 0x07, 0x3a,
  0x0e, 0xe1, 0x72, 0xf3, 0xda, 0xa6, 0x23, 0x25,
  0xaf, 0x02, 0x1a, 0x68, 0xf7, 0x07, 0x51, 0x1a,
]);
const KEYPAIR = new Uint8Array(64);
KEYPAIR.set(SEED, 0);
KEYPAIR.set(PUB, 32);

const ACTOR_FP = new Uint8Array(32).fill(0x55);
const EPOCH = 1;
const encoder = new TextEncoder();

// The request a receipt answers, as P's lease signed it: its ts and nonce.
const TS = 1_700_000_000_000;
const NONCE = new Uint8Array(16).fill(0xab);
function requestBytes(body = "{}"): Uint8Array {
  return canonicalRequestBytes("POST", "https://cloister.example/mcp", String(TS), NONCE, encoder.encode(body));
}

/** What a verifier refuses for request bytes that are no canonical request. */
const NOT_A_REQUEST = "request_canon is no request's canonical bytes (interlace-spec 0.1.0 §3.2)";

interface Scenario {
  requestCanon:    Uint8Array;
  responseBody:    Uint8Array;
  responseHeaders: Headers;
  responseStatus:  number;
  signedAtMs:      number;
  arrivedMs:       number;
  headerValue:     string;
}

/**
 * A receipt A signed at `signedAtMs` (2 s after the request's ts unless
 * given), for the request's nonce unless `nonce` is given, naming
 * `delegation` when given, and the time P's clock reads as it arrives
 * (100 ms after A signed unless given).
 */
async function buildScenario(
  opts: { signedAtMs?: number; arrivedMs?: number; nonce?: Uint8Array; delegation?: Uint8Array } = {},
): Promise<Scenario> {
  const signer = await makeReceiptSignerFromKeypair(KEYPAIR);
  const requestCanon = requestBytes();
  const responseBody = encoder.encode(`{"ok":true}`);
  const responseHeaders = new Headers({ "content-type": "application/json" });
  const signedAtMs = opts.signedAtMs ?? TS + 2_000;
  const c: ReceiptCommitment = {
    nonce:        opts.nonce ?? NONCE,
    requestHash:  await sha256(requestCanon),
    status:       200,
    bodyHash:     await sha256(responseBody),
    headersHash:  await sha256(buildHeadersCommittedBytes(responseHeaders)),
    timestampMs:  signedAtMs,
    actorFp:      ACTOR_FP,
    epoch:        EPOCH,
    ...(opts.delegation ? { delegation: opts.delegation } : {}),
  };
  const { headerValue } = await signCommitmentToHeader(c, signer);
  return {
    requestCanon, responseBody, responseHeaders, signedAtMs,
    responseStatus: c.status,
    arrivedMs: opts.arrivedMs ?? signedAtMs + 100,
    headerValue,
  };
}

/** P's check of `s` as it arrives, with `overrides` in place of what P holds. */
function pLive(s: Scenario, overrides: Partial<PLiveVerifyArgs> = {}) {
  return verifyReceiptPLive({
    headerValue:     s.headerValue,
    expectedActorFp: ACTOR_FP,
    currentEpoch:    EPOCH,
    resolvePubkey:   (e) => e === EPOCH ? PUB : null,
    requestCanon:    s.requestCanon,
    responseBody:    s.responseBody,
    responseHeaders: s.responseHeaders,
    responseStatus:  s.responseStatus,
    nowMs:           s.arrivedMs,
    ...overrides,
  });
}

/** An auditor's check of `s`, with `overrides` in place of what the archive holds. */
function audit(s: Scenario, overrides: Partial<VArchivalVerifyArgs> = {}) {
  return verifyReceiptVArchival({
    headerValue:     s.headerValue,
    requestCanon:    s.requestCanon,
    responseBody:    s.responseBody,
    responseHeaders: s.responseHeaders,
    responseStatus:  s.responseStatus,
    resolvePubkey:   (epoch) => (epoch === EPOCH ? PUB : null),
    expectedActorFp: ACTOR_FP,
    ...overrides,
  });
}

describe("verifyReceiptPLive (§2.2.1 P-live)", () => {
  it("verifies a receipt for the request P sent and the response it holds", async () => {
    const v = await pLive(await buildScenario());
    if (!v.ok) throw new Error(v.reason);
    expect(v.commitment.status).toBe(200);
    expect(v.commitment.epoch).toBe(EPOCH);
    expect(v.commitment.timestampMs).toBe(TS + 2_000);
  });

  it("refuses a receipt whose nonce is not the request's (step 4)", async () => {
    const s = await buildScenario({ nonce: new Uint8Array(16).fill(0x00) });
    expect(await pLive(s)).toEqual({ ok: false, reason: "nonce mismatch" });
  });

  it("refuses another request with the same nonce (step 5)", async () => {
    const s = await buildScenario();
    expect(await pLive(s, { requestCanon: requestBytes(`{"other":true}`) }))
      .toEqual({ ok: false, reason: "request_hash mismatch" });
  });

  it("refuses request bytes that are no canonical request", async () => {
    const s = await buildScenario();
    expect(await pLive(s, { requestCanon: encoder.encode("DIFFERENT REQUEST") }))
      .toEqual({ ok: false, reason: NOT_A_REQUEST });
  });

  it("refuses another actor's fingerprint (step 6)", async () => {
    const s = await buildScenario();
    expect(await pLive(s, { expectedActorFp: new Uint8Array(32).fill(0x99) }))
      .toEqual({ ok: false, reason: "actor_fp mismatch" });
  });

  it("refuses an epoch neither current nor previous (step 7)", async () => {
    const s = await buildScenario();
    expect(await pLive(s, { currentEpoch: 99 }))
      .toEqual({ ok: false, reason: "epoch 1 not in {99, -}" });
  });

  it("refuses a signature by another key (step 9)", async () => {
    const s = await buildScenario();
    expect(await pLive(s, { resolvePubkey: () => new Uint8Array(32).fill(0x11) }))
      .toEqual({ ok: false, reason: "Ed25519 verify failed" });
  });

  it("refuses a body other than the one A signed (step 10)", async () => {
    const s = await buildScenario();
    expect(await pLive(s, { responseBody: encoder.encode(`{"ok":false}`) }))
      .toEqual({ ok: false, reason: "body_hash mismatch" });
  });

  it("refuses a committed header changed (step 11)", async () => {
    const s = await buildScenario();
    const changed = new Headers(s.responseHeaders);
    changed.set("content-type", "text/plain");
    expect(await pLive(s, { responseHeaders: changed }))
      .toEqual({ ok: false, reason: "headers_hash mismatch" });
  });

  it("ignores a header the receipt does not commit to", async () => {
    const s = await buildScenario();
    const extra = new Headers(s.responseHeaders);
    extra.set("x-custom", "added-by-proxy");
    expect((await pLive(s, { responseHeaders: extra })).ok).toBe(true);
  });

  // The receipt below was signed over a 200, and the answer P holds has
  // its body and its committed headers: only the status line differs.
  it("refuses an answer of another status than the one A signed (step 13)", async () => {
    const s = await buildScenario();
    expect(await pLive(s, { responseStatus: 201 }))
      .toEqual({ ok: false, reason: "status 200 is not the response's status (201)" });
  });
});

// Step 12. timestamp_ms is when A signed (§2.1). The gate admits a request
// only with its clock within the lease's bound of the request's ts, and A
// signs after it admits, so A signed no earlier than ts less the bound. A
// signed before the response arrived, on a clock within the same bound of
// P's, so no later than P's clock as it arrives plus the bound. How long the
// answer took is no bound.
describe("verifyReceiptPLive step 12: when A signed", () => {
  it("accepts a slow answer: signed ten minutes after the request, arriving a second later", async () => {
    const s = await buildScenario({ signedAtMs: TS + 600_000, arrivedMs: TS + 601_000 });
    expect((await pLive(s)).ok).toBe(true);
  });

  it("accepts a receipt signed as early as the gate admits: the bound before the request's ts", async () => {
    const s = await buildScenario({ signedAtMs: TS - MAX_CLOCK_SKEW_MS, arrivedMs: TS + 100 });
    expect((await pLive(s)).ok).toBe(true);
  });

  it("refuses a receipt signed earlier than the gate admits", async () => {
    const signedAtMs = TS - MAX_CLOCK_SKEW_MS - 1;
    const s = await buildScenario({ signedAtMs, arrivedMs: TS + 100 });
    expect(await pLive(s)).toEqual({
      ok: false,
      reason: `timestamp_ms ${signedAtMs} is more than ${MAX_CLOCK_SKEW_MS}ms before the request's ts (${TS})`,
    });
  });

  it("accepts a receipt signed on a clock the bound ahead of P's", async () => {
    const s = await buildScenario({ signedAtMs: TS + 500 + MAX_CLOCK_SKEW_MS, arrivedMs: TS + 500 });
    expect((await pLive(s)).ok).toBe(true);
  });

  it("refuses a receipt signed later than the bound after the response arrived", async () => {
    const signedAtMs = TS + 500 + MAX_CLOCK_SKEW_MS + 1;
    const s = await buildScenario({ signedAtMs, arrivedMs: TS + 500 });
    expect(await pLive(s)).toEqual({
      ok: false,
      reason: `timestamp_ms ${signedAtMs} is more than ${MAX_CLOCK_SKEW_MS}ms after the response arrived (${TS + 500})`,
    });
  });
});

describe("verifyReceiptVArchival (§2.2.2 audit)", () => {
  it("verifies against the archival key", async () => {
    const v = await audit(await buildScenario());
    if (!v.ok) throw new Error(v.reason);
    expect(v.trustedUnderCompromise).toBe(true);
  });

  it("holds a receipt signed at the compromise untrustworthy (§2.7)", async () => {
    const s = await buildScenario();
    const v = await audit(s, { compromiseNotice: { compromisedAtMs: s.signedAtMs, verified: true } });
    if (!v.ok) throw new Error(v.reason);
    expect(v.trustedUnderCompromise).toBe(false);
  });

  it("keeps trust in a receipt signed before the compromise", async () => {
    const s = await buildScenario();
    const v = await audit(s, { compromiseNotice: { compromisedAtMs: s.signedAtMs + 1, verified: true } });
    if (!v.ok) throw new Error(v.reason);
    expect(v.trustedUnderCompromise).toBe(true);
  });

  it("refuses against another key", async () => {
    const s = await buildScenario();
    expect(await audit(s, { resolvePubkey: () => new Uint8Array(32).fill(0xfe) }))
      .toEqual({ ok: false, reason: "Ed25519 verify failed" });
  });

  it("asks for the key of the epoch the receipt names, and refuses one the auditor holds no key for (step 7)", async () => {
    const s = await buildScenario();
    const asked: number[] = [];
    const none = (epoch: number) => {
      asked.push(epoch);
      return null;
    };
    expect(await audit(s, { resolvePubkey: none })).toEqual({ ok: false, reason: `pubkey unavailable for epoch ${EPOCH}` });
    expect(asked).toEqual([EPOCH]);
  });

  it("refuses a receipt whose nonce is not the claimed request's (step 4)", async () => {
    const s = await buildScenario({ nonce: new Uint8Array(16).fill(0x00) });
    expect(await audit(s)).toEqual({ ok: false, reason: "nonce mismatch" });
  });

  it("refuses claimed request bytes that are no canonical request", async () => {
    const s = await buildScenario();
    expect(await audit(s, { requestCanon: encoder.encode("DIFFERENT REQUEST") }))
      .toEqual({ ok: false, reason: NOT_A_REQUEST });
  });

  it("refuses a claimed answer of another status than the one A signed (step 13)", async () => {
    const s = await buildScenario();
    expect(await audit(s, { responseStatus: 204 }))
      .toEqual({ ok: false, reason: "status 200 is not the response's status (204)" });
  });

  it("refuses a receipt signed earlier than the gate admits the claimed request (step 12)", async () => {
    const signedAtMs = TS - MAX_CLOCK_SKEW_MS - 1;
    const s = await buildScenario({ signedAtMs });
    expect(await audit(s)).toEqual({
      ok: false,
      reason: `timestamp_ms ${signedAtMs} is more than ${MAX_CLOCK_SKEW_MS}ms before the request's ts (${TS})`,
    });
  });

  it("holds no clock of its own: a receipt signed a day after its request verifies", async () => {
    const s = await buildScenario({ signedAtMs: TS + 86_400_000 });
    expect((await audit(s)).ok).toBe(true);
  });
});

describe("a receipt that names a delegation (§2.1)", () => {
  const delegation = encoder.encode("principal/0123/task/");

  it("verifies a receipt that names a delegation", async () => {
    const s = await buildScenario({ delegation });
    const live = await pLive(s);
    if (!live.ok) throw new Error(live.reason);
    expect(live.commitment.delegation).toEqual(delegation);
    const archived = await audit(s);
    if (!archived.ok) throw new Error(archived.reason);
    expect(archived.commitment.delegation).toEqual(delegation);
  });

  it("refuses a receipt whose delegation was changed after it was signed", async () => {
    const s = await buildScenario({ delegation });
    const decoded = decodeReceiptHeader(s.headerValue);
    if (!decoded.ok) throw new Error(decoded.reason);
    const changed = encodeReceiptEnvelope({
      commitment: { ...decoded.value.commitment, delegation: encoder.encode("principal/0123/other/") },
      signature:  decoded.value.signature,
    });
    expect(await audit(s, { headerValue: base64UrlEncode(changed) }))
      .toEqual({ ok: false, reason: "Ed25519 verify failed" });
  });
});
