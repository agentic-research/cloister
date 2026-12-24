// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The harness shim signs the body the harness sends as it is, and sends those
// bytes on (interlace-spec 0.1.0 §3.2: the lease signs "the raw request
// body"). It once read the body as UTF-8 text and wrote the text back, so a
// body that is not UTF-8, a compressed one among them, reached cloister
// changed, under a signature over the changed bytes.
//
// node:test, NOT vitest: the shim is a host-side Node program, and the worker
// tests run inside workerd, where `node:http.createServer` throws (as
// harness-shim-cert-source.test.mjs beside this file says).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { createShimServer } from "../../src/harness-shim/index.ts";

/**
 * An identity made for this run: a key pair generated here, and a
 * certificate that is not one. Nothing here verifies the chain, only the
 * request's signature.
 */
async function runIdentity() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    identity: { certB64: "Y2VydA", privSeedB64: jwk.d, pubKeyB64: jwk.x },
    publicKey: pair.publicKey,
  };
}

/** Listen on an ephemeral loopback port, and say which. */
async function listening(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

function closed(server) {
  return new Promise((resolve) => server.close(resolve));
}

test("the shim signs a body that is not UTF-8 as it is, and sends those bytes on", async () => {
  const { identity, publicKey } = await runIdentity();
  // A gzip header, a byte order mark, and bytes no UTF-8 reads.
  const BODY = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xef, 0xbb, 0xbf, 0xff, 0xfe, 0x80, 0x00]);
  const PATH = "/vault/proxy/svc/v1/upload";

  /** What reached the stand-in for cloister: each request's headers and body. */
  const arrived = [];
  const cloister = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      arrived.push({ headers: req.headers, body: Buffer.concat(chunks) });
      res.end("ok");
    });
  });
  const cloisterBaseUrl = `http://127.0.0.1:${await listening(cloister)}`;
  const shim = createShimServer(
    { port: 0, cloisterBaseUrl, preserveAuth: false, receipts: null, receiptLog: null },
    () => identity,
  );
  try {
    const shimPort = await listening(shim);
    const res = await fetch(`http://127.0.0.1:${shimPort}${PATH}`, {
      method: "POST",
      body: BODY,
      // A deadline, so a shim that never answers fails here rather than hangs.
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ok");
  } finally {
    await closed(shim);
    await closed(cloister);
  }

  assert.equal(arrived.length, 1);
  const [{ headers, body }] = arrived;
  assert.deepEqual([...body], [...BODY], "cloister receives the bytes the harness sent");

  // The signature is over the four fields' UTF-8, each ended by an LF, and
  // then the body's bytes (§3.2), written here from the request as it arrived.
  const head = new TextEncoder().encode(
    `POST\n${cloisterBaseUrl}${PATH}\n${headers["x-signet-ts"]}\n${headers["x-signet-nonce"]}\n`,
  );
  const signed = new Uint8Array([...head, ...BODY]);
  const signature = Buffer.from(headers["x-signet-sig"], "base64url");
  assert.equal(
    await crypto.subtle.verify("Ed25519", publicKey, signature, signed),
    true,
    "the lease signs the bytes cloister receives",
  );
});
