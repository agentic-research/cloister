/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
  runAuthority,
  type ReceiptEmissionContext,
} from "../../src/routes/receipt-emitter.ts";
import type { VerifiedLease } from "../../src/routes/lease-middleware.ts";
import { CaBundleRoute } from "../../src/routes/ca-bundle.ts";
import type { ReceiptKeyLedger } from "../../src/storage/actor-ca-bundle.ts";
import { receiptKeyLedger, trustStoreStub } from "../../src/trust-store.ts";
import { withTrustStoreOfItsOwn } from "../helpers/trust-store.ts";
import { MISCONFIGURED_RUNS } from "../helpers/run-authority.ts";
import { fetchedOrigin, originsDigest } from "../../src/wire/origin.ts";
import { receiptKey, verifiedReceipt } from "../helpers/receipt-key.ts";
import { NOT_AFTER } from "../wire/fixtures/cert-chain.ts";
import { base64Encode, base64UrlDecode, base64UrlEncode } from "../../src/wire/base64.ts";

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

  describe("the length the answer is sent with (RECEIPTS.md §2.1, amended 2026-12-23)", () => {
    /** The headers_hash of a response whose allowlisted headers are these alone. */
    const hashOf = (headers: Record<string, string>) => sha256(buildHeadersCommittedBytes(new Headers(headers)));

    /** The commitment of `wrapped`'s receipt, once its signature verifies. */
    async function commitmentOf(wrapped: Response) {
      const decoded = decodeReceiptHeader(wrapped.headers.get(INTERLACE_RECEIPT_HEADER) ?? "");
      if (!decoded.ok) throw new Error(`the receipt does not decode: ${decoded.reason}`);
      expect(await verifyEd25519(PUB, decoded.value.signature, encodeCommitment(decoded.value.commitment))).toBe(true);
      return decoded.value.commitment;
    }

    it("writes the length of the bytes it signs on an answer whose route wrote none, and commits to it", async () => {
      const wrapped = await attachReceipt(
        new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } }),
        await makeContext(),
      );
      expect(wrapped.headers.get("content-length")).toBe("11");
      expect((await commitmentOf(wrapped)).headersHash).toEqual(await hashOf({
        "access-control-expose-headers": INTERLACE_RECEIPT_HEADER,
        "content-length":                "11",
        "content-type":                  "application/json",
      }));
      expect(await wrapped.text()).toBe('{"ok":true}');
    });

    it("writes the length of the bytes it signs over a length the route wrote", async () => {
      const wrapped = await attachReceipt(
        new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json", "content-length": "999" } }),
        await makeContext(),
      );
      expect(wrapped.headers.get("content-length")).toBe("11");
      expect((await commitmentOf(wrapped)).headersHash).toEqual(await hashOf({
        "access-control-expose-headers": INTERLACE_RECEIPT_HEADER,
        "content-length":                "11",
        "content-type":                  "application/json",
      }));
    });

    it("writes no length on a 204, whatever the route wrote, and commits to none (RFC 9110 §8.6)", async () => {
      const wrapped = await attachReceipt(
        new Response(null, { status: 204, headers: { "content-length": "0" } }),
        await makeContext(),
      );
      expect(wrapped.status).toBe(204);
      expect(wrapped.headers.get("content-length")).toBeNull();
      const commitment = await commitmentOf(wrapped);
      expect(commitment.status).toBe(204);
      expect(commitment.headersHash).toEqual(await hashOf({ "access-control-expose-headers": INTERLACE_RECEIPT_HEADER }));
    });

    it("gives a 204 and a 205 a null body, as the Fetch standard makes a Response of a null body status, and signs the empty body", async () => {
      for (const status of [204, 205]) {
        const wrapped = await attachReceipt(new Response(null, { status }), await makeContext());
        expect(wrapped.status).toBe(status);
        expect(wrapped.body).toBeNull();
        // A 205 is sent with a length of 0 (RFC 9110 §15.3.6), a 204 with none.
        expect(wrapped.headers.get("content-length")).toBe(status === 204 ? null : "0");
        expect((await commitmentOf(wrapped)).bodyHash).toEqual(await sha256(new Uint8Array(0)));
      }
    });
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
  // The gateway records each key it signs with in the cluster's trust store
  // (ADR-0007, amended 2026-12-24), which the pool keeps for the whole file:
  // each test's is a store of its own.
  let own = env;
  let keys: ReceiptKeyLedger = receiptKeyLedger(env);
  beforeEach(() => {
    own = withTrustStoreOfItsOwn(env);
    keys = receiptKeyLedger(own);
  });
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
      signed = await receiptedAnswer(answer, withKey(key.setting), keys, LEASE, "test_route");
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

    const signed = await receiptedAnswer(new Response("{}"), withKey(key.setting), keys, LEASE, "test_route", origins);

    expect((await verifiedReceipt(signed, key)).originsHash).toEqual(await originsDigest(origins));
  });

  it("returns the answer itself when no lease admitted it, and logs nothing: the gate is off", async () => {
    const key = await receiptKey();
    const answer = new Response("{}");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let returned: Response;
    let lines: string[];
    try {
      returned = await receiptedAnswer(answer, withKey(key.setting), keys, undefined, "test_route");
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

    expect(await receiptedAnswer(answer, unsigned, keys, LEASE, "test_route")).toBe(answer);
  });

  it("records the key it signs with at the receipt's epoch before it signs, so the CA bundle serves the key a verifier finds by that epoch (RECEIPTS.md §2.2.1 step 8)", async () => {
    const key = await receiptKey();
    const signed = await receiptedAnswer(new Response("{}"), withKey(key.setting, { RECEIPT_EPOCH: "4" }), keys, LEASE, "test_route");

    const served = await new CaBundleRoute().handle(new Request("https://example.com/interlace/ca-bundle/4"), own);
    const entry = await served.json() as { status: string; signing_key_pubkey: string };
    expect(entry.status).toBe("active");
    expect(base64UrlDecode(entry.signing_key_pubkey)).toEqual(key.publicKey);
    expect((await verifiedReceipt(signed, { setting: "", publicKey: base64UrlDecode(entry.signing_key_pubkey) })).epoch).toBe(4);
  });

  /** What `run` returns, and the warnings it logged, parsed. */
  async function warned<T>(run: () => Promise<T>): Promise<{ value: T; warnings: unknown[] }> {
    // Restoring a spy clears its calls, so they are read before it is restored.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const value = await run();
      return { value, warnings: warn.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown) };
    } finally {
      warn.mockRestore();
    }
  }

  it("signs nothing with a key at an epoch recorded with another key: the answer goes whole and unsigned, the refusal logged by the binding's name", async () => {
    const key = await receiptKey();
    const other = await receiptKey();
    expect(await trustStoreStub(own).recordReceiptKey(1, other.publicKey)).toEqual({ recorded: true });
    const answer = new Response("{\"ok\":true}", { status: 200 });
    const { value: returned, warnings } = await warned(() =>
      receiptedAnswer(answer, withKey(key.setting, { NOTME_RECEIPTS: undefined }), keys, LEASE, "test_route"));

    expect(returned).toBe(answer);
    expect(returned.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
    expect(await returned.text()).toBe("{\"ok\":true}");
    expect(warnings).toEqual([{
      target: "test_route", op: "attach_receipt", outcome: "failed",
      err: {
        type: "ReceiptConfigError",
        message: "RECEIPT_SIGNING_KEY's key signs no receipt at epoch 1 (RECEIPT_EPOCH): epoch 1 is recorded with another key",
      },
    }]);
    expect((await trustStoreStub(own).getCaBundle(1))?.signing_key_pubkey_b64u).toBe(base64UrlEncode(other.publicKey));
  });

  it("signs nothing when its key cannot be recorded: the answer goes whole and unsigned, the failure logged under the route's name", async () => {
    const key = await receiptKey();
    const unrecordable: ReceiptKeyLedger = {
      record() { throw new Error("fixture: the trust store did not answer"); },
    };
    const answer = new Response("{\"ok\":true}", { status: 200 });
    const { value: returned, warnings } = await warned(() =>
      receiptedAnswer(answer, withKey(key.setting, { NOTME_RECEIPTS: undefined }), unrecordable, LEASE, "test_route"));

    expect(returned).toBe(answer);
    expect(returned.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
    expect(warnings).toEqual([{
      target: "test_route", op: "attach_receipt", outcome: "failed",
      err: { type: "Error", message: "fixture: the trust store did not answer" },
    }]);
  });

  it.each([300, 400, 401, 404, 500, 503])("returns a %s answer itself, and asks no signer anything (§2.6 owes none)", async (status) => {
    const asked: string[] = [];
    const recording = {
      async receiptFacts() { asked.push("receiptFacts"); return { actorFp: new Uint8Array(32), epoch: 1 }; },
      async signReceipt() { asked.push("signReceipt"); return { ok: false as const, code: "UNUSED", message: "unused" }; },
    };
    const answer = new Response("refused", { status });
    const delegating = Object.assign({}, env, { NOTME_RECEIPTS: recording as unknown as typeof env.NOTME_RECEIPTS }) as typeof env;

    expect(await receiptedAnswer(answer, delegating, keys, LEASE, "test_route")).toBe(answer);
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
      returned = await receiptedAnswer(answer, withKey(key.setting, { RECEIPT_EPOCH: "seven" }), keys, LEASE, "test_route");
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

  // ── in a run (ADR-0042, amended 2026-12-23 and 2026-12-24) ──────────────
  //
  // A run gives its gateway where its authority's signer listens, on the
  // host's loopback address, and the token it knows the gateway by. In dev
  // mode the gateway signs through it and no other signer: each other one
  // signs as an authority the run's gateway does not trust. The stand-in
  // answers the global fetch the client asks with, for a key made now. The
  // run gives its gateway that authority too, which the gateway publishes as
  // its actor and holds the signer's facts to.

  const SIGNER_ORIGIN = "http://127.0.0.1:4100";
  const SIGNER_TOKEN = "f".repeat(64);
  const inRun = (more: Record<string, unknown> = {}) =>
    Object.assign({}, env, {
      CLOISTER_MODE: "dev", DEV_RECEIPT_SIGNER: SIGNER_ORIGIN, DEV_RECEIPT_SIGNER_TOKEN: SIGNER_TOKEN, NOTME_RECEIPTS: undefined,
    }, more) as typeof env;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  /** A run's signer for a key made now, answering the gateway's fetch: refusing every commitment when given a refusal. */
  async function runSigner(refusal: { code: string; message: string } | null = null) {
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const { x } = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
    if (x === undefined) throw new Error("the generated key exported no public key");
    const publicKey = base64UrlDecode(x);
    const actorFp = await sha256(publicKey);
    const asked: string[] = [];
    const answer = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      asked.push(`${init?.method ?? "GET"} ${url}`);
      if (new Headers(init?.headers).get("authorization") !== `Bearer ${SIGNER_TOKEN}`) return json({ error: "unauthorized" }, 401);
      if (url === `${SIGNER_ORIGIN}/receipt-facts`) return json({ actorFp: base64UrlEncode(actorFp), epoch: 3 });
      if (url !== `${SIGNER_ORIGIN}/sign-receipt`) return json({ error: "not_found" }, 404);
      if (refusal !== null) return json(refusal, 422);
      const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, init?.body as Uint8Array));
      return json({ signature: base64UrlEncode(signature), epoch: 3 });
    };
    // What the run gives its gateway of the authority: its master, its epoch
    // and when the run made it (cli/lib/harness/launch.mjs `runVariables`).
    const variables = { DEV_CA_MASTER: base64Encode(publicKey), DEV_CA_EPOCH: "3", DEV_CA_ISSUED_AT_MS: "1700000000123" };
    return { key: { setting: "", publicKey }, actorFp, asked, answer, variables };
  }

  /** `run` with the global fetch answered by `answer`, and the warnings it logged, parsed. */
  async function withFetch<T>(answer: typeof fetch, run: () => Promise<T>): Promise<{ value: T; warnings: Record<string, unknown>[] }> {
    const origFetch = globalThis.fetch;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = answer;
    try {
      const value = await run();
      return { value, warnings: warn.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>) };
    } finally {
      globalThis.fetch = origFetch;
      warn.mockRestore();
    }
  }

  it("in a run, the run's authority signs a 2xx answer, and the operator's key does not", async () => {
    const run = await runSigner();
    const operator = await receiptKey();
    const answer = new Response("{\"ok\":true}", { status: 200, headers: { "content-type": "application/json" } });
    const { value: signed, warnings } = await withFetch(run.answer as typeof fetch, () =>
      receiptedAnswer(answer, inRun({ ...run.variables, RECEIPT_SIGNING_KEY: operator.setting }), keys, LEASE, "test_route"));

    const commitment = await verifiedReceipt(signed, run.key);
    expect(commitment.actorFp).toEqual(run.actorFp);
    expect(commitment.epoch).toBe(3);
    expect(commitment.nonce).toEqual(LEASE.nonce);
    expect(commitment.requestHash).toEqual(await sha256(LEASE.requestCanon));
    await expect(verifiedReceipt(signed, operator)).rejects.toThrow("the receipt's signature does not verify under the key");
    expect(run.asked).toEqual([`GET ${SIGNER_ORIGIN}/receipt-facts`, `POST ${SIGNER_ORIGIN}/sign-receipt`]);
    expect(warnings).toEqual([]);
    // The run's authority holds its key and publishes it: its facts carry none, and the gateway records nothing.
    expect(await trustStoreStub(own).listCaBundleEpochs()).toEqual([]);
    expect(await signed.text()).toBe("{\"ok\":true}");
  });

  it("a commitment the run's authority refuses leaves the answer whole and unsigned, the refusal logged under the route's name", async () => {
    const run = await runSigner({ code: "TIMESTAMP_OUT_OF_RANGE", message: "fixture refusal" });
    const answer = new Response("{\"ok\":true}", { status: 200 });
    const { value: returned, warnings } = await withFetch(run.answer as typeof fetch, () =>
      receiptedAnswer(answer, inRun(run.variables), keys, LEASE, "test_route"));

    expect(returned).toBe(answer);
    expect(returned.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
    expect(warnings).toEqual([{
      target: "test_route", op: "attach_receipt", outcome: "failed",
      err: {
        type: "DelegatedReceiptSignError",
        message: "the receipt signer refused the commitment (TIMESTAMP_OUT_OF_RANGE): fixture refusal",
      },
    }]);
  });

  it("a run's signer that cannot be reached leaves the answer unsigned: no other signer stands in, the operator's key included", async () => {
    const operator = await receiptKey();
    const { variables } = await runSigner();
    const answer = new Response("{\"ok\":true}", { status: 200 });
    const unreachable = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    const { value: returned, warnings } = await withFetch(unreachable, () =>
      receiptedAnswer(answer, inRun({ ...variables, RECEIPT_SIGNING_KEY: operator.setting }), keys, LEASE, "test_route"));

    expect(returned).toBe(answer);
    expect(returned.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
    expect(warnings).toEqual([{ target: "receipt_emitter", op: "load_signer", outcome: "run_signer_unavailable" }]);
  });

  it("outside dev mode the run's signer is not asked, and the operator's key signs", async () => {
    const run = await runSigner();
    const operator = await receiptKey();
    const answer = new Response("{\"ok\":true}", { status: 200 });
    const { value: signed } = await withFetch(run.answer as typeof fetch, () =>
      receiptedAnswer(answer, inRun({ CLOISTER_MODE: "prod", RECEIPT_SIGNING_KEY: operator.setting }), keys, LEASE, "test_route"));

    await verifiedReceipt(signed, operator);
    expect(run.asked).toEqual([]);
  });

  it.each([
    ["another actor", async () => base64Encode((await runSigner()).key.publicKey), "3"],
    ["another epoch", null, "4"],
  ])("in a run, a signer that answers %s than the run's authority signs nothing: the answer goes unsigned, and the log says why", async (_what, master, epoch) => {
    const run = await runSigner();
    const answer = new Response("{\"ok\":true}", { status: 200 });
    const variables = { ...run.variables, DEV_CA_MASTER: master === null ? run.variables.DEV_CA_MASTER : await master(), DEV_CA_EPOCH: epoch };
    const { value: returned, warnings } = await withFetch(run.answer as typeof fetch, () =>
      receiptedAnswer(answer, inRun(variables), keys, LEASE, "test_route"));

    expect(returned).toBe(answer);
    expect(returned.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
    expect(warnings).toEqual([{ target: "receipt_emitter", op: "load_signer", outcome: "run_signer_not_the_run_authority" }]);
    expect(run.asked).toEqual([`GET ${SIGNER_ORIGIN}/receipt-facts`]);
  });

  it.each(MISCONFIGURED_RUNS)(
    "in a run whose variables give %s, the answer goes unsigned, the setting named and its value not repeated", async (_what, more, type, message) => {
    const run = await runSigner();
    const answer = new Response("{\"ok\":true}", { status: 200 });
    const { value: returned, warnings } = await withFetch(run.answer as typeof fetch, () =>
      receiptedAnswer(answer, inRun({ ...run.variables, ...more }), keys, LEASE, "test_route"));

    expect(returned).toBe(answer);
    expect(warnings).toEqual([{ target: "test_route", op: "attach_receipt", outcome: "failed", err: { type, message } }]);
    for (const value of Object.values(more)) {
      if (value) expect(JSON.stringify(warnings).includes(value), value).toBe(false);
    }
    expect(run.asked).toEqual([]);
  });

  it("the run's authority is read from the run's variables in a run, and not outside one", async () => {
    const run = await runSigner();
    expect(await runAuthority(inRun(run.variables))).toEqual({
      master: run.key.publicKey,
      actorFp: run.actorFp,
      epoch: 3,
      issuedAtMs: 1_700_000_000_123,
    });
    // Outside dev mode, and in dev mode with no run's signer named, nothing of it is read, a malformed value included.
    const malformed = { ...run.variables, DEV_CA_MASTER: "bm90LWEta2V5", DEV_CA_ISSUED_AT_MS: "soon" };
    expect(await runAuthority(inRun({ ...malformed, CLOISTER_MODE: "prod" }))).toBeNull();
    expect(await runAuthority(inRun({ ...malformed, DEV_RECEIPT_SIGNER: "" }))).toBeNull();
  });

  const NOT_LOOPBACK =
    "DEV_RECEIPT_SIGNER is set and is not an origin on the host's loopback address, written http://127.0.0.1:<port> as a URL parser writes an origin";
  it.each([
    ["https", "https://127.0.0.1:4100"],
    ["a name for the host", "http://localhost:4100"],
    ["another loopback address", "http://127.0.0.2:4100"],
    ["the IPv6 loopback address", "http://[::1]:4100"],
    ["a path", "http://127.0.0.1:4100/"],
    ["a port written with a leading zero", "http://127.0.0.1:04100"],
    ["its scheme in capitals", "HTTP://127.0.0.1:4100"],
    ["text that is no URL", "127.0.0.1:4100"],
  ])("a run's signer written with %s is refused by name, and the answer goes unsigned", async (_what, origin) => {
    const run = await runSigner();
    const answer = new Response("{\"ok\":true}", { status: 200 });
    const { value: returned, warnings } = await withFetch(run.answer as typeof fetch, () =>
      receiptedAnswer(answer, inRun({ DEV_RECEIPT_SIGNER: origin }), keys, LEASE, "test_route"));

    expect(returned).toBe(answer);
    expect(warnings).toEqual([{
      target: "test_route", op: "attach_receipt", outcome: "failed", err: { type: "ReceiptConfigError", message: NOT_LOOPBACK },
    }]);
    expect(run.asked).toEqual([]);
  });

  it.each([
    ["no token", undefined,
      "DEV_RECEIPT_SIGNER is set and DEV_RECEIPT_SIGNER_TOKEN, the token the run's signer authenticates the gateway by, is not"],
    ["an empty token", "",
      "DEV_RECEIPT_SIGNER is set and DEV_RECEIPT_SIGNER_TOKEN, the token the run's signer authenticates the gateway by, is not"],
    ["a token with a space in it", "fixture not-a-token",
      "DEV_RECEIPT_SIGNER_TOKEN is set and is not a bearer token: it holds a character RFC 6750 §2.1's b64token does not, " +
      "at offset 7: a token is letters, digits and - . _ ~ + /, then any number of ="],
  ])("a run's signer given %s is refused by name, never repeating the token, and the answer goes unsigned", async (_what, token, message) => {
    const run = await runSigner();
    const answer = new Response("{\"ok\":true}", { status: 200 });
    const { value: returned, warnings } = await withFetch(run.answer as typeof fetch, () =>
      receiptedAnswer(answer, inRun({ DEV_RECEIPT_SIGNER_TOKEN: token }), keys, LEASE, "test_route"));

    expect(returned).toBe(answer);
    expect(warnings).toEqual([{ target: "test_route", op: "attach_receipt", outcome: "failed", err: { type: "ReceiptConfigError", message } }]);
    expect(JSON.stringify(warnings).includes("not-a-token")).toBe(false);
    expect(run.asked).toEqual([]);
  });
});
