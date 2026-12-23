// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A run's receipt signer (cli/lib/harness/receipt-signer.mjs; ADR-0042,
// amended 2026-12-23), asked over the host's loopback address as the run's
// gateway asks it: by the run's token, at the two paths of notme's contract,
// through the gateway's own client (`httpReceiptSigner`,
// src/wire/receipt-delegated-signer.ts). The receipt it signs is held to the
// verifier a peer runs (`verifyReceiptPLive`, src/wire/receipt-verify.ts),
// against the run's master.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";

import { RUN_EPOCH, devAuthority } from "../../lib/harness/dev-authority.mjs";
import {
  MAX_COMMITMENT_BYTES,
  REQUEST_TIMEOUT_MS,
  TIMEOUT_CHECK_INTERVAL_MS,
  serveReceiptSigner,
} from "../../lib/harness/receipt-signer.mjs";
import { base64Decode, base64UrlEncode } from "../../../src/wire/base64.ts";
import {
  DelegatedReceiptSignError,
  DelegatedReceiptSigner,
  httpReceiptSigner,
  signDelegatedCommitmentToHeader,
} from "../../../src/wire/receipt-delegated-signer.ts";
import { buildHeadersCommittedBytes, encodeCommitment, sha256 } from "../../../src/wire/receipts.ts";
import { verifyReceiptPLive } from "../../../src/wire/receipt-verify.ts";
import { bearerTokenProblem } from "../../../vault/src/kek-source.ts";

const TEXT = new TextEncoder();

/** A signer for a run's authority, stopped when the test ends. */
async function servedSigner(t, authority, options) {
  const signer = await serveReceiptSigner(authority, options);
  t.after(() => signer.close());
  return signer;
}

/** A run's authority, its clock the test's. */
const runAuthority = () => devAuthority({ lifetimeSeconds: 300, confinementDigest: null });

/** The master's public key as a key Node verifies with. */
function masterKey(/** @type {{masterPubB64Std: string}} */ authority) {
  return createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(base64Decode(authority.masterPubB64Std)).toString("base64url") },
    format: "jwk",
  });
}

/** A commitment to an answer of the gateway's, as the emitter writes one, signed by `authority` now. */
function commitmentOf(authority, more = {}) {
  return {
    nonce: new Uint8Array(16).fill(0x42),
    requestHash: new Uint8Array(32).fill(0x01),
    status: 200,
    bodyHash: new Uint8Array(32).fill(0x02),
    headersHash: new Uint8Array(32).fill(0x03),
    timestampMs: Date.now(),
    actorFp: authority.actorFp,
    epoch: authority.epoch,
    ...more,
  };
}

/** The status, headers and JSON body of `response`. */
async function answerOf(response) {
  return { status: response.status, headers: response.headers, body: await response.json() };
}

/**
 * The answer to a request whose body is sent only as far as `body` goes, or
 * not at all: the request is never ended, so what comes back is what the
 * signer answered before the body was whole.
 */
function answerBeforeBody(origin, { method = "POST", path, headers, body }) {
  const { hostname, port } = new URL(origin);
  return new Promise((resolveAnswer, rejectAnswer) => {
    const request = httpRequest({ host: hostname, port: Number(port), method, path, headers, agent: false });
    request.on("error", rejectAnswer);
    request.once("response", (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.once("end", () => {
        request.destroy();
        resolveAnswer({
          status: response.statusCode,
          headers: response.headers,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
      });
    });
    if (body === undefined) request.flushHeaders();
    else request.write(body);
  });
}

/**
 * `promise`, or a rejection naming `what` once `ms` have passed, whichever
 * comes first. The timer is cleared either way.
 */
function bounded(promise, ms, what) {
  let timer;
  const late = new Promise((_resolve, rejectLate) => {
    timer = setTimeout(() => rejectLate(new Error(`${what} took more than ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * A connection to `origin` that sends the bytes of `sent` and no more: when
 * its first bytes arrive, and, once it closes, what it received, as text, and
 * how long it was open.
 */
function rawConnection(origin, sent) {
  const { hostname, port } = new URL(origin);
  const opened = Date.now();
  const socket = connect({ host: hostname, port: Number(port) });
  let received = "";
  const firstBytes = new Promise((resolveBytes) => socket.once("data", () => resolveBytes(undefined)));
  socket.on("data", (chunk) => {
    received += chunk.toString("latin1");
  });
  const closed = new Promise((resolveClosed, rejectClosed) => {
    socket.once("error", rejectClosed);
    socket.once("close", () => resolveClosed({ received, openMs: Date.now() - opened }));
  });
  socket.once("connect", () => {
    if (sent !== "") socket.write(sent);
  });
  return { socket, firstBytes, closed };
}

/** The head of a request to sign a commitment, by the run's token, with `more` header lines, unended. */
function signingHead(signer, more = []) {
  return [
    "POST /sign-receipt HTTP/1.1",
    `Host: ${new URL(signer.origin).host}`,
    `Authorization: Bearer ${signer.token}`,
    "Content-Type: application/cbor",
    ...more,
  ].join("\r\n");
}

test("it listens on the host's loopback address at a port the system gives it, and its token is 32 random bytes in hex, a bearer token the gateway reads", async (t) => {
  const authority = await runAuthority();
  const one = await servedSigner(t, authority);
  const other = await servedSigner(t, authority);
  for (const signer of [one, other]) {
    const url = new URL(signer.origin);
    assert.equal(url.protocol, "http:");
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.origin, signer.origin, "the origin is written as a URL parser writes one");
    assert.notEqual(url.port, "");
    const bytes = Buffer.from(signer.token, "hex");
    assert.equal(bytes.length, 32);
    assert.equal(bytes.toString("hex"), signer.token, "the token is hex and nothing else");
    assert.equal(bearerTokenProblem(signer.token), null);
  }
  assert.notEqual(one.origin, other.origin);
  assert.notEqual(one.token, other.token);
});

test("it answers only a request that carries the run's token, and refuses one without it with 401 before it reads anything else", async (t) => {
  const authority = await runAuthority();
  const signer = await servedSigner(t, authority);
  const wrong = "0".repeat(64) === signer.token ? "1".repeat(64) : "0".repeat(64);
  const refused = [
    undefined,
    `Bearer ${wrong}`,
    `Basic ${signer.token}`,
    `Bearer ${signer.token}x`,
    `Bearer ${signer.token.slice(1)}`,
    "Bearer",
    signer.token,
  ];
  for (const authorization of refused) {
    const headers = authorization === undefined ? {} : { authorization };
    // An unknown path, and a request the route would refuse, are refused as
    // unauthenticated first.
    for (const [path, init] of [
      ["/receipt-facts", {}],
      ["/elsewhere", {}],
      ["/sign-receipt", { method: "POST", body: "{}", headers: { ...headers, "content-type": "application/json" } }],
    ]) {
      const answer = await answerOf(await fetch(`${signer.origin}${path}`, { headers, ...init }));
      assert.equal(answer.status, 401, `${String(authorization)} ${path}`);
      assert.equal(answer.headers.get("www-authenticate"), "Bearer");
      assert.equal(answer.headers.get("connection"), "close");
      assert.deepEqual(answer.body, { error: "unauthorized" });
    }
  }
  // An unauthenticated request whose body is too large is refused for its
  // credential, not its size.
  const unauthenticated = await answerBeforeBody(signer.origin, {
    path: "/sign-receipt",
    headers: { "content-type": "application/cbor", "content-length": String(MAX_COMMITMENT_BYTES + 1) },
  });
  assert.equal(unauthenticated.status, 401);
  // The scheme is read in any case, after one or more spaces (RFC 9110 §11.1).
  for (const authorization of [`Bearer ${signer.token}`, `bearer ${signer.token}`, `BEARER   ${signer.token}`]) {
    const answer = await fetch(`${signer.origin}/receipt-facts`, { headers: { authorization } });
    assert.equal(answer.status, 200, authorization);
    await answer.body?.cancel();
  }
});

test("its facts are the authority's: its actor fingerprint, as base64url, and its epoch", async (t) => {
  const authority = await runAuthority();
  const signer = await servedSigner(t, authority);
  const answer = await answerOf(await fetch(`${signer.origin}/receipt-facts`, {
    headers: { authorization: `Bearer ${signer.token}` },
  }));
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("content-type"), "application/json");
  assert.equal(answer.headers.get("cache-control"), "no-store");
  // Every answer closes its connection, so no request is sent on one it is closing.
  assert.equal(answer.headers.get("connection"), "close");
  assert.deepEqual(answer.body, { actorFp: base64UrlEncode(authority.actorFp), epoch: RUN_EPOCH });
  assert.deepEqual(await httpReceiptSigner(signer.origin, signer.token).receiptFacts(), {
    actorFp: authority.actorFp,
    epoch: RUN_EPOCH,
  });
});

test("a commitment the authority signs comes back as a signature its master verifies, and one it refuses as a 422 with its code", async (t) => {
  const authority = await runAuthority();
  const signer = await servedSigner(t, authority);
  const client = httpReceiptSigner(signer.origin, signer.token);
  const bytes = encodeCommitment(commitmentOf(authority));
  const signed = await client.signReceipt(bytes);
  assert.equal(signed.ok, true);
  assert.equal(signed.epoch, RUN_EPOCH);
  assert.equal(verify(null, bytes, masterKey(authority), signed.signature), true);

  const notAnswered = encodeCommitment(commitmentOf(authority, { status: 404 }));
  const answer = await answerOf(await fetch(`${signer.origin}/sign-receipt`, {
    method: "POST",
    headers: { authorization: `Bearer ${signer.token}`, "content-type": "application/cbor" },
    body: notAnswered,
  }));
  assert.equal(answer.status, 422);
  assert.deepEqual(answer.body, { code: "STATUS_NOT_2XX", message: "\"status\" must be 200..299, not 404" });
  assert.deepEqual(await client.signReceipt(notAnswered), {
    ok: false,
    code: "STATUS_NOT_2XX",
    message: "\"status\" must be 200..299, not 404",
  });
  // The gateway's signer throws the refusal, and signs no receipt with it.
  await assert.rejects(
    signDelegatedCommitmentToHeader(commitmentOf(authority, { status: 404 }), new DelegatedReceiptSigner(client)),
    (error) => error instanceof DelegatedReceiptSignError && error.code === "STATUS_NOT_2XX" &&
      error.message === "the receipt signer refused the commitment (STATUS_NOT_2XX): \"status\" must be 200..299, not 404",
  );
});

test("the gateway's signer, asking it, writes a receipt the verifier a peer runs accepts against the run's master", async (t) => {
  const authority = await runAuthority();
  const signer = await servedSigner(t, authority);
  const gateway = new DelegatedReceiptSigner(httpReceiptSigner(signer.origin, signer.token));
  const facts = await gateway.probe();
  assert.deepEqual(facts, { actorFp: authority.actorFp, epoch: RUN_EPOCH });

  // A request a lease signed, and the gateway's answer to it.
  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const requestTs = Date.now();
  const requestCanon = TEXT.encode(`POST\nhttp://127.0.0.1:8799/vault/proxy/fixture\n${requestTs}\n${base64UrlEncode(nonce)}\n{}`);
  const responseBody = TEXT.encode("{\"ok\":true}");
  const responseHeaders = new Headers({ "content-type": "application/json" });
  const { headerValue } = await signDelegatedCommitmentToHeader({
    nonce,
    requestHash: await sha256(requestCanon),
    status: 200,
    bodyHash: await sha256(responseBody),
    headersHash: await sha256(buildHeadersCommittedBytes(responseHeaders)),
    timestampMs: Date.now(),
    actorFp: facts.actorFp,
    epoch: facts.epoch,
  }, gateway);

  const masterPub = base64Decode(authority.masterPubB64Std);
  const verified = await verifyReceiptPLive({
    headerValue,
    expectedActorFp: authority.actorFp,
    currentEpoch: RUN_EPOCH,
    resolvePubkey: (epoch) => (epoch === RUN_EPOCH ? masterPub : null),
    requestCanon,
    responseBody,
    responseHeaders,
    responseStatus: 200,
    nowMs: Date.now(),
  });
  assert.equal(verified.ok, true, verified.ok ? "" : verified.reason);
});

test("each path answers its one method, and no other target is a path: 405 and 404, each closing the connection", async (t) => {
  const authority = await runAuthority();
  const signer = await servedSigner(t, authority);
  const authorization = `Bearer ${signer.token}`;
  for (const [method, path, status, allow] of [
    ["POST", "/receipt-facts", 405, "GET"],
    ["GET", "/sign-receipt", 405, "POST"],
    ["PUT", "/sign-receipt", 405, "POST"],
    ["GET", "/receipt-facts?epoch=1", 404, null],
    ["GET", "/receipt-facts/", 404, null],
    ["GET", "/", 404, null],
  ]) {
    const answer = await answerOf(await fetch(`${signer.origin}${path}`, { method, headers: { authorization } }));
    assert.equal(answer.status, status, `${method} ${path}`);
    assert.equal(answer.headers.get("allow"), allow, `${method} ${path}`);
    assert.equal(answer.headers.get("connection"), "close");
    assert.deepEqual(answer.body, { error: status === 404 ? "not_found" : "method_not_allowed" });
  }
});

test("a commitment's media type is CBOR's, read by its essence: another type is 415", async (t) => {
  const authority = await runAuthority();
  const signer = await servedSigner(t, authority);
  const bytes = encodeCommitment(commitmentOf(authority));
  const ask = (headers) => fetch(`${signer.origin}/sign-receipt`, {
    method: "POST",
    headers: { authorization: `Bearer ${signer.token}`, ...headers },
    body: bytes,
  });
  for (const contentType of [undefined, "application/json", "application/cbor-seq", "not a media type"]) {
    const answer = await answerOf(await ask(contentType === undefined ? {} : { "content-type": contentType }));
    assert.equal(answer.status, 415, String(contentType));
    assert.equal(answer.headers.get("accept"), "application/cbor");
    assert.deepEqual(answer.body, { error: "unsupported_media_type" });
  }
  const parameters = await ask({ "content-type": "Application/CBOR; profile=receipt" });
  assert.equal(parameters.status, 200);
  await parameters.body?.cancel();
});

test("a body of more than 64 KiB is refused with 413: by its declared length before a byte of it is sent, or as it arrives", async (t) => {
  const authority = await runAuthority();
  const signer = await servedSigner(t, authority);
  const authorization = `Bearer ${signer.token}`;
  const declared = await answerBeforeBody(signer.origin, {
    path: "/sign-receipt",
    headers: { authorization, "content-type": "application/cbor", "content-length": String(MAX_COMMITMENT_BYTES + 1) },
  });
  const arriving = await answerBeforeBody(signer.origin, {
    path: "/sign-receipt",
    headers: { authorization, "content-type": "application/cbor", "transfer-encoding": "chunked" },
    body: Buffer.alloc(MAX_COMMITMENT_BYTES + 1),
  });
  for (const answer of [declared, arriving]) {
    assert.equal(answer.status, 413);
    assert.equal(answer.headers.connection, "close");
    assert.deepEqual(answer.body, { error: "payload_too_large" });
  }
  // 64 KiB itself is read whole, and is no commitment.
  const whole = await answerOf(await fetch(`${signer.origin}/sign-receipt`, {
    method: "POST",
    headers: { authorization, "content-type": "application/cbor" },
    body: new Uint8Array(MAX_COMMITMENT_BYTES),
  }));
  assert.equal(whole.status, 422);
  assert.equal(whole.body.code, "NOT_A_COMMITMENT");
});

test("a signature the authority fails to make is a 500 that names nothing, and the failure is logged by its name alone", async (t) => {
  const lines = [];
  const failing = {
    actorFp: new Uint8Array(32),
    epoch: RUN_EPOCH,
    signReceipt: async () => {
      throw new RangeError("fixture failure not to be repeated");
    },
  };
  const signer = await servedSigner(t, failing, { log: (line) => lines.push(line) });
  const answer = await answerOf(await fetch(`${signer.origin}/sign-receipt`, {
    method: "POST",
    headers: { authorization: `Bearer ${signer.token}`, "content-type": "application/cbor" },
    body: new Uint8Array([0xa0]),
  }));
  assert.equal(answer.status, 500);
  assert.deepEqual(answer.body, { error: "signer_failure" });
  assert.deepEqual(lines, ["cloister — the run's receipt signer could not answer: RangeError"]);
});

test("a request not received whole within 5 s of its start, or a connection that sends none, is answered 408 and closed within a check of its bound", async (t) => {
  const lines = [];
  let logged;
  const firstLine = new Promise((resolveLine) => {
    logged = resolveLine;
  });
  const authority = await runAuthority();
  const signer = await servedSigner(t, authority, {
    log: (line) => {
      lines.push(line);
      logged(undefined);
    },
  });
  const bound = REQUEST_TIMEOUT_MS + 5 * TIMEOUT_CHECK_INTERVAL_MS;
  const held = await bounded(Promise.all([
    rawConnection(signer.origin, "").closed,
    // Its headers never end.
    rawConnection(signer.origin, signingHead(signer)).closed,
    // Its body is one byte of the ten it declares.
    rawConnection(signer.origin, `${signingHead(signer, ["Content-Length: 10"])}\r\n\r\nx`).closed,
  ]), bound, "the three connections' close");
  for (const { received, openMs } of held) {
    assert.equal(received, "HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n");
    assert.ok(openMs >= REQUEST_TIMEOUT_MS, `open for ${openMs} ms`);
    // Node looks for one on an interval, which would be 30 s unless set.
    assert.ok(openMs < REQUEST_TIMEOUT_MS + 3 * TIMEOUT_CHECK_INTERVAL_MS, `open for ${openMs} ms`);
  }
  // The request whose headers were read was the run's, and the signer says it ended.
  await bounded(firstLine, 2_000, "the signer's log");
  assert.deepEqual(lines, ["cloister — a request to the run's receipt signer ended before its body was whole."]);
});

test("close() stops it, a connection it holds mid-request included: it listens no more", async () => {
  const authority = await runAuthority();
  const signer = await serveReceiptSigner(authority);
  // Node answers 100 Continue once it has read a request's headers, so the
  // signer holds this request, whose body has not all arrived, when it closes.
  const held = rawConnection(
    signer.origin,
    `${signingHead(signer, ["Content-Length: 10", "Expect: 100-continue"])}\r\n\r\nx`,
  );
  await bounded(held.firstBytes, 2_000, "100 Continue");
  await bounded(signer.close(), 2_000, "close()");
  const { received } = await bounded(held.closed, 2_000, "the held connection's close");
  assert.equal(received, "HTTP/1.1 100 Continue\r\n\r\n");
  await assert.rejects(
    fetch(`${signer.origin}/receipt-facts`, { headers: { authorization: `Bearer ${signer.token}` } }),
    (error) => error instanceof TypeError && error.cause?.code === "ECONNREFUSED",
  );
});
