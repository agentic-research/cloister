/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// A signer the gateway asks to sign its receipts: notme's `ReceiptSigner` RPC
// entrypoint (notme ADR-014 / cloister-35ccf7), and a run's, asked over HTTP
// (ADR-0042, amended 2026-12-23).
//
// It states its facts and signs the bytes it is given, and decides nothing of
// what a receipt says. The emitter writes the commitment, and writes it again
// when the signer's epoch moved from the facts it states (`epochMoved`):
// test/routes/receipt-emitter.test.ts holds what it does with both.

import { describe, expect, it } from "vitest";
import {
  DelegatedReceiptSignError,
  DelegatedReceiptSigner,
  ReceiptSignerAnswerError,
  delegatedReceiptSignerFrom,
  epochMoved,
  httpReceiptSigner,
  type HttpFetch,
} from "../../src/wire/receipt-delegated-signer.ts";
import { base64Encode, base64UrlEncode } from "../../src/wire/base64.ts";
import { encodeCommitment, type ReceiptCommitment } from "../../src/wire/receipts.ts";

const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);

function commitment(): ReceiptCommitment {
  return {
    nonce:       bytes(16, 0x01),
    requestHash: bytes(32, 0x02),
    status:      200,
    bodyHash:    bytes(32, 0x03),
    headersHash: bytes(32, 0x04),
    timestampMs: 1_700_000_000_000,
    actorFp:     bytes(32, 0xaa),
    epoch:       1,
  };
}

/** A stand-in for notme's entrypoint: it states `facts`, and signs each commitment, or refuses it with the code `refusal`. */
function fakeRemote(facts: { actorFp: Uint8Array; epoch: number }, refusal: string | null = null) {
  const seen: Uint8Array[] = [];
  let factsCalls = 0;
  return {
    seen,
    get factsCalls() { return factsCalls; },
    async receiptFacts() {
      factsCalls += 1;
      return facts;
    },
    async signReceipt(canonical: Uint8Array) {
      seen.push(new Uint8Array(canonical));
      if (refusal !== null) return { ok: false as const, code: refusal, message: `synthetic ${refusal}` };
      return { ok: true as const, signature: bytes(64, 0x7f), epoch: facts.epoch };
    },
  };
}

/** The error `promise` rejects with. */
function refusalOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => { throw new Error("it resolved"); }, (error: unknown) => error);
}

describe("binding detection", () => {
  // These originally asserted a SHAPE check (`typeof b.signReceipt === "function"`).
  // That check was wrong and these tests passed anyway, because a plain object
  // literal really does lack the method. The integration suite caught it: a real
  // workerd service binding is an RPC PROXY, which synthesizes a callable for
  // any property name, so the check was a tautology against the only input that
  // mattered. Detection is now a capability PROBE — see below.
  it("only absence is detectable synchronously", () => {
    expect(delegatedReceiptSignerFrom(undefined)).toBeNull();
    expect(delegatedReceiptSignerFrom(null)).toBeNull();
  });

  it("any present binding yields a signer, pending the probe", () => {
    expect(delegatedReceiptSignerFrom(fakeRemote({ actorFp: bytes(32, 1), epoch: 1 }))).toBeInstanceOf(DelegatedReceiptSigner);
    // Including one that is definitely not a signer — that is the point. The
    // question cannot be answered without calling.
    expect(delegatedReceiptSignerFrom({ fetch: async () => new Response("") }))
      .toBeInstanceOf(DelegatedReceiptSigner);
  });
});

describe("the capability probe", () => {
  it("accepts a far side returning well-formed facts", async () => {
    const remote = fakeRemote({ actorFp: bytes(32, 0xaa), epoch: 3 });
    expect(await new DelegatedReceiptSigner(remote).probe()).toEqual({ actorFp: bytes(32, 0xaa), epoch: 3 });
  });

  it("rejects a binding whose receiptFacts throws (wrong entrypoint / unreachable)", async () => {
    const signer = new DelegatedReceiptSigner({
      async receiptFacts(): Promise<{ actorFp: Uint8Array; epoch: number }> {
        throw new Error("no such method");
      },
      async signReceipt() { return { ok: true as const, signature: bytes(64, 1), epoch: 1 }; },
    });
    expect(await signer.probe()).toBeNull();
  });

  it("rejects a far side answering with the wrong SHAPE", async () => {
    // A fetch-only binding answers *something*. Requiring the shape only the
    // real entrypoint produces is what separates "answered" from "answered
    // correctly" — the distinction the old check could not make.
    const wrongType = new DelegatedReceiptSigner({
      async receiptFacts() { return { actorFp: "not-bytes", epoch: 1 } as never; },
      async signReceipt() { return { ok: true as const, signature: bytes(64, 1), epoch: 1 }; },
    });
    expect(await wrongType.probe()).toBeNull();

    const wrongLength = new DelegatedReceiptSigner({
      async receiptFacts() { return { actorFp: bytes(16, 1), epoch: 1 }; },
      async signReceipt() { return { ok: true as const, signature: bytes(64, 1), epoch: 1 }; },
    });
    expect(await wrongLength.probe()).toBeNull();

    const wrongEpoch = new DelegatedReceiptSigner({
      async receiptFacts() { return { actorFp: bytes(32, 1), epoch: 1.5 }; },
      async signReceipt() { return { ok: true as const, signature: bytes(64, 1), epoch: 1 }; },
    });
    expect(await wrongEpoch.probe()).toBeNull();
  });

  it("asks again each time, whatever the last answer was", async () => {
    const answers = [
      () => { throw new Error("transient"); },
      () => ({ actorFp: bytes(32, 0xcc), epoch: 2 }),
      () => ({ actorFp: bytes(32, 0xcc), epoch: 3 }),
    ];
    let asked = 0;
    const signer = new DelegatedReceiptSigner({
      async receiptFacts() { return answers[asked++]!(); },
      async signReceipt() { return { ok: true as const, signature: bytes(64, 1), epoch: 2 }; },
    });
    // A failure is not kept for the isolate's life, and neither are facts:
    // the signer may state another epoch the next time it is asked.
    expect(await signer.probe()).toBeNull();
    expect((await signer.probe())?.epoch).toBe(2);
    expect((await signer.probe())?.epoch).toBe(3);
  });
});

describe("signing", () => {
  const FACTS = { actorFp: bytes(32, 0xaa), epoch: 1 };

  it("sends the bytes it is given, once, and answers the signature", async () => {
    const remote = fakeRemote(FACTS);
    expect(await new DelegatedReceiptSigner(remote).sign(encodeCommitment(commitment()))).toEqual(bytes(64, 0x7f));
    // notme encodes the commitment again and requires a byte-for-byte match,
    // so what the emitter encoded is what it is sent.
    expect(remote.seen).toEqual([encodeCommitment(commitment())]);
    // A commitment says what the emitter wrote into it: no facts are asked for here.
    expect(remote.factsCalls).toBe(0);
  });

  it.each(["NOT_CANONICAL", "TIMESTAMP_OUT_OF_RANGE", "EPOCH_MISMATCH"])(
    "throws the signer's refusal with its code, after one attempt: %s", async (code) => {
    const remote = fakeRemote(FACTS, code);
    const refused = await refusalOf(new DelegatedReceiptSigner(remote).sign(encodeCommitment(commitment())));
    expect(refused).toBeInstanceOf(DelegatedReceiptSignError);
    // The code is a field of its own, so a caller branches on it, never on the text.
    expect((refused as DelegatedReceiptSignError).code).toBe(code);
    expect((refused as Error).message).toBe(`the receipt signer refused the commitment (${code}): synthetic ${code}`);
    expect(remote.seen).toHaveLength(1);
    expect(remote.factsCalls).toBe(0);
  });
});

describe("epochMoved — the one refusal the signer's facts, read again, can answer", () => {
  it("is the signer's refusal of a commitment for its epoch", () => {
    expect(epochMoved(new DelegatedReceiptSignError("EPOCH_MISMATCH", "the epoch is 4"))).toBe(true);
  });

  it.each([
    ["the signer's refusal for its actor", new DelegatedReceiptSignError("ACTOR_FP_MISMATCH", "EPOCH_MISMATCH")],
    ["the signer's refusal for its time", new DelegatedReceiptSignError("TIMESTAMP_OUT_OF_RANGE", "the clock moved")],
    ["an answer its contract does not write", new ReceiptSignerAnswerError("EPOCH_MISMATCH")],
    ["another error that says so", Object.assign(new Error("EPOCH_MISMATCH"), { code: "EPOCH_MISMATCH" })],
    ["text", "EPOCH_MISMATCH"],
    ["nothing", undefined],
  ])("is not %s", (_what, error) => {
    expect(epochMoved(error)).toBe(false);
  });
});

// ── a run's signer, asked over HTTP (ADR-0042, amended 2026-12-23) ────────
//
// `cloister run` serves its authority's signer on the host's loopback address
// (cli/lib/harness/receipt-signer.mjs, whose own tests serve it), and the
// gateway asks it through `httpReceiptSigner`. These read what the client
// sends and how it reads each answer, through a stand-in for its fetch.

/** A stand-in for the run's signer: what it was asked, and the answers it gives in turn, each made when asked. */
function signerAnswering(...answers: (() => Response)[]) {
  const asked: { url: string; init: RequestInit }[] = [];
  const request: HttpFetch = async (url, init) => {
    asked.push({ url, init });
    const answer = answers.shift();
    if (answer === undefined) throw new Error("the stand-in was asked more than it answers");
    return answer();
  };
  return { asked, request };
}

/** An answer whose body is `body` as JSON. */
const json = (body: unknown, status = 200, contentType = "application/json") => () =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": contentType } });

describe("httpReceiptSigner — a run's signer, asked over HTTP", () => {
  const ORIGIN = "http://127.0.0.1:4100";
  const TOKEN = "fixture-not-a-token";
  const FP = bytes(32, 0x5a);
  const SIGNATURE = bytes(64, 0x07);
  const AUTHORIZATION = "Bearer fixture-not-a-token";

  it("asks for the facts by GET with the run's token, and reads them as written", async () => {
    const { asked, request } = signerAnswering(json({ actorFp: base64UrlEncode(FP), epoch: 1 }));
    expect(await httpReceiptSigner(ORIGIN, TOKEN, request).receiptFacts()).toEqual({ actorFp: FP, epoch: 1 });
    expect(asked).toEqual([{ url: "http://127.0.0.1:4100/receipt-facts", init: { headers: { authorization: AUTHORIZATION } } }]);
  });

  it("sends a copy of the commitment's bytes as CBOR with the run's token, and reads the signature", async () => {
    const { asked, request } = signerAnswering(json({ signature: base64UrlEncode(SIGNATURE), epoch: 1 }));
    const committed = encodeCommitment(commitment());
    const sent = committed.slice();
    const signing = httpReceiptSigner(ORIGIN, TOKEN, request).signReceipt(committed);
    committed.fill(0);
    expect(await signing).toEqual({ ok: true, signature: SIGNATURE, epoch: 1 });
    expect(asked).toHaveLength(1);
    const { body, ...init } = asked[0]!.init;
    expect(asked[0]!.url).toBe("http://127.0.0.1:4100/sign-receipt");
    expect(init).toEqual({ method: "POST", headers: { authorization: AUTHORIZATION, "content-type": "application/cbor" } });
    expect(body).toEqual(sent);
  });

  it("reads a 422 as the signer's refusal, with its code and message", async () => {
    const { request } = signerAnswering(json({ code: "STATUS_NOT_2XX", message: "fixture refusal" }, 422));
    expect(await httpReceiptSigner(ORIGIN, TOKEN, request).signReceipt(bytes(1, 0xa0))).toEqual({
      ok: false, code: "STATUS_NOT_2XX", message: "fixture refusal",
    });
  });

  it("reads JSON by its media type's essence, whatever its case and parameters", async () => {
    const { request } = signerAnswering(json({ actorFp: base64UrlEncode(FP), epoch: 0 }, 200, "Application/JSON; charset=utf-8"));
    expect(await httpReceiptSigner(ORIGIN, TOKEN, request).receiptFacts()).toEqual({ actorFp: FP, epoch: 0 });
  });

  const NOT_FP = `the receipt signer's "actorFp" is not 32 bytes of base64url`;
  const NOT_EPOCH = `the receipt signer's "epoch" is not an unsigned integer`;
  it.each([
    ["a status it does not answer with", () => new Response("no", { status: 401 }), "the receipt signer answered 401, not 200"],
    ["another media type", () => new Response("{}", { headers: { "content-type": "text/plain" } }), "the receipt signer's answer is not application/json"],
    ["no media type", () => new Response(new Uint8Array([0x7b, 0x7d])), "the receipt signer's answer is not application/json"],
    ["text that is not JSON", () => new Response("{", { headers: { "content-type": "application/json" } }), "the receipt signer's answer is not JSON"],
    ["an array", json([]), "the receipt signer's answer is not a JSON object"],
    ["null", json(null), "the receipt signer's answer is not a JSON object"],
    ["a fingerprint of 31 bytes", json({ actorFp: base64UrlEncode(bytes(31, 1)), epoch: 1 }), NOT_FP],
    ["a fingerprint padded", json({ actorFp: `${base64UrlEncode(FP)}=`, epoch: 1 }), NOT_FP],
    ["a fingerprint in standard base64", json({ actorFp: base64Encode(bytes(32, 0xfb)), epoch: 1 }), NOT_FP],
    ["a fingerprint that is no text", json({ actorFp: 7, epoch: 1 }), NOT_FP],
    ["an epoch below zero", json({ actorFp: base64UrlEncode(FP), epoch: -1 }), NOT_EPOCH],
    ["an epoch with a fraction", json({ actorFp: base64UrlEncode(FP), epoch: 1.5 }), NOT_EPOCH],
    ["an epoch written as text", json({ actorFp: base64UrlEncode(FP), epoch: "1" }), NOT_EPOCH],
    ["an epoch past the safe integers", json({ actorFp: base64UrlEncode(FP), epoch: 2 ** 53 }), NOT_EPOCH],
  ])("refuses facts answered with %s", async (_what, answer, message) => {
    const { request } = signerAnswering(answer);
    const error = await refusalOf(httpReceiptSigner(ORIGIN, TOKEN, request).receiptFacts());
    expect(error).toBeInstanceOf(ReceiptSignerAnswerError);
    expect((error as Error).message).toBe(message);
  });

  it.each([
    ["a signature of 63 bytes", json({ signature: base64UrlEncode(bytes(63, 7)), epoch: 1 }),
      `the receipt signer's "signature" is not 64 bytes of base64url`],
    ["no epoch", json({ signature: base64UrlEncode(SIGNATURE) }), NOT_EPOCH],
    ["a refusal whose code is no text", json({ code: 7, message: "fixture refusal" }, 422), `the receipt signer's "code" is not text`],
    ["a refusal with no message", json({ code: "STATUS_NOT_2XX" }, 422), `the receipt signer's "message" is not text`],
    ["a refusal that is not JSON", () => new Response("refused", { status: 422, headers: { "content-type": "text/plain" } }),
      "the receipt signer's answer is not application/json"],
    ["a status it does not answer with", () => new Response("down", { status: 503 }), "the receipt signer answered 503, not 200"],
  ])("refuses a signing answered with %s", async (_what, answer, message) => {
    const { request } = signerAnswering(answer);
    const error = await refusalOf(httpReceiptSigner(ORIGIN, TOKEN, request).signReceipt(bytes(1, 0xa0)));
    expect(error).toBeInstanceOf(ReceiptSignerAnswerError);
    expect((error as Error).message).toBe(message);
  });

  it("is unavailable to the gateway when it cannot be reached or answers wrongly, and is asked again the next time", async () => {
    const unreachable: HttpFetch = async () => { throw new TypeError("fetch failed"); };
    expect(await new DelegatedReceiptSigner(httpReceiptSigner(ORIGIN, TOKEN, unreachable)).probe()).toBeNull();
    const { asked, request } = signerAnswering(
      () => new Response("no", { status: 401 }),
      json({ actorFp: base64UrlEncode(FP), epoch: 2 }),
    );
    const signer = new DelegatedReceiptSigner(httpReceiptSigner(ORIGIN, TOKEN, request));
    expect(await signer.probe()).toBeNull();
    expect(await signer.probe()).toEqual({ actorFp: FP, epoch: 2 });
    expect(asked).toHaveLength(2);
  });
});
