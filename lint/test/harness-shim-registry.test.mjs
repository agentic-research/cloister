// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An OCI client that signs no lease pushes to the gateway's registry through
// the harness shim, where the shim is given that surface (ADR-0040, amended
// three times 2026-12-26). The shim signs each request of a push, which the
// registry admits by a lease, and relays its 2xx answer once the receipt it
// owes verifies, as it does on `/mcp` (harness-shim-receipts.test.mjs). Any
// other request goes on with no lease, since the registry answers it whoever
// asks, and its answer is relayed as it arrives.
//
// Which requests are a push's is the registry's own list (`OCI_PUSH_CLAIMS`,
// src/manifest/route-claims.ts). harness-shim-surfaces.test.mjs holds the shim's
// reading of it, and test/routes/oci-registry-push.test.ts the registry to it.
//
// node:test, NOT vitest: the shim is a host-side Node program, and the worker
// tests run inside workerd, where `node:http.createServer` throws.

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { text } from "node:stream/consumers";

import { INTERLACE_RECEIPT_HEADER } from "../../src/wire/receipts.ts";
import { answerTo, askingShim, closed, gatewayAnswering, linesOf, listening, settled, shimBefore, signedByItsLease } from "./fixtures/harness-shim.mjs";
import { pinOf, receiptKey, receiptingGateway } from "./fixtures/receipting-gateway.mjs";

/** How long each test may take: one whose answer or whose close never comes fails by its name. */
const BOUND_MS = 15_000;

/** A layer's bytes, which are no text. */
const LAYER = new Uint8Array([0x1f, 0x8b, 0x00, 0xff]);
const MANIFEST = '{"schemaVersion":2,"layers":[]}';
const DIGEST = `sha256:${"a".repeat(64)}`;
const UPLOAD = "/v2/app/blobs/uploads/one";
const BLOB = `/v2/app/blobs/${DIGEST}`;

/**
 * Each kind of request a push makes, what it sends, and the status the
 * registry answers it with.
 *
 * @type {Array<{ method: string, path: string, content?: string | Uint8Array, status: number }>}
 */
const PUSH = [
  { method: "POST", path: "/v2/app/blobs/uploads/", status: 202 },
  { method: "PATCH", path: UPLOAD, content: LAYER, status: 202 },
  { method: "GET", path: UPLOAD, status: 204 },
  { method: "HEAD", path: UPLOAD, status: 204 },
  { method: "PUT", path: `${UPLOAD}?digest=${DIGEST}`, content: LAYER, status: 201 },
  { method: "POST", path: `/v2/app/blobs/uploads/?digest=${DIGEST}`, content: LAYER, status: 201 },
  { method: "DELETE", path: UPLOAD, status: 204 },
  { method: "PUT", path: "/v2/app/manifests/1.0", content: MANIFEST, status: 201 },
];

/**
 * What a client may send of itself, none of which reaches the registry: a
 * credential, and lines the shim writes.
 *
 * @type {Array<[string, string]>}
 */
const CLIENTS_OWN = [
  ["Authorization", "Bearer a-client's-not-a-secret"],
  ["X-Harness-Authorization", "Bearer another-not-a-secret"],
  ["X-Signet-Sig", "the client's"],
  ["X-Signet-Ts", "the client's"],
  ["X-Signet-Nonce", "the client's"],
];

/** The two ways a shim treats a harness's credential, which it carries to no registry in either. */
const MODES = /** @type {const} */ ([["custody", false], ["audit", true]]);

/**
 * A stand-in for the registry that signs the receipt of each answer, and a
 * shim before it that is given that surface alone, and holds receipts to its
 * key.
 *
 * @param {import("node:test").TestContext} t
 * @param {{
 *   sent?: Parameters<typeof receiptingGateway>[0]["sent"],
 *   config?: Partial<import("../../src/harness-shim/index.ts").ShimConfig>,
 * }} [options]
 */
async function shimBeforeRegistry(t, { sent, config = {} } = {}) {
  const key = await receiptKey();
  const { server, arrived } = receiptingGateway({
    key,
    answer: ({ method, url }) => {
      const { status } = PUSH.find((push) => push.method === method && push.path === url) ?? { status: 404 };
      return new Response(null, { status, headers: { location: UPLOAD, "docker-distribution-api-version": "registry/2.0" } });
    },
    sent,
  });
  const origin = `http://127.0.0.1:${await listening(server)}`;
  t.after(() => closed(server));
  return { origin, arrived, ...await shimBefore(t, origin, { surfaces: ["oci"], receipts: pinOf(key), ...config }) };
}

// ── a push ───────────────────────────────────────────────────────────────

test("each request of a push is signed over what it sends, and its answer relayed once its receipt verifies", { timeout: BOUND_MS }, async (t) => {
  for (const [mode, preserveAuth] of MODES) {
    await t.test(mode, async (t) => {
      const { port, origin, arrived, asked, said, publicKey } = await shimBeforeRegistry(t, { config: { preserveAuth } });
      for (const { method, path, content = "", status } of PUSH) {
        const what = `${method} ${path}`;
        const answer = await answerTo(askingShim(port, {
          method,
          path,
          content,
          lines: [...CLIENTS_OWN, ["Content-Type", "application/octet-stream"], ["Content-Range", "0-3"], ["Accept-Encoding", "gzip"]],
        }));
        assert.equal(answer.statusCode, status, what);
        assert.equal(answer.headers.location, UPLOAD, `${what}: a path, which the client asks the shim for next`);
        assert.equal(typeof answer.headers[INTERLACE_RECEIPT_HEADER.toLowerCase()], "string", `${what}: with its receipt`);
        assert.equal(await text(answer), "", what);

        const request = arrived.at(-1);
        assert.ok(request !== undefined, what);
        assert.equal(`${request.method} ${request.url}`, what);
        assert.deepEqual(Buffer.from(request.body), Buffer.from(content), what);
        assert.equal(await signedByItsLease(publicKey, origin, request), true, `${what}: signed over the URL and the bytes the registry received`);
        const { authorization, "x-harness-authorization": harness, "content-type": type, "content-range": range, "accept-encoding": coding } = request.headers;
        assert.deepEqual(
          { authorization, harness, type, range, coding },
          { authorization: "Signet Y2VydA", harness: undefined, type: "application/octet-stream", range: "0-3", coding: "identity" },
          what,
        );
      }
      assert.equal(arrived.length, PUSH.length);
      assert.equal(asked.count, PUSH.length, "a certificate is asked for once a request");
      assert.deepEqual(said, []);
    });
  }
});

test("a push whose answer carries no receipt, or one that does not verify, is refused, and no byte of it relayed", { timeout: BOUND_MS }, async (t) => {
  for (const [what, field, value, reason] of /** @type {const} */ ([
    ["no receipt", INTERLACE_RECEIPT_HEADER, null, "the answer carries no receipt"],
    ["a Location that names another upload", "location", "/v2/app/blobs/uploads/two", "headers_hash mismatch"],
  ])) {
    await t.test(what, async (t) => {
      const { port, said } = await shimBeforeRegistry(t, {
        sent: (signed) => {
          const headers = new Headers(signed.headers);
          if (value === null) headers.delete(field);
          else headers.set(field, value);
          return new Response(signed.body, { status: signed.status, headers });
        },
      });
      const answer = await answerTo(askingShim(port, { method: "POST", path: "/v2/app/blobs/uploads/" }));
      assert.equal(answer.statusCode, 502);
      assert.equal(answer.headers.location, undefined);
      assert.deepEqual(JSON.parse(await text(answer)), { error: "shim_receipt_refused", reason });
      assert.deepEqual(said, [`harness-shim: the gateway's 202 answer on /v2/ is refused: ${reason}`]);
    });
  }
});

test("a push is carried to its end when its client leaves, and its receipt is kept with the request whole", { timeout: BOUND_MS }, async (t) => {
  /** @type {PromiseWithResolvers<void>} */
  const left = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const signed = Promise.withResolvers();
  /** @type {PromiseWithResolvers<import("../../src/harness-shim/receipt-log.ts").KeptReceipt>} */
  const kept = Promise.withResolvers();
  const { shim, port, said, origin, arrived } = await shimBeforeRegistry(t, {
    // The answer waits until the client has gone.
    sent: async (answer) => {
      signed.resolve();
      await left.promise;
      return answer;
    },
    config: { receiptLog: { keep: async (record) => kept.resolve(record), close: async () => {} } },
  });
  const arrival = once(shim, "request");
  const req = askingShim(port, { method: "PATCH", path: UPLOAD, content: LAYER }).on("error", () => {});
  const [, res] = await arrival;
  await signed.promise;
  req.destroy();
  await once(res, "close");
  left.resolve();
  const { status, request, headers } = await kept.promise;
  const { "x-signet-ts": ts, "x-signet-nonce": nonce } = arrived[0].headers;
  assert.deepEqual(
    { status, request: Buffer.from(request, "base64"), location: headers.location },
    {
      status: 202,
      request: Buffer.concat([Buffer.from(`PATCH\n${origin}${UPLOAD}\n${ts}\n${nonce}\n`), LAYER]),
      location: UPLOAD,
    },
  );
  await settled();
  assert.deepEqual(said, []);
});

// ── any other request ────────────────────────────────────────────────────

test("any other request goes on as its client wrote it, with no lease and no credential, and no certificate is asked for", { timeout: BOUND_MS }, async (t) => {
  for (const [mode, preserveAuth] of MODES) {
    await t.test(mode, async (t) => {
      /** @type {Array<{ request: string, lines: Array<[string, string]>, content: string }>} */
      const arrived = [];
      const { origin } = await gatewayAnswering(t, async (req, res) => {
        arrived.push({ request: `${req.method} ${req.url}`, lines: linesOf(req), content: await text(req) });
        res.writeHead(206, { "content-type": "application/octet-stream", "content-range": "bytes 0-3/9", "content-length": "4", "docker-content-digest": DIGEST });
        res.end("part");
      });
      const { port, asked, said } = await shimBefore(t, origin, { surfaces: ["oci"], preserveAuth, receipts: pinOf(await receiptKey()) });
      const reads = [
        ["GET", "/v2/"], ["GET", "/v2/_catalog?n=10"], ["GET", "/v2/app/tags/list"],
        ["HEAD", "/v2/app/manifests/1.0"], ["GET", "/v2/app/manifests/1.0"], ["HEAD", BLOB], ["GET", BLOB],
        // What the registry serves nothing for, which it says itself.
        ["DELETE", "/v2/app/manifests/1.0"], ["GET", `/v2/app/referrers/${DIGEST}`],
      ];
      for (const [method, path] of reads) {
        const what = `${method} ${path}`;
        const answer = await answerTo(askingShim(port, {
          method,
          path,
          lines: [...CLIENTS_OWN, ["Accept", "a/one"], ["Accept", "a/two"], ["Accept-Encoding", "gzip"], ["Range", "bytes=0-3"]],
        }));
        assert.equal(answer.statusCode, 206, what);
        const { "content-range": range, "content-length": length, "docker-content-digest": digest } = answer.headers;
        assert.deepEqual({ range, length, digest }, { range: "bytes 0-3/9", length: "4", digest: DIGEST }, what);
        assert.equal(await text(answer), method === "HEAD" ? "" : "part", what);
        assert.deepEqual(arrived.at(-1), {
          request: what,
          lines: [
            ["host", new URL(origin).host],
            ["accept", "a/one"],
            ["accept", "a/two"],
            ["accept-encoding", "gzip"],
            ["range", "bytes=0-3"],
            // The shim's own connection, which it keeps.
            ["connection", "keep-alive"],
          ],
          content: "",
        });
      }
      assert.equal(arrived.length, reads.length);
      assert.equal(asked.count, 0, "no certificate was asked for");
      assert.deepEqual(said, []);
    });
  }
});

test("a blob goes back as it comes, and a client that leaves it ends the request the shim made for it", { timeout: BOUND_MS }, async (t) => {
  await t.test("while the registry answers", async (t) => {
    const { gateway, origin } = await gatewayAnswering(t, (_req, res) => { res.write("one"); });
    const { port, said } = await shimBefore(t, origin, { surfaces: ["oci"], receipts: pinOf(await receiptKey()) });
    const arrival = once(gateway, "request");
    const answer = await answerTo(askingShim(port, { method: "GET", path: BLOB }));
    const [, res] = await arrival;
    const [part] = await once(answer, "data");
    assert.equal(String(part), "one", "the first of it, while the registry writes the rest");
    answer.on("error", () => {}).destroy();
    await once(res, "close");
    await settled();
    assert.deepEqual(said, []);
  });

  await t.test("before the registry answers", async (t) => {
    const { gateway, origin } = await gatewayAnswering(t, () => {});
    const { port, said } = await shimBefore(t, origin, { surfaces: ["oci"], receipts: pinOf(await receiptKey()) });
    const arrival = once(gateway, "request");
    const req = askingShim(port, { method: "GET", path: BLOB }).on("error", () => {});
    const [, res] = await arrival;
    req.destroy();
    await once(res, "close");
    await settled();
    assert.deepEqual(said, []);
  });
});

test("a shim given no key answers each request of a push itself, before a certificate is asked for, and forwards any other", { timeout: BOUND_MS }, async (t) => {
  /** @type {string[]} */
  const arrived = [];
  const { origin } = await gatewayAnswering(t, (req, res) => {
    arrived.push(`${req.method} ${req.url}`);
    res.end("{}");
  });
  const { port, asked } = await shimBefore(t, origin, { surfaces: ["oci"], receipts: null });
  for (const { method, path, content } of PUSH) {
    const answer = await answerTo(askingShim(port, { method, path, content }));
    assert.equal(answer.statusCode, 503, `${method} ${path}`);
    assert.equal(
      await text(answer),
      method === "HEAD" ? "" : '{"error":"shim_receipt_key_unset","setting":"HARNESS_SHIM_RECEIPT_KEY"}',
      `${method} ${path}`,
    );
  }
  assert.deepEqual(arrived, []);
  const answer = await answerTo(askingShim(port, { method: "GET", path: "/v2/app/manifests/1.0" }));
  assert.equal(await text(answer), "{}");
  assert.deepEqual(arrived, ["GET /v2/app/manifests/1.0"]);
  assert.equal(asked.count, 0);
});
