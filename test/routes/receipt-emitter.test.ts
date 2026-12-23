/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  INTERLACE_RECEIPT_HEADER,
  buildHeadersCommittedBytes,
  decodeReceiptHeader,
  encodeCommitment,
  makeReceiptSignerFromKeypair,
  sha256,
  verifyEd25519,
} from "../../src/wire/receipts.ts";
import {
  attachReceipt,
  receiptedAnswer,
  type ReceiptEmissionContext,
} from "../../src/routes/receipt-emitter.ts";
import type { VerifiedLease } from "../../src/routes/lease-middleware.ts";
import { fetchedOrigin, originsDigest } from "../../src/wire/origin.ts";
import { receiptKey, verifiedReceipt } from "../helpers/receipt-key.ts";
import { NOT_AFTER } from "../wire/fixtures/cert-chain.ts";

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

async function makeContext(): Promise<ReceiptEmissionContext> {
  const signer = await makeReceiptSignerFromKeypair(KEYPAIR);
  return {
    requestCanon: new TextEncoder().encode("POST\n/mcp\n1700000000000\nnonce\n{}"),
    nonce:        new Uint8Array(16).fill(0xab),
    signer,
    actorFp:      new Uint8Array(32).fill(0x55),
    epoch:        1,
  };
}

describe("attachReceipt — per-request receipt emission", () => {
  it("emits Interlace-Receipt header on a 200 response", async () => {
    const ctx = await makeContext();
    const body = JSON.stringify({ ok: true });
    const resp = new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    const wrapped = await attachReceipt(resp, ctx);

    expect(wrapped.headers.get(INTERLACE_RECEIPT_HEADER)).not.toBeNull();
    const headerValue = wrapped.headers.get(INTERLACE_RECEIPT_HEADER)!;
    const decoded = decodeReceiptHeader(headerValue);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    // Signature must verify
    const canon = encodeCommitment(decoded.value.commitment);
    expect(await verifyEd25519(PUB, decoded.value.signature, canon)).toBe(true);

    // body_hash matches the wrapped body
    const expectedBodyHash = await sha256(new TextEncoder().encode(body));
    expect(Array.from(decoded.value.commitment.bodyHash)).toEqual(Array.from(expectedBodyHash));

    // headers_hash matches what the emitter would have computed
    const expectedHeadersHash = await sha256(buildHeadersCommittedBytes(wrapped.headers));
    expect(Array.from(decoded.value.commitment.headersHash)).toEqual(Array.from(expectedHeadersHash));
  });

  it("appends INTERLACE_RECEIPT_HEADER to Access-Control-Expose-Headers", async () => {
    const ctx = await makeContext();
    const resp = new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    const wrapped = await attachReceipt(resp, ctx);
    const expose = wrapped.headers.get("access-control-expose-headers");
    expect(expose).not.toBeNull();
    expect(expose!.toLowerCase()).toContain(INTERLACE_RECEIPT_HEADER.toLowerCase());
  });

  it("preserves an existing Access-Control-Expose-Headers list", async () => {
    const ctx = await makeContext();
    const resp = new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json", "access-control-expose-headers": "X-Trace-Id" },
    });
    const wrapped = await attachReceipt(resp, ctx);
    const expose = wrapped.headers.get("access-control-expose-headers");
    expect(expose).toContain("X-Trace-Id");
    expect(expose!.toLowerCase()).toContain(INTERLACE_RECEIPT_HEADER.toLowerCase());
  });

  it("passes 4xx through unchanged", async () => {
    const ctx = await makeContext();
    const resp = new Response("forbidden", { status: 403 });
    const wrapped = await attachReceipt(resp, ctx);
    expect(wrapped.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
  });

  it("passes 5xx through unchanged", async () => {
    const ctx = await makeContext();
    const resp = new Response("oops", { status: 500 });
    const wrapped = await attachReceipt(resp, ctx);
    expect(wrapped.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
  });

  it("signs an event-stream answer over its whole body, as it signs any other (ADR-0015, amended 2026-12-23)", async () => {
    const ctx = await makeContext();
    const body = "data: hello\n\n";
    const resp = new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
    const wrapped = await attachReceipt(resp, ctx);
    const decoded = decodeReceiptHeader(wrapped.headers.get(INTERLACE_RECEIPT_HEADER) ?? "");
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(await verifyEd25519(PUB, decoded.value.signature, encodeCommitment(decoded.value.commitment))).toBe(true);
    const bodyHash = await sha256(new TextEncoder().encode(body));
    expect(Array.from(decoded.value.commitment.bodyHash)).toEqual(Array.from(bodyHash));
    expect(wrapped.headers.get("content-type")).toBe("text/event-stream");
    expect(await wrapped.text()).toBe(body);
  });

  it("no-op when signer is null (Phase 1 mode)", async () => {
    const ctx: ReceiptEmissionContext = {
      requestCanon: new Uint8Array(0),
      nonce: new Uint8Array(16),
      signer: null,
      actorFp: new Uint8Array(32),
      epoch: 1,
    };
    const resp = new Response("{}", { status: 200 });
    const wrapped = await attachReceipt(resp, ctx);
    expect(wrapped.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
  });

  it("body_hash differs between two different bodies", async () => {
    const ctx = await makeContext();
    const a = await attachReceipt(new Response(`{"a":1}`, { status: 200 }), ctx);
    const b = await attachReceipt(new Response(`{"a":2}`, { status: 200 }), ctx);
    const ah = a.headers.get(INTERLACE_RECEIPT_HEADER)!;
    const bh = b.headers.get(INTERLACE_RECEIPT_HEADER)!;
    expect(ah).not.toBe(bh);
  });

  it("writes the clock as it signs into timestamp_ms: the time A signs (RECEIPTS.md §2.1)", async () => {
    const ctx = await makeContext();
    const signedAt = 1_800_000_000_123;
    let wrapped: Response;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(signedAt);
      wrapped = await attachReceipt(new Response("{}", { status: 200 }), ctx);
    } finally {
      vi.useRealTimers();
    }

    const decoded = decodeReceiptHeader(wrapped.headers.get(INTERLACE_RECEIPT_HEADER) ?? "");
    if (!decoded.ok) throw new Error(decoded.reason);
    expect(decoded.value.commitment.timestampMs).toBe(signedAt);
  });
});

// ── receiptedAnswer: what every lease-gated route answers through ─────────
//
// A route hands it the answer and the lease the gate verified (RECEIPTS.md
// §2.6; ADR-0007, amended 2026-12-23). The lease here is
// made up: the function reads only its canonical request bytes and nonce, which
// the gate verified before any route sees them.
describe("receiptedAnswer — the receipt a lease-gated answer carries", () => {
  const LEASE: VerifiedLease = {
    peerFp:       "sha256:" + "ab".repeat(32),
    scope:        "*",
    epoch:        7,
    notAfter:     NOT_AFTER,
    certFp:       "cd".repeat(32),
    nonce:        new Uint8Array(16).fill(0x42),
    requestCanon: new TextEncoder().encode("GET\nhttps://example.com/x\n1700000000000\nQkJCQkJCQkJCQkJCQkJCQg\n"),
    certDer:      new Uint8Array([0x30]),
    sig:          new Uint8Array(64),
  };
  const withKey = (setting: string, more: Record<string, unknown> = {}) =>
    Object.assign({}, env, { RECEIPT_SIGNING_KEY: setting }, more) as typeof env;

  it("signs a 2xx answer a lease admitted: its status and bytes, the lease's request and nonce, the clock as it signs", async () => {
    const key = await receiptKey();
    const answer = new Response("{\"ok\":true}", { status: 201, headers: { "content-type": "application/json" } });
    // Later than the request's ts, as a slow answer is signed: the receipt's
    // time is when it is signed, whatever the request's.
    const signedAt = 1_700_000_900_000;
    let signed: Response;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(signedAt);
      signed = await receiptedAnswer(answer, withKey(key.setting), LEASE, "test_route");
    } finally {
      vi.useRealTimers();
    }

    const receipt = await verifiedReceipt(signed, key);
    expect(receipt.status).toBe(201);
    expect(receipt.timestampMs).toBe(signedAt);
    expect(receipt.nonce).toEqual(LEASE.nonce);
    expect(receipt.requestHash).toEqual(await sha256(LEASE.requestCanon));
    expect(receipt.bodyHash).toEqual(await sha256(new TextEncoder().encode("{\"ok\":true}")));
    expect(receipt.originsHash).toBeUndefined();
    expect(await signed.text()).toBe("{\"ok\":true}");
  });

  it("commits to the origins the answer carries (ADR-0065)", async () => {
    const key = await receiptKey();
    const origins = [fetchedOrigin("https://example.com/page")];

    const signed = await receiptedAnswer(new Response("{}"), withKey(key.setting), LEASE, "test_route", origins);

    expect((await verifiedReceipt(signed, key)).originsHash).toEqual(await originsDigest(origins));
  });

  it("returns the answer itself when no lease admitted it, and logs nothing: the gate is off", async () => {
    const key = await receiptKey();
    const answer = new Response("{}");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let returned: Response;
    let lines: string[];
    try {
      returned = await receiptedAnswer(answer, withKey(key.setting), undefined, "test_route");
    } finally {
      lines = warn.mock.calls.map(([line]) => String(line));
      warn.mockRestore();
    }

    expect(returned).toBe(answer);
    expect(answer.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
    expect(lines).toEqual([]);
  });

  it("returns the answer itself when no signer is configured (§8.2's Phase 1)", async () => {
    const answer = new Response("{}");
    const unsigned = Object.assign({}, env, { RECEIPT_SIGNING_KEY: undefined }) as typeof env;

    expect(await receiptedAnswer(answer, unsigned, LEASE, "test_route")).toBe(answer);
  });

  it.each([300, 400, 401, 404, 500, 503])("returns a %s answer itself, and asks no signer anything (§2.6 owes none)", async (status) => {
    const asked: string[] = [];
    const recording = {
      async receiptFacts() { asked.push("receiptFacts"); return { actorFp: new Uint8Array(32), epoch: 1 }; },
      async signReceipt() { asked.push("signReceipt"); return { ok: false as const, code: "UNUSED", message: "unused" }; },
    };
    const answer = new Response("refused", { status });
    const delegating = Object.assign({}, env, { NOTME_RECEIPTS: recording as unknown as typeof env.NOTME_RECEIPTS }) as typeof env;

    expect(await receiptedAnswer(answer, delegating, LEASE, "test_route")).toBe(answer);
    expect(asked).toEqual([]);
  });

  it("answers whole and unsigned when signing fails, and logs the failure under the route's name", async () => {
    const key = await receiptKey();
    const answer = new Response("{\"page\":1}", { status: 200 });
    // Restoring a spy clears its calls, so they are read before it is restored.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let returned: Response;
    let lines: string[];
    try {
      returned = await receiptedAnswer(answer, withKey(key.setting, { RECEIPT_EPOCH: "seven" }), LEASE, "test_route");
    } finally {
      lines = warn.mock.calls.map(([line]) => String(line));
      warn.mockRestore();
    }

    expect(returned).toBe(answer);
    expect(returned.bodyUsed).toBe(false);
    expect(await returned.text()).toBe("{\"page\":1}");
    const failures = lines
      .map((line) => JSON.parse(line) as { target: string; op: string; outcome: string; err?: { type: string } })
      .filter((event) => event.op === "attach_receipt");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ target: "test_route", outcome: "failed", err: { type: "ReceiptConfigError" } });
  });
});
