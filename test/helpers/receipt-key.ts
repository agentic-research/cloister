// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Test helper: a receipt signing key made when a test runs, the receipt a
// response carries, read and verified under it, and the key the gateway's CA
// bundle serves at a receipt's epoch.
//
// `RECEIPT_SIGNING_KEY` is the base64 of an Ed25519 keypair, 64 bytes: a seed
// and then that seed's public key (`loadReceiptSigner`,
// src/routes/receipt-emitter.ts, which refuses a pair whose halves disagree).
// The key is generated with Web Crypto for each test that asks; no key is
// committed.

import { CaBundleRoute } from "../../src/routes/ca-bundle.ts";
import type { Env } from "../../src/types.ts";
import { base64Encode, base64UrlDecode } from "../../src/wire/base64.ts";
import {
  INTERLACE_RECEIPT_HEADER,
  decodeReceiptHeader,
  encodeCommitment,
  verifyEd25519,
  type ReceiptCommitment,
} from "../../src/wire/receipts.ts";

/** A receipt signing key: the value `RECEIPT_SIGNING_KEY` takes, and the public key a receipt verifies under. */
export interface ReceiptKey {
  readonly setting:   string;
  readonly publicKey: Uint8Array;
}

/** A receipt signing key of its own, generated now. */
export async function receiptKey(): Promise<ReceiptKey> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const { d, x } = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  if (d === undefined || x === undefined) throw new Error("the generated key exported no seed or public key");
  const publicKey = base64UrlDecode(x);
  const keypair = new Uint8Array(64);
  keypair.set(base64UrlDecode(d), 0);
  keypair.set(publicKey, 32);
  return { setting: base64Encode(keypair), publicKey };
}

/**
 * The commitment `response`'s receipt signs, once its signature verifies
 * under `key`. Throws when the response carries no receipt, or one that does
 * not decode or does not verify.
 */
export async function verifiedReceipt(response: Response, key: ReceiptKey): Promise<ReceiptCommitment> {
  const header = response.headers.get(INTERLACE_RECEIPT_HEADER);
  if (header === null) throw new Error("the response carries no receipt");
  const decoded = decodeReceiptHeader(header);
  if (!decoded.ok) throw new Error(`the receipt does not decode: ${decoded.reason}`);
  const { commitment, signature } = decoded.value;
  if (!(await verifyEd25519(key.publicKey, signature, encodeCommitment(commitment)))) {
    throw new Error("the receipt's signature does not verify under the key");
  }
  return commitment;
}

/**
 * The key the gateway's CA bundle serves at `epoch`
 * (`GET /interlace/ca-bundle/<epoch>`), where a peer finds the key a receipt
 * that names the epoch verifies under (RECEIPTS.md §2.2.1 step 8). The
 * gateway records the key it signs with there before it signs (ADR-0007,
 * amended 2026-12-24). Throws when the bundle serves none.
 */
export async function servedReceiptKey(gateway: Env, epoch: number): Promise<Uint8Array> {
  const res = await new CaBundleRoute().handle(new Request(`https://gateway.test/interlace/ca-bundle/${epoch}`), gateway);
  if (res.status !== 200) throw new Error(`the CA bundle serves no key at epoch ${epoch}: ${res.status}`);
  const { signing_key_pubkey } = await res.json() as { signing_key_pubkey: string };
  return base64UrlDecode(signing_key_pubkey);
}
