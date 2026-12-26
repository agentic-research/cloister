// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Receipt verification — both audiences (RECEIPTS.md §2.2).
//
//   - P-live verification (§2.2.1): cloister AS CLIENT, verifying an
//     upstream actor's receipt at request time. Strict on
//     current/previous epoch tolerance.
//
//   - V-archival verification (§2.2.2): a kept receipt, at any later
//     time, against the auditor's key for the epoch it names + check
//     compromise notice timestamp.
//
// Both read the request a receipt answers from the bytes its lease signed
// (`readCanonicalRequest`), and check the commitment against that request and
// against the response the same way. They differ in epoch resolution, in the
// clock step 12 reads (a live peer has one that saw the response arrive; an
// auditor has none), and in compromise-notice handling.

import {
  buildHeadersCommittedBytes,
  decodeReceiptHeader,
  encodeCommitment,
  sha256,
  verifyEd25519,
  type ReceiptCommitment,
  type ReceiptEnvelope,
} from "./receipts.ts";
import { MAX_CLOCK_SKEW_MS, readCanonicalRequest, type CanonicalRequest } from "./lease-envelope.ts";

export interface PLiveVerifyArgs {
  /** Receipt envelope value from the `Interlace-Receipt` HTTP header. */
  headerValue: string;
  /** The expected actor fingerprint (32-byte raw). P pins this. */
  expectedActorFp: Uint8Array;
  /** The actor's current epoch + (optional) previous epoch. */
  currentEpoch: number;
  prevEpoch?: number;
  /** Master pubkey for the named epoch — lookup must succeed. */
  resolvePubkey: (epoch: number) => Uint8Array | null;
  /**
   * The bytes P's lease signed (interlace-spec 0.1.0 §3.2): the request the
   * receipt answers, whose nonce step 4 reads and whose ts step 12 reads.
   */
  requestCanon: Uint8Array;
  /** Bytes of the response body P observed. */
  responseBody: Uint8Array;
  /** Headers from the response P observed. */
  responseHeaders: Headers;
  /** The status code of the response P observed (step 13). */
  responseStatus: number;
  /** P's clock when the response arrived: the latest step 12 admits, less the lease's bound. */
  nowMs: number;
}

export type ReceiptVerifyResult =
  | { ok: true; commitment: ReceiptCommitment; envelope: ReceiptEnvelope }
  | { ok: false; reason: string };

/** Why a verifier refuses request bytes that are no request's canonical bytes. */
const NOT_A_REQUEST = "request_canon is no request's canonical bytes (interlace-spec 0.1.0 §3.2)";

/**
 * RECEIPTS.md §2.2.1 P-live verification.
 * Returns { ok: true, ... } iff every check passes.
 *
 * Failure reasons are typed-by-string for diagnostics; treat any
 * non-`ok: true` result as "MUST reject" per §2.6.
 */
export async function verifyReceiptPLive(args: PLiveVerifyArgs): Promise<ReceiptVerifyResult> {
  // Steps 1–3: decode + structural validation.
  const decoded = decodeReceiptHeader(args.headerValue);
  if (!decoded.ok) return { ok: false, reason: `decode: ${decoded.reason}` };
  const envelope = decoded.value;
  const c = envelope.commitment;

  // Steps 4 + 5: the request P sent.
  const request = readCanonicalRequest(args.requestCanon);
  if (request === null) return { ok: false, reason: NOT_A_REQUEST };
  const requestFails = await requestProblem(c, request, args.requestCanon);
  if (requestFails !== null) return { ok: false, reason: requestFails };

  // Step 6: actor_fp match.
  if (!constantTimeEqual(c.actorFp, args.expectedActorFp)) {
    return { ok: false, reason: "actor_fp mismatch" };
  }

  // Step 7: epoch tolerance.
  if (c.epoch !== args.currentEpoch && c.epoch !== args.prevEpoch) {
    return { ok: false, reason: `epoch ${c.epoch} not in {${args.currentEpoch}, ${args.prevEpoch ?? "-"}}` };
  }

  // Step 8 + 9: pubkey lookup + Ed25519 verify.
  const pubkey = args.resolvePubkey(c.epoch);
  if (pubkey === null) return { ok: false, reason: `pubkey unavailable for epoch ${c.epoch}` };
  const canonical = encodeCommitment(c);
  const sigOk = await verifyEd25519(pubkey, envelope.signature, canonical);
  if (!sigOk) return { ok: false, reason: "Ed25519 verify failed" };

  // Steps 10–13: the response P observed, and when A signed.
  const responseFails = await responseProblem(c, request, args, args.nowMs);
  if (responseFails !== null) return { ok: false, reason: responseFails };

  return { ok: true, commitment: c, envelope };
}

// ── Archival audit (§2.2.2) ───────────────────────────────────────────────

export interface VArchivalVerifyArgs {
  /** The receipt, as the answer's `Interlace-Receipt` header carried it. */
  headerValue: string;
  /**
   * The claimed request: the bytes its lease signed (interlace-spec 0.1.0
   * §3.2), whose nonce step 4 reads and whose ts step 12 reads. V re-derives
   * them, and they MUST agree with the archive.
   */
  requestCanon: Uint8Array;
  /** Expected response body bytes (V holds these from archive). */
  responseBody: Uint8Array;
  /** Expected response headers (V holds these from archive). */
  responseHeaders: Headers;
  /** The status code of the claimed response (step 13). */
  responseStatus: number;
  /**
   * The public key the auditor holds for an epoch, or null when it holds none.
   * It is asked for the epoch the receipt names, whichever that is, so no
   * caller chooses a receipt's key before the receipt is read.
   */
  resolvePubkey: (epoch: number) => Uint8Array | null;
  /** Expected actor fingerprint. */
  expectedActorFp: Uint8Array;
  /**
   * Compromise notice for the epoch, if any. When present + the
   * receipt's timestamp_ms >= notice.compromisedAtMs, the receipt is
   * untrustworthy per §2.7.
   */
  compromiseNotice?: { compromisedAtMs: number; verified: boolean };
}

export type VArchivalResult =
  | {
    ok: true;
    commitment: ReceiptCommitment;
    envelope: ReceiptEnvelope;
    /** The request the receipt answers, read from its canonical bytes. */
    request: CanonicalRequest;
    trustedUnderCompromise: boolean;
  }
  | { ok: false; reason: string };

/**
 * RECEIPTS.md §2.2.2 V-archival verification: §2.2.1's steps 4–6 and 9–13,
 * step 7 in its audit form (the archival bundle's key for any epoch it still
 * serves), and step 12 in its audit form: an auditor holds no clock that saw
 * the response arrive, so it checks only that A signed no earlier than the
 * request allows. Adds the compromise-notice timestamp gate.
 *
 * `trustedUnderCompromise` is true when the receipt remains trustworthy
 * (no notice OR notice exists but receipt was signed before compromise).
 * Caller MUST surface this distinction to the audit consumer per §2.7.
 */
export async function verifyReceiptVArchival(args: VArchivalVerifyArgs): Promise<VArchivalResult> {
  const decoded = decodeReceiptHeader(args.headerValue);
  if (!decoded.ok) return { ok: false, reason: `decode: ${decoded.reason}` };
  const envelope = decoded.value;
  const c = envelope.commitment;

  // Steps 4 + 5: the claimed request.
  const request = readCanonicalRequest(args.requestCanon);
  if (request === null) return { ok: false, reason: NOT_A_REQUEST };
  const requestFails = await requestProblem(c, request, args.requestCanon);
  if (requestFails !== null) return { ok: false, reason: requestFails };

  // Step 6.
  if (!constantTimeEqual(c.actorFp, args.expectedActorFp)) {
    return { ok: false, reason: "actor_fp mismatch" };
  }

  // Step 7 (audit form) + 9.
  const pubkey = args.resolvePubkey(c.epoch);
  if (pubkey === null) return { ok: false, reason: `pubkey unavailable for epoch ${c.epoch}` };
  const canonical = encodeCommitment(c);
  const sigOk = await verifyEd25519(pubkey, envelope.signature, canonical);
  if (!sigOk) return { ok: false, reason: "Ed25519 verify failed" };

  // Steps 10–13 (step 12 in its audit form).
  const responseFails = await responseProblem(c, request, args, null);
  if (responseFails !== null) return { ok: false, reason: responseFails };

  // §2.7 compromise-notice handling.
  let trustedUnderCompromise = true;
  if (args.compromiseNotice && args.compromiseNotice.verified) {
    if (c.timestampMs >= args.compromiseNotice.compromisedAtMs) {
      // Receipt signed AT or AFTER compromise — untrustworthy.
      trustedUnderCompromise = false;
    }
  }

  return { ok: true, commitment: c, envelope, request, trustedUnderCompromise };
}

// ── The checks both audiences make ────────────────────────────────────────

/**
 * Steps 4 and 5: the commitment answers `request`, whose canonical bytes are
 * `requestCanon`. Why not, or null.
 */
async function requestProblem(
  c:            ReceiptCommitment,
  request:      CanonicalRequest,
  requestCanon: Uint8Array,
): Promise<string | null> {
  // Step 4: nonce match.
  if (!constantTimeEqual(c.nonce, request.nonce)) return "nonce mismatch";

  // Step 5: request_hash match.
  const expectedRequestHash = await sha256(requestCanon);
  if (!constantTimeEqual(c.requestHash, expectedRequestHash)) return "request_hash mismatch";
  return null;
}

/** The response a verifier holds: what steps 10, 11 and 13 read. */
interface HeldResponse {
  responseBody:    Uint8Array;
  responseHeaders: Headers;
  responseStatus:  number;
}

/**
 * Steps 10 to 13, and the status a receipt is owed for (§2.6): the commitment
 * covers the response a verifier holds, and was signed when the request allows.
 * Why not, or null.
 *
 * `timestamp_ms` is when A signed the commitment (§2.1). A signs after it
 * admits the request, and the gate admits one only with its clock within
 * `MAX_CLOCK_SKEW_MS` of the request's ts (interlace-spec 0.1.0 §3.4 step 2),
 * so the time is no earlier than that ts less the bound. `arrivedMs`, a live
 * peer's clock when the response arrived, bounds it above: the same check
 * holds A's clock no more than the bound ahead of the peer's, and A signed
 * before the response arrived. An auditor passes null, holding no such clock.
 */
async function responseProblem(
  c:         ReceiptCommitment,
  request:   CanonicalRequest,
  response:  HeldResponse,
  arrivedMs: number | null,
): Promise<string | null> {
  // Step 10: body_hash.
  const observedBodyHash = await sha256(response.responseBody);
  if (!constantTimeEqual(c.bodyHash, observedBodyHash)) return "body_hash mismatch";

  // Step 11: headers_hash.
  const observedHeadersHash = await sha256(buildHeadersCommittedBytes(response.responseHeaders));
  if (!constantTimeEqual(c.headersHash, observedHeadersHash)) return "headers_hash mismatch";

  // Step 12: when A signed.
  if (c.timestampMs < request.ts - MAX_CLOCK_SKEW_MS) {
    return `timestamp_ms ${c.timestampMs} is more than ${MAX_CLOCK_SKEW_MS}ms before the request's ts (${request.tsText})`;
  }
  if (arrivedMs !== null && c.timestampMs > arrivedMs + MAX_CLOCK_SKEW_MS) {
    return `timestamp_ms ${c.timestampMs} is more than ${MAX_CLOCK_SKEW_MS}ms after the response arrived (${arrivedMs})`;
  }

  // Step 13: the status A answered with.
  if (c.status !== response.responseStatus) {
    return `status ${c.status} is not the response's status (${response.responseStatus})`;
  }

  // Status range (defensive — receipts are owed only on 2xx).
  if (c.status < 200 || c.status >= 300) return `status ${c.status} not 2xx`;
  return null;
}

// ── helpers ───────────────────────────────────────────────────────────────

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i]! ^ b[i]!);
  return diff === 0;
}
