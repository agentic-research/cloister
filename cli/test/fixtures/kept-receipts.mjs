// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Receipts kept of exchanges with a gateway, as a harness shim keeps them.
// Each is signed by the gateway's own emitter (`buildEmissionContext`,
// `attachReceipt`, src/routes/receipt-emitter.ts), with a key made for the test
// (`receiptKey`, lint/test/fixtures/receipting-gateway.mjs), for a request
// written as a lease signs one.

import { keptLine } from "../../../src/harness-shim/kept-receipt.ts";
import { attachReceipt, buildEmissionContext } from "../../../src/routes/receipt-emitter.ts";
import { base64Decode } from "../../../src/wire/base64.ts";
import { canonicalRequestBytes } from "../../../src/wire/lease-envelope.ts";
import { INTERLACE_RECEIPT_HEADER } from "../../../src/wire/receipts.ts";

/** @typedef {import("../../../src/harness-shim/kept-receipt.ts").KeptReceipt} KeptReceipt */

/**
 * What a shim keeps of one exchange with a gateway that signs with `key`.
 *
 * @param {{setting: string, publicKey: string}} key
 * @param {object} [exchange]
 * @param {Record<string, string>} [exchange.env]  more of the gateway's environment (`RECEIPT_EPOCH`, `INTERLACE_ACTOR_FP`)
 * @param {string} [exchange.method]
 * @param {string} [exchange.url]
 * @param {number} [exchange.ts]  when the request's lease is signed
 * @param {Response} [exchange.answer]
 * @returns {Promise<KeptReceipt>}
 */
export async function keptBy(key, {
  env = {},
  method = "POST",
  url = "http://127.0.0.1:8787/mcp",
  ts = Date.now(),
  answer = Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } }),
} = {}) {
  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const request = canonicalRequestBytes(method, url, String(ts), nonce, new TextEncoder().encode('{"id":1}'));
  const context = await buildEmissionContext({
    env: /** @type {any} */ ({ RECEIPT_SIGNING_KEY: key.setting, ...env }),
    declared: "",
    requestCanon: request,
    nonce,
  });
  if (context === null) throw new Error("the gateway's emitter signs nothing with this key");
  const signed = await attachReceipt(answer, context);
  return {
    receipt: String(signed.headers.get(INTERLACE_RECEIPT_HEADER)),
    request,
    status: signed.status,
    headers: signed.headers,
    body: new Uint8Array(await signed.arrayBuffer()),
    key: base64Decode(key.publicKey),
    arrivedMs: Date.now(),
  };
}

/** The log that keeps each of `kept`, a line each, as the shim writes it. */
export const logOf = (/** @type {KeptReceipt[]} */ ...kept) => kept.map((each) => `${keptLine(each)}\n`).join("");
