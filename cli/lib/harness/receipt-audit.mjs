// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The audit of a receipt log (`cloister receipts verify`; RECEIPTS.md §2.2.2):
// whose receipts the auditor says these are, and whether each line of the log
// keeps one. The harness shim writes the log
// (../../../src/harness-shim/receipt-log.ts).
//
// Each record carries the key the shim checked its receipt against. The audit
// holds no receipt to it: whoever writes the log writes that key too, so a log
// held to its own keys shows nothing of the gateway. The auditor names the
// actor, by one key or by a copy of the gateway's discovery index (ADR-0040,
// amended 2026-12-26).

import { keptReceipts } from "../../../src/harness-shim/kept-receipt.ts";
import { fingerprintDigest, isActorFingerprint } from "../../../src/routes/actor-fingerprint.ts";
import { base64Encode } from "../../../src/wire/base64.ts";
import { ed25519PublicKeyBytes } from "../../../src/wire/public-key.ts";
import { verifyReceiptVArchival } from "../../../src/wire/receipt-verify.ts";

/**
 * The actor an auditor holds a log's receipts to: the fingerprint each names,
 * and what the auditor holds of each epoch it signed at. A `marked` epoch is
 * one whose key the actor says leaked (RECEIPTS.md §2.7).
 *
 * @typedef {Object} Actor
 * @property {Uint8Array} fingerprint
 * @property {ReadonlyMap<number, {key: Uint8Array, marked: boolean}>} epochs
 */

/**
 * What a receipt that verifies covers: the request its lease signed, the
 * answer's status, and when the gateway signed, at which epoch. Times are
 * Unix milliseconds.
 *
 * @typedef {Object} VerifiedReceipt
 * @property {number} line  the record's line in the log, from 1
 * @property {string} method
 * @property {string} url
 * @property {number} requestedMs
 * @property {number} status
 * @property {number} epoch
 * @property {number} signedMs
 */

/** @typedef {{line: number, reason: string}} RefusedLine a line that does not verify, and why */

/**
 * The actor whose one key the auditor names.
 *
 * @param {import("../../../src/harness-shim/receipt-pin.ts").ReceiptPin} pin
 * @returns {Actor}
 */
export function pinnedActor(pin) {
  return { fingerprint: pin.actorFp, epochs: new Map([[pin.epoch, { key: pin.key, marked: false }]]) };
}

/**
 * The actor a copy of its discovery index names
 * (`/.well-known/interlace/index.json`; `InterlaceDoc`,
 * src/routes/well-known.ts). Throws a RangeError, which says why, for text
 * that is no index, that names no epoch or one epoch twice, or that does not
 * say of an epoch's key whether it leaked.
 *
 * @param {string} text
 * @returns {Actor}
 */
export function publishedActor(text) {
  /** @type {any} */
  let index;
  try {
    index = JSON.parse(text);
  } catch (error) {
    // The parser quotes the text it refuses.
    if (error instanceof SyntaxError) throw new RangeError("it is not JSON text");
    throw error;
  }
  const fingerprint = index?.actor?.fingerprint;
  if (typeof fingerprint !== "string" || !isActorFingerprint(fingerprint)) {
    throw new RangeError('its actor.fingerprint is not a fingerprint, which is "sha256:" and 64 lowercase hex digits');
  }
  if (!Array.isArray(index.epochs) || index.epochs.length === 0) throw new RangeError("it names no epoch, so no key");
  /** @type {Map<number, {key: Uint8Array, marked: boolean}>} */
  const epochs = new Map();
  for (const [at, entry] of index.epochs.entries()) {
    const epoch = entry?.epoch;
    if (!Number.isSafeInteger(epoch) || epoch < 0) throw new RangeError(`epochs[${at}] names no epoch`);
    if (epochs.has(epoch)) throw new RangeError(`it names epoch ${epoch} twice`);
    const { pubkey, compromise_notice: notice } = entry;
    if (typeof pubkey !== "string") throw new RangeError(`it gives epoch ${epoch} no pubkey`);
    // An index says this of every epoch it lists: null, or the notice.
    if (notice !== null && typeof notice !== "string") {
      throw new RangeError(`it does not say whether epoch ${epoch}'s key leaked (compromise_notice)`);
    }
    epochs.set(epoch, { key: ed25519PublicKeyBytes(pubkey, `epoch ${epoch}'s pubkey`), marked: notice !== null });
  }
  return { fingerprint: fingerprintDigest(fingerprint), epochs };
}

/**
 * Each line of the log whose bytes arrive in `log`, held to `actor`: the ones
 * that keep a receipt the actor signed for the request and the answer the
 * record holds, and the ones that do not, with why.
 *
 * @param {AsyncIterable<Uint8Array>} log
 * @param {Actor} actor
 * @returns {Promise<{verified: VerifiedReceipt[], refused: RefusedLine[]}>}
 */
export async function auditReceipts(log, actor) {
  /** @type {VerifiedReceipt[]} */
  const verified = [];
  /** @type {RefusedLine[]} */
  const refused = [];
  for await (const { line, kept } of keptReceipts(log)) {
    const audited = kept.ok ? await auditReceipt(kept.value, actor) : kept.reason;
    if (typeof audited === "string") refused.push({ line, reason: audited });
    else verified.push({ line, ...audited });
  }
  return { verified, refused };
}

/**
 * What the receipt `kept` holds covers, or why it does not verify.
 *
 * @param {import("../../../src/harness-shim/kept-receipt.ts").KeptReceipt} kept
 * @param {Actor} actor
 * @returns {Promise<Omit<VerifiedReceipt, "line"> | string>}
 */
async function auditReceipt(kept, actor) {
  const audited = await verifyReceiptVArchival({
    headerValue: kept.receipt,
    requestCanon: kept.request,
    responseBody: kept.body,
    responseHeaders: kept.headers,
    responseStatus: kept.status,
    resolvePubkey: (epoch) => actor.epochs.get(epoch)?.key ?? null,
    expectedActorFp: actor.fingerprint,
  });
  if (!audited.ok) {
    const key = base64Encode(kept.key);
    const named = [...actor.epochs.values()].some((epoch) => base64Encode(epoch.key) === key);
    return named ? audited.reason : `${audited.reason} (the shim held it to a key not named here: ${key})`;
  }
  const { commitment: { epoch, status, timestampMs }, request } = audited;
  if (actor.epochs.get(epoch)?.marked) return `the index says epoch ${epoch}'s key leaked (compromise_notice)`;
  return { method: request.method, url: request.url, requestedMs: request.ts, status, epoch, signedMs: timestampMs };
}
