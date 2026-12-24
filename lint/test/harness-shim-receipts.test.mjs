// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The harness shim holds each answer on `/mcp` to the receipt the gateway
// signs (RECEIPTS.md §2.1), as a peer of the gateway does (§2.2.1): a 2xx
// answer is relayed once its receipt verifies against the key, epoch and
// fingerprint the shim is given, over the request the lease signed and the
// answer as it arrived, and one that carries none, or one that fails, is
// answered 502 with no byte of it relayed, as if the gateway had answered 5xx
// (§2.6). A 3xx, 4xx or 5xx owes none and is relayed as it is. The shim asks
// for the answer in the identity coding, whatever the harness asked for, since
// the receipt commits to the answer as the gateway writes it. A shim given no
// key answers `/mcp` itself (ADR-0040, amended 2026-12-23).
//
// The stand-in gateway signs each answer with the gateway's own receipt
// emitter (./fixtures/receipting-gateway.mjs), with a key made for each test.
//
// node:test, NOT vitest: the shim is a host-side Node program, and the worker
// tests run inside workerd, where `node:http.createServer` throws.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Server } from "node:http";
import { gzipSync } from "node:zlib";

import { createShimServer, receiptPin, startShim } from "../../src/harness-shim/index.ts";
import { base64Encode, base64UrlDecode } from "../../src/wire/base64.ts";
import { INTERLACE_RECEIPT_HEADER } from "../../src/wire/receipts.ts";
import { pinOf, receiptKey, receiptingGateway } from "./fixtures/receipting-gateway.mjs";

/**
 * An identity made for this run: a key pair generated here, and a certificate
 * that is not one. Nothing here verifies the chain, only the signature.
 */
async function runIdentity() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return { certB64: "Y2VydA", privSeedB64: jwk.d, pubKeyB64: jwk.x };
}

/** Listen on an ephemeral loopback port, and say which. */
async function listening(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

function closed(server) {
  return new Promise((resolve) => server.close(resolve));
}

/** An answer of the edge's: a JSON-RPC result. */
const RESULT = '{"jsonrpc":"2.0","id":1,"result":{"answer":"yes"}}';
const answerWith = (/** @type {number} */ status = 200) => () =>
  new Response(status === 204 || status === 205 ? null : RESULT, { status, headers: { "content-type": "application/json" } });

/**
 * The stand-in gateway, signing with `key` (a key made here, unless given),
 * and a shim in front of it holding receipts to `receipts` (the key's pin,
 * unless given). Each request is sent to the shim as the harness's client
 * sends one; what the shim says on stderr, and how often it asks for a
 * certificate, are recorded.
 *
 * @param {import("node:test").TestContext} t
 * @param {object} [options]
 * @param {{ setting: string, publicKey: string }} [options.key]
 * @param {ReturnType<typeof pinOf> | null} [options.receipts]
 * @param {() => Response} [options.answer]
 * @param {Record<string, string>} [options.env]
 * @param {Parameters<typeof receiptingGateway>[0]["sent"]} [options.sent]
 */
async function shimBeforeGateway(t, options = {}) {
  const key = options.key ?? (await receiptKey());
  const { server: gateway, arrived } = receiptingGateway({
    key,
    answer: options.answer ?? answerWith(200),
    env: options.env,
    sent: options.sent,
  });
  const gatewayOrigin = `http://127.0.0.1:${await listening(gateway)}`;
  const identity = await runIdentity();
  const asked = { count: 0 };
  const receipts = options.receipts === undefined ? pinOf(key) : options.receipts;
  const shim = createShimServer({ port: 0, cloisterBaseUrl: gatewayOrigin, preserveAuth: false, receipts, receiptLog: null }, () => {
    asked.count += 1;
    return identity;
  });
  const shimPort = await listening(shim);
  t.after(async () => {
    await closed(shim);
    await closed(gateway);
  });
  /** @type {string[]} */
  const said = [];
  t.mock.method(console, "error", (/** @type {string} */ line) => said.push(line));
  /**
   * @param {string} path
   * @param {Record<string, string>} [headers]
   */
  async function send(path, headers = {}) {
    const res = await fetch(`http://127.0.0.1:${shimPort}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
      // A deadline, so a shim that never answers fails here rather than hangs.
      signal: AbortSignal.timeout(5_000),
    });
    return { status: res.status, headers: res.headers, text: await res.text() };
  }
  return { send, arrived, said, asked, key };
}

/** What the shim answers, and says, when it refuses a 200's receipt for `reason`. */
function refused(answer, said, reason) {
  assert.equal(answer.status, 502);
  assert.equal(answer.headers.get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(answer.text), { error: "shim_receipt_refused", reason });
  assert.equal(answer.headers.get(INTERLACE_RECEIPT_HEADER), null);
  assert.deepEqual(said, [`harness-shim: the gateway's 200 answer on /mcp is refused: ${reason}`]);
}

/** `signed` with its headers as `change` leaves them. */
function withHeaders(signed, change) {
  const headers = new Headers(signed.headers);
  change(headers);
  return new Response(signed.body, { status: signed.status, headers });
}

// ── relayed ──────────────────────────────────────────────────────────────

test("a 2xx whose receipt verifies is relayed as the gateway wrote it, its receipt with it", async (t) => {
  /** @type {string[]} */
  const receipts = [];
  const { send, said } = await shimBeforeGateway(t, {
    sent: (signed) => {
      receipts.push(String(signed.headers.get(INTERLACE_RECEIPT_HEADER)));
      return signed;
    },
  });
  const answer = await send("/mcp");
  assert.equal(answer.status, 200);
  assert.equal(answer.text, RESULT);
  assert.equal(answer.headers.get("content-type"), "application/json");
  assert.equal(answer.headers.get("content-length"), String(Buffer.byteLength(RESULT)));
  assert.equal(answer.headers.get(INTERLACE_RECEIPT_HEADER), receipts[0]);
  assert.deepEqual(said, []);
});

test("a 204 and a 205, which have no body, are relayed once their receipts verify", async (t) => {
  for (const status of [204, 205]) {
    await t.test(String(status), async (t) => {
      const { send, said } = await shimBeforeGateway(t, { answer: answerWith(status) });
      const answer = await send("/mcp");
      assert.equal(answer.status, status);
      assert.equal(answer.text, "");
      assert.notEqual(answer.headers.get(INTERLACE_RECEIPT_HEADER), null);
      assert.deepEqual(said, []);
    });
  }
});

test("a 3xx, 4xx or 5xx owes no receipt, and is relayed as it is", async (t) => {
  for (const status of [404, 500]) {
    await t.test(String(status), async (t) => {
      const { send, said } = await shimBeforeGateway(t, { answer: answerWith(status) });
      const answer = await send("/mcp");
      assert.equal(answer.status, status);
      assert.equal(answer.text, RESULT);
      // The emitter signs only a 2xx (RECEIPTS.md §2.6).
      assert.equal(answer.headers.get(INTERLACE_RECEIPT_HEADER), null);
      assert.deepEqual(said, []);
    });
  }
});

test("the answer is asked for in the identity coding, whatever the harness asked for", async (t) => {
  const { send, arrived } = await shimBeforeGateway(t);
  assert.equal((await send("/mcp", { "accept-encoding": "gzip, br" })).status, 200);
  assert.equal((await send("/mcp", { "accept-encoding": "identity;q=0" })).status, 200);
  assert.deepEqual(arrived.map(({ headers }) => headers["accept-encoding"]), ["identity", "identity"]);
});

test("a receipt signed at the epoch the shim is given, and by the fingerprint it is given, verifies", async (t) => {
  const key = await receiptKey();
  const fingerprint = "AB".repeat(32);
  const { send, said } = await shimBeforeGateway(t, {
    key,
    env: { RECEIPT_EPOCH: "7", RECEIPT_ACTOR_FP: fingerprint },
    receipts: { ...pinOf(key, 7), actorFp: new Uint8Array(32).fill(0xab) },
  });
  assert.equal((await send("/mcp")).status, 200);
  assert.deepEqual(said, []);
});

// ── refused ──────────────────────────────────────────────────────────────

test("a 2xx that carries no receipt is refused", async (t) => {
  const { send, said } = await shimBeforeGateway(t, {
    sent: (signed) => withHeaders(signed, (headers) => headers.delete(INTERLACE_RECEIPT_HEADER)),
  });
  refused(await send("/mcp"), said, "the answer carries no receipt");
});

test("a receipt signed by another key is refused", async (t) => {
  const key = await receiptKey();
  const other = await receiptKey();
  // The fingerprint the gateway's receipts name, and another key.
  const { send, said } = await shimBeforeGateway(t, {
    key,
    receipts: { ...pinOf(other), actorFp: pinOf(key).actorFp },
  });
  refused(await send("/mcp"), said, "Ed25519 verify failed");
});

test("a receipt that names another fingerprint is refused", async (t) => {
  const { send, said } = await shimBeforeGateway(t, { receipts: pinOf(await receiptKey()) });
  refused(await send("/mcp"), said, "actor_fp mismatch");
});

test("a receipt signed at an epoch the shim is not given is refused", async (t) => {
  const { send, said } = await shimBeforeGateway(t, { env: { RECEIPT_EPOCH: "2" } });
  refused(await send("/mcp"), said, "epoch 2 not in {1, -}");
});

test("a body changed after it was signed is refused", async (t) => {
  // As long as the signed one, so the length it is sent with is the one signed.
  const forged = RESULT.replace("yes", () => "no!");
  const { send, said } = await shimBeforeGateway(t, {
    sent: (signed) => new Response(forged, { status: signed.status, headers: signed.headers }),
  });
  refused(await send("/mcp"), said, "body_hash mismatch");
});

test("a header changed after it was signed is refused", async (t) => {
  const { send, said } = await shimBeforeGateway(t, {
    sent: (signed) => withHeaders(signed, (headers) => headers.set("content-type", "text/plain")),
  });
  refused(await send("/mcp"), said, "headers_hash mismatch");
});

test("an answer compressed after it was signed is refused, though fetch decodes its body", async (t) => {
  const { send, said } = await shimBeforeGateway(t, {
    sent: async (signed) => {
      const compressed = gzipSync(new Uint8Array(await signed.arrayBuffer()));
      return withHeaders(new Response(compressed, { status: signed.status, headers: signed.headers }), (headers) => {
        headers.set("content-encoding", "gzip");
        headers.set("content-length", String(compressed.byteLength));
      });
    },
  });
  refused(await send("/mcp"), said, "headers_hash mismatch");
});

test("a status changed after it was signed is refused", async (t) => {
  const { send, said } = await shimBeforeGateway(t, {
    sent: (signed) => new Response(signed.body, { status: 201, headers: signed.headers }),
  });
  const answer = await send("/mcp");
  assert.equal(answer.status, 502);
  const reason = "status 200 is not the response's status (201)";
  assert.deepEqual(JSON.parse(answer.text), { error: "shim_receipt_refused", reason });
  assert.deepEqual(said, [`harness-shim: the gateway's 201 answer on /mcp is refused: ${reason}`]);
});

test("the receipt of another request is refused", async (t) => {
  /** @type {string | null} */
  let first = null;
  const { send, said } = await shimBeforeGateway(t, {
    sent: (signed) => {
      first ??= String(signed.headers.get(INTERLACE_RECEIPT_HEADER));
      return withHeaders(signed, (headers) => headers.set(INTERLACE_RECEIPT_HEADER, String(first)));
    },
  });
  // The same answer, to a request the lease signs with another nonce.
  assert.equal((await send("/mcp")).status, 200);
  refused(await send("/mcp"), said, "nonce mismatch");
});

// ── no key ───────────────────────────────────────────────────────────────

test("a shim given no key answers /mcp itself, before a certificate is asked for, and still serves the vault", async (t) => {
  const { send, arrived, asked, said } = await shimBeforeGateway(t, { receipts: null });
  const answer = await send("/mcp");
  assert.equal(answer.status, 503);
  assert.deepEqual(JSON.parse(answer.text), { error: "shim_receipt_key_unset", setting: "HARNESS_SHIM_RECEIPT_KEY" });
  assert.equal(asked.count, 0);
  assert.deepEqual(arrived, []);
  // The vault's proxy signs no receipt yet (RECEIPTS.md §2.6), so its answers
  // are relayed unchecked, and a request to it needs no key.
  const vault = await send("/vault/proxy/svc/v1/messages");
  assert.equal(vault.status, 200);
  assert.equal(vault.text, RESULT);
  assert.equal(asked.count, 1);
  assert.deepEqual(arrived.map(({ url }) => url), ["/vault/proxy/svc/v1/messages"]);
  assert.deepEqual(said, []);
});

// ── the settings ─────────────────────────────────────────────────────────

const envOf = (settings) => (/** @type {string} */ name) => settings[name];
const sha256 = (/** @type {Uint8Array} */ bytes) => new Uint8Array(createHash("sha256").update(bytes).digest());

test("the key is read as the gateway reads a public key: base64 in either alphabet, padded or not, of 32 bytes", async () => {
  const { publicKey } = await receiptKey();
  const bytes = base64UrlDecode(publicKey);
  const unpaddedUrl = publicKey.replace(/=+$/, () => "").replaceAll("+", () => "-").replaceAll("/", () => "_");
  for (const text of [publicKey, unpaddedUrl]) {
    assert.deepEqual(receiptPin(envOf({ HARNESS_SHIM_RECEIPT_KEY: text })), { key: bytes, epoch: 1, actorFp: sha256(bytes) });
  }
});

test("the epoch and fingerprint are read as the gateway reads its own, and default as its own do", async () => {
  const { publicKey } = await receiptKey();
  const bytes = base64UrlDecode(publicKey);
  assert.deepEqual(
    receiptPin(envOf({ HARNESS_SHIM_RECEIPT_KEY: publicKey, HARNESS_SHIM_RECEIPT_EPOCH: "", HARNESS_SHIM_RECEIPT_ACTOR_FP: "" })),
    { key: bytes, epoch: 1, actorFp: sha256(bytes) },
  );
  for (const [text, epoch] of [["0", 0], ["7", 7], [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER]]) {
    assert.equal(receiptPin(envOf({ HARNESS_SHIM_RECEIPT_KEY: publicKey, HARNESS_SHIM_RECEIPT_EPOCH: text }))?.epoch, epoch);
  }
  for (const text of ["ab".repeat(32), "AB".repeat(32), "aB".repeat(32)]) {
    assert.deepEqual(
      receiptPin(envOf({ HARNESS_SHIM_RECEIPT_KEY: publicKey, HARNESS_SHIM_RECEIPT_ACTOR_FP: text }))?.actorFp,
      new Uint8Array(32).fill(0xab),
    );
  }
});

test("with no key, nothing is pinned, and an epoch or fingerprint set without one stops the shim by name", () => {
  assert.equal(receiptPin(envOf({})), null);
  assert.equal(receiptPin(envOf({ HARNESS_SHIM_RECEIPT_KEY: "" })), null);
  for (const setting of ["HARNESS_SHIM_RECEIPT_EPOCH", "HARNESS_SHIM_RECEIPT_ACTOR_FP"]) {
    assert.throws(() => receiptPin(envOf({ [setting]: "1" })), {
      name: "Error",
      message: `harness-shim: ${setting} is set, and HARNESS_SHIM_RECEIPT_KEY, the key it goes with, is not`,
    });
  }
});

test("a setting written any other way stops the shim, by its name and not its value", async () => {
  const { publicKey } = await receiptKey();
  /** @type {[Record<string, string>, string][]} */
  const table = [
    [{ HARNESS_SHIM_RECEIPT_KEY: "not base64!" }, "HARNESS_SHIM_RECEIPT_KEY is not base64 (RFC 4648 §4 or §5)"],
    [{ HARNESS_SHIM_RECEIPT_KEY: base64Encode(new Uint8Array(31)) }, "HARNESS_SHIM_RECEIPT_KEY is 31 bytes, and an Ed25519 public key is 32"],
    [{ HARNESS_SHIM_RECEIPT_KEY: base64Encode(new Uint8Array(64)) }, "HARNESS_SHIM_RECEIPT_KEY is 64 bytes, and an Ed25519 public key is 32"],
    ...["01", "+1", "-1", "1.0", "1e3", " 1", "0x10", "abc", String(Number.MAX_SAFE_INTEGER + 1)].map(
      (text) => /** @type {[Record<string, string>, string]} */ ([
        { HARNESS_SHIM_RECEIPT_KEY: publicKey, HARNESS_SHIM_RECEIPT_EPOCH: text },
        "HARNESS_SHIM_RECEIPT_EPOCH is not a whole number written in decimal digits",
      ]),
    ),
    [
      { HARNESS_SHIM_RECEIPT_KEY: publicKey, HARNESS_SHIM_RECEIPT_ACTOR_FP: "ab".repeat(31) + "a" },
      "HARNESS_SHIM_RECEIPT_ACTOR_FP is 63 characters long, where a fingerprint is 64 hex digits",
    ],
    [
      { HARNESS_SHIM_RECEIPT_KEY: publicKey, HARNESS_SHIM_RECEIPT_ACTOR_FP: `sha256:${"ab".repeat(32)}` },
      "HARNESS_SHIM_RECEIPT_ACTOR_FP is 71 characters long, where a fingerprint is 64 hex digits",
    ],
    [
      { HARNESS_SHIM_RECEIPT_KEY: publicKey, HARNESS_SHIM_RECEIPT_ACTOR_FP: "zz".repeat(32) },
      "HARNESS_SHIM_RECEIPT_ACTOR_FP is not 64 hex digits",
    ],
  ];
  for (const [settings, message] of table) {
    assert.throws(() => receiptPin(envOf(settings)), { name: "Error", message: `harness-shim: ${message}` }, JSON.stringify(settings));
  }
});

/**
 * Every setting a shim started by hand needs but its receipts': its
 * certificates come from a program it runs only when a request needs one, so
 * none is run here.
 */
const STARTS = {
  CLOISTER_BASE_URL: "http://127.0.0.1:9",
  HARNESS_SHIM_CERTIFICATE_COMMAND: "/nonexistent-cloister/bin/certificates",
};

test("a shim whose receipt settings stop it listens nowhere", (t) => {
  /** @type {unknown[][]} */
  const asked = [];
  // Where it is asked to listen, read without binding a port a test does not own.
  t.mock.method(Server.prototype, "listen", function (/** @type {unknown[]} */ ...args) {
    asked.push(args.slice(0, 2));
    return this;
  });
  assert.throws(() => startShim(envOf({ ...STARTS, HARNESS_SHIM_RECEIPT_EPOCH: "1" }), null), {
    name: "Error",
    message: "harness-shim: HARNESS_SHIM_RECEIPT_EPOCH is set, and HARNESS_SHIM_RECEIPT_KEY, the key it goes with, is not",
  });
  assert.deepEqual(asked, []);
  // Given its key, and with none, it listens.
  startShim(envOf({ ...STARTS, HARNESS_SHIM_RECEIPT_KEY: base64Encode(new Uint8Array(32).fill(1)) }), null);
  startShim(envOf(STARTS), null);
  assert.deepEqual(asked, [[8799, "127.0.0.1"], [8799, "127.0.0.1"]]);
});
