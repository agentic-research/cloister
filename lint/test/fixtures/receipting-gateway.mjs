// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A stand-in for the gateway whose answers carry the receipts the gateway's
// edge writes. Each request is recorded as it arrives, and answered with what
// the test's `answer` gives for it, through the gateway's receipt emitter
// (`buildEmissionContext`, `attachReceipt`, src/routes/receipt-emitter.ts),
// signed by a key made for the test (`RECEIPT_SIGNING_KEY`), over the request's
// canonical bytes as the gateway's lease check reads them: its method, the URL
// it names on the stand-in's origin, the lease's ts and nonce, and the body as
// it arrived (`canonicalRequestBytes`, src/wire/lease-envelope.ts). What the
// test's `sent` makes of the signed answer is written to the wire as it is.

import { createHash } from "node:crypto";
import { createServer } from "node:http";

import { attachReceipt, buildEmissionContext } from "../../../src/routes/receipt-emitter.ts";
import { base64Encode, base64UrlDecode } from "../../../src/wire/base64.ts";
import { canonicalRequestBytes } from "../../../src/wire/lease-envelope.ts";

/**
 * A receipt key made for one test: the gateway's setting for it,
 * `RECEIPT_SIGNING_KEY` (the base64 of its seed and then its public key), and
 * its public key, the base64 of its 32 bytes, as a shim is given it.
 */
export async function receiptKey() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicKey = base64UrlDecode(String(jwk.x));
  return {
    setting: base64Encode(new Uint8Array([...base64UrlDecode(String(jwk.d)), ...publicKey])),
    publicKey: base64Encode(publicKey),
  };
}

/**
 * What a shim holds a receipt to (`ReceiptPin`, src/harness-shim/receipt-pin.ts):
 * the public key `key` names, at `epoch`, named by the SHA-256 of the key,
 * which the receipts of a gateway that names no actor name.
 *
 * @param {{ publicKey: string }} key
 * @param {number} [epoch]
 */
export function pinOf(key, epoch = 1) {
  const bytes = base64UrlDecode(key.publicKey);
  return { key: bytes, epoch, actorFp: new Uint8Array(createHash("sha256").update(bytes).digest()) };
}

/**
 * @typedef {{ method: string, url: string, headers: import("node:http").IncomingHttpHeaders, body: Uint8Array }} Arrived
 */

/**
 * The stand-in, which listens nowhere until the test listens on it.
 *
 * @param {object} options
 * @param {{ setting: string }} options.key  the key its receipts are signed with
 * @param {(request: Arrived) => Response} options.answer  the answer the edge's route gives a request
 * @param {Record<string, string>} [options.env]  more of the gateway's environment (`RECEIPT_EPOCH`, `INTERLACE_ACTOR_FP`)
 * @param {(answer: Response, request: Arrived) => Response | Promise<Response>} [options.sent]  what reaches the wire of the signed answer
 */
export function receiptingGateway({ key, answer, env = {}, sent = (signed) => signed }) {
  /** @type {Arrived[]} */
  const arrived = [];
  const server = createServer((req, res) => {
    /** @type {Uint8Array[]} */
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => respond().catch((error) => {
      // A stand-in that fails answers so, rather than leave the test waiting.
      res.statusCode = 500;
      res.end(`the stand-in gateway failed: ${error instanceof Error ? error.message : String(error)}`);
    }));
    async function respond() {
      const request = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: new Uint8Array(Buffer.concat(chunks)),
      };
      arrived.push(request);
      const address = /** @type {import("node:net").AddressInfo} */ (server.address());
      const nonce = base64UrlDecode(String(req.headers["x-signet-nonce"]));
      const requestCanon = canonicalRequestBytes(
        request.method,
        `http://127.0.0.1:${address.port}${request.url}`,
        String(req.headers["x-signet-ts"]),
        nonce,
        request.body,
      );
      const context = await buildEmissionContext({
        env: /** @type {any} */ ({ RECEIPT_SIGNING_KEY: key.setting, ...env }),
        // Its declaration names no actor, so its environment's is the one its receipts name.
        declared: "",
        requestCanon,
        nonce,
      });
      const wire = await sent(await attachReceipt(answer(request), context), request);
      res.statusCode = wire.status;
      wire.headers.forEach((value, name) => res.setHeader(name, value));
      res.end(new Uint8Array(await wire.arrayBuffer()));
    }
  });
  return { server, arrived };
}
