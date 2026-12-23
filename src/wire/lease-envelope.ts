// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The lease envelope's wire format (interlace-spec 0.1.0 §3): the bytes a
// lease signs, written and read here, the rules a request's ts and nonce are
// read by, and the bound the gate holds a request's ts to. The gate verifies a
// request by them (src/routes/lease-middleware.ts), the harness shim signs one
// by them (src/harness-shim/lease-signer.ts), and a receipt's verifier reads
// the request a receipt answers from the bytes they make
// (src/wire/receipt-verify.ts).
//
// It uses no platform API, so Node runs it as the shim imports it.

import { base64UrlEncode, canonicalBase64UrlBytes } from "./base64.ts";
import { canonicalDecimalValue } from "./decimal.ts";

/** The fewest raw bytes a nonce holds (§3.1). */
export const MIN_NONCE_BYTES = 16;

/**
 * Maximum tolerated divergence between caller-claimed `X-Signet-Ts`
 * and server clock (§3.4 step 2). The gate rejects requests with `ts` more
 * than ±60s from `nowMs` (cloister-c7e3e3 / threat-model §6.2.7), so the
 * clocks of a caller and of a gateway that admits its request read within
 * this of each other, and a receipt's verifier holds the receipt's time to
 * the request by it (RECEIPTS.md §2.2.1 step 12).
 *
 * Why 60s: matches notme's typical cert-mint clock-skew tolerance and
 * is well inside the 5-minute cert TTL. Tighter than this risks legitimate
 * NTP skew on dev machines; looser opens a longer replay-window before
 * cert expiry (defense-in-depth — the seen_nonces ledger handles
 * exact replays, this bounds time-shifted replays).
 */
export const MAX_CLOCK_SKEW_MS = 60_000;

/**
 * `X-Signet-Ts` read (§3.1): Unix milliseconds, written as the one decimal
 * text of them (`canonicalDecimalValue`), never zero. Null for any other
 * text. LLO's reference validator reads `[1-9][0-9]*`. A value past
 * `Number.MAX_SAFE_INTEGER`, which no number holds exactly, is refused here
 * as well; the validator leaves it to the clock bound (§3.4 step 2), which
 * refuses it too.
 */
export function leaseTs(text: string): number | null {
  const ts = canonicalDecimalValue(text);
  return ts === null || ts === 0 ? null : ts;
}

/**
 * `X-Signet-Nonce` read (§3.1): the bytes its one base64url text writes
 * (`canonicalBase64UrlBytes`), `MIN_NONCE_BYTES` of them or more. Null for
 * any other text.
 */
export function leaseNonce(text: string): Uint8Array | null {
  const nonce = canonicalBase64UrlBytes(text);
  return nonce === null || nonce.length < MIN_NONCE_BYTES ? null : nonce;
}

/**
 * Build the canonical bytes the caller should have signed. Deterministic
 * and byte-stable: same inputs → same bytes, on any host. The caller
 * computes these the same way and signs with their ephemeral key; we
 * recompute and verify the signature.
 *
 * Format (newline-separated; LF only, no CRLF):
 *
 *   <method>\n<full-url>\n<unix-ms-ts>\n<nonce-b64-no-padding>\n<body>
 *
 * `ts` is the X-Signet-Ts header's text, which the bytes hold as sent
 * (interlace-spec 0.1.0 §3.2: "identical to the X-Signet-Ts header value").
 *
 * Why this shape: each field has a defined separator and the order is
 * lexicographically obvious.
 *
 * `body` is the request body's bytes as they arrived, appended after the
 * fourth LF as they are (§3.2: "the raw request body"; the reference
 * implementation passes bytes through verbatim). The four fields before it
 * are text, written as UTF-8; the body is not text. It is never decoded and
 * re-encoded: decoding turns each byte UTF-8 does not read into U+FFFD, and
 * the Encoding Standard's UTF-8 decode drops a leading byte order mark too,
 * so a decoded body would give bodies that differ one canonical form, and a
 * body that is not UTF-8 the form of another body (interlace-spec 0.1.0 §3.2
 * and erratum 5). A GET's body is empty.
 *
 * No length prefixes — order + LF separators are sufficient because no
 * field can contain a literal LF except `body`, and the body is the
 * trailing field. (If body legitimately contains LFs, that's still
 * fine: the LFs are at the end, after all the fixed-position fields.)
 * `readCanonicalRequest` reads the fields back.
 */
export function canonicalRequestBytes(
  method: string,
  url:    string,
  ts:     string,
  nonce:  Uint8Array,
  body:   Uint8Array,
): Uint8Array {
  const nonceB64 = base64UrlEncode(nonce);
  const head = new TextEncoder().encode(`${method}\n${url}\n${ts}\n${nonceB64}\n`);
  const bytes = new Uint8Array(head.length + body.length);
  bytes.set(head, 0);
  bytes.set(body, head.length);
  return bytes;
}

/** The fields a request's canonical bytes hold (§3.2), as `canonicalRequestBytes` takes them. */
export interface CanonicalRequest {
  method: string;
  url:    string;
  /** The `<ts>` field as written, the X-Signet-Ts text the caller sent. */
  tsText: string;
  /** `<ts>` read (`leaseTs`): Unix milliseconds. */
  ts:     number;
  /** The nonce's raw bytes (`leaseNonce`). */
  nonce:  Uint8Array;
  body:   Uint8Array;
}

const LF = 0x0a;
// Fatal, so a head that is not UTF-8 is refused, and with its byte order mark
// kept, so each field is the text the writer encoded.
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * The fields of the request `bytes` are the canonical bytes of (§3.2): what
 * `canonicalRequestBytes` was given to write them. The first four LFs end the
 * four text fields, which hold none, and the body is every byte after the
 * fourth, LFs and all. The ts and nonce fields are read by the rules their
 * headers are (`leaseTs`, `leaseNonce`), since the bytes hold each as sent.
 * Null when the bytes hold fewer than four LFs, a head that is not UTF-8, or
 * a ts or nonce field its rule refuses.
 */
export function readCanonicalRequest(bytes: Uint8Array): CanonicalRequest | null {
  const ends: number[] = [];
  for (let i = 0; i < bytes.length && ends.length < 4; i++) {
    if (bytes[i] === LF) ends.push(i);
  }
  const fourth = ends[3];
  if (fourth === undefined) return null;
  let head: string;
  try {
    head = UTF8.decode(bytes.subarray(0, fourth));
  } catch (error) {
    // A fatal decoder throws a TypeError for bytes that are not UTF-8 (the Encoding Standard's TextDecoder).
    if (error instanceof TypeError) return null;
    throw error;
  }
  // An LF byte is never part of a longer UTF-8 sequence, so the head's text
  // holds the three LFs the bytes do, and splits into the four fields.
  const [method, url, tsText, nonceText] = head.split("\n") as [string, string, string, string];
  const ts = leaseTs(tsText);
  const nonce = leaseNonce(nonceText);
  if (ts === null || nonce === null) return null;
  return { method, url, tsText, ts, nonce, body: bytes.slice(fourth + 1) };
}
