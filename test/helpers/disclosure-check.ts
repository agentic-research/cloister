// What a holder of a disclosure page checks its attestation records with:
// interlace-spec 0.2.0-draft DISCLOSURE.md §5, step by step. The gateway
// serves a page and ships no reader of one, so a test that reads a page as a
// third party does checks its records through this, and
// test/spec/interlace-disclosure.test.ts holds this to the spec's vector:
// what each step reads, the pages and records each step refuses, and the
// records no step can check.

import { base64Decode } from "../../src/wire/base64.ts";
import { hexEncode } from "../../src/wire/hex.ts";
import { leaseNonce, leaseTs } from "../../src/wire/lease-envelope.ts";
import { verifyEd25519 } from "../../src/wire/receipts.ts";
import { verifyCertChain, type CertClaims } from "../../src/wire/signet-verify.ts";

/**
 * How far an actor's clock may lie from a timestamp it admits, in
 * milliseconds: interlace-spec 0.1.0 §3.4 step 2, which DISCLOSURE.md §5
 * step 5 reads. It is the spec's number, written here, so a page is checked
 * by the spec's bound whatever the gateway's own is.
 */
export const ADMITTED_SKEW_MS = 60_000;

/** An Ed25519 public key's length in bytes (RFC 8032 §5.1.5). */
const KEY_BYTES = 32;

/** A request as interlace-spec 0.1.0 §3.2 writes the bytes its lease signs. */
export interface SignedRequestFields {
  readonly method: string;
  readonly url: string;
  /** `X-Signet-Ts`: Unix milliseconds. */
  readonly tsMs: number;
  /** The nonce as the bytes write it: base64url, unpadded. */
  readonly nonce: string;
  readonly body: Uint8Array;
}

/** A step of DISCLOSURE.md §5: step 1 is the page's, steps 2 to 6 a record's. */
export type CheckStep = 1 | 2 | 3 | 4 | 5 | 6;

/** What §5 says of one attestation record of a page. */
export type RecordCheck =
  /** Every step passed: the certificate's claims, and the request its key signed. */
  | { readonly outcome: "passed"; readonly claims: CertClaims; readonly request: SignedRequestFields }
  /** The first step that refuses, and why. Step 1 refuses the page, and every record with it. */
  | { readonly outcome: "refused"; readonly step: CheckStep; readonly reason: string }
  /** The page passes step 1 and the record carries no request, so nothing on the page checks its signature. */
  | { readonly outcome: "not_checkable" };

/** The timestamps §5 step 5 admits under a certificate, in Unix milliseconds, both ends included. */
export function admittedTimestamps(claims: CertClaims): { readonly earliest: number; readonly latest: number } {
  return {
    earliest: claims.notBefore * 1000 - ADMITTED_SKEW_MS,
    latest:   claims.notAfter * 1000 + 999 + ADMITTED_SKEW_MS,
  };
}

/**
 * Check attestation record `record` of a page whose header is `header`, for
 * a verifier that holds the master public keys `held` (standard base64, as a
 * CA bundle writes one), as DISCLOSURE.md §5 has it. No key is taken from
 * the page. The steps run in the spec's order and the first that refuses is
 * the answer, so a refusal at step N says steps 1 to N−1 passed.
 *
 * Throws when a key in `held` is not an Ed25519 public key's 32 bytes, or
 * none is given: that is the verifier's own input, and no finding about the
 * page.
 */
export async function checkAttestationRecord(
  held: readonly string[],
  header: Readonly<Record<string, unknown>>,
  record: Readonly<Record<string, unknown>>,
): Promise<RecordCheck> {
  const keys = held.map(heldKey);
  if (keys.length === 0) throw new Error("a verifier holds at least one master public key");

  // 1. The page's header names a key the verifier holds.
  const named = base64Bytes(header["master_public_key"]);
  if (named === null) return refused(1, "the header's master_public_key is not base64 text");
  if (!keys.some((key) => sameBytes(key, named))) {
    return refused(1, "the header names a master public key the verifier does not hold");
  }

  // A record that carries no request: `null`, or no field at all (0.1.0).
  const carried = record["request_b64"];
  if (carried === null || carried === undefined) return { outcome: "not_checkable" };

  // 2. The bytes are the ones `request_hash` names.
  const bytes = base64Bytes(carried);
  if (bytes === null) return refused(2, "request_b64 is not base64 text");
  const digest = hexEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
  if (record["request_hash"] !== digest) return refused(2, "request_hash does not name the bytes of request_b64");

  // 3. The certificate verifies under a key the verifier holds.
  const cert = base64Bytes(record["cert_b64"]);
  if (cert === null) return refused(3, "cert_b64 is not base64 text");
  const claims = await claimsUnder(cert, keys);
  if (typeof claims === "string") return refused(3, claims);

  // 4. The signature is the certificate's key's, over the bytes.
  const sig = base64Bytes(record["sig_b64"]);
  if (sig === null || !(await verifyEd25519(claims.ephemeralPubkey, sig, bytes))) {
    return refused(4, "sig_b64 is no signature of the request's bytes under the certificate's key");
  }

  // 5. The bytes are a request, at a time the pipeline admits under the certificate.
  const request = requestFields(bytes);
  if (request === null) return refused(5, "the bytes do not read as §3.2 writes a request");
  const { earliest, latest } = admittedTimestamps(claims);
  if (request.tsMs < earliest || request.tsMs > latest) {
    return refused(5, `the request's timestamp ${request.tsMs} is not one the certificate admits (${earliest} to ${latest})`);
  }

  // 6. A row whose content is the request names it by the one digest.
  if (record["content_type"] === "request/v1" && record["content_hash"] !== digest) {
    return refused(6, "content_hash does not name the request a request/v1 row's content is");
  }
  return { outcome: "passed", claims, request };
}

function refused(step: CheckStep, reason: string): RecordCheck {
  return { outcome: "refused", step, reason };
}

/** A key the verifier holds, as its 32 bytes. */
function heldKey(text: string): Uint8Array {
  const bytes = base64Bytes(text);
  if (bytes === null || bytes.length !== KEY_BYTES) {
    throw new Error("a master public key the verifier holds is 32 bytes, written as base64");
  }
  return bytes;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, at) => byte === b[at]);
}

/**
 * The claims of certificate `cert` under the first of `keys` it verifies
 * under, or, when it verifies under none, why each refused it.
 */
async function claimsUnder(cert: Uint8Array, keys: readonly Uint8Array[]): Promise<CertClaims | string> {
  const reasons: string[] = [];
  for (const key of keys) {
    const chain = await verifyCertChain(cert, key);
    if (chain.ok) return chain.claims;
    reasons.push(chain.reason);
  }
  return `the certificate verifies under no key the verifier holds: ${reasons.join("; ")}`;
}

/** The bytes base64 text `value` writes, or null when it is no such text. */
function base64Bytes(value: unknown): Uint8Array | null {
  if (typeof value !== "string") return null;
  try {
    return base64Decode(value);
  } catch (error) {
    // `atob` throws InvalidCharacterError on text that is not base64, and that is the one outcome read as null.
    if (error instanceof DOMException && error.name === "InvalidCharacterError") return null;
    throw error;
  }
}

const HEAD_TEXT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * `bytes` read as 0.1.0 §3.2 writes a request: method, URL, timestamp and
 * nonce, each ended by one LF, then the body, which is every byte after the
 * fourth LF. The timestamp and the nonce are read as the lease check reads
 * the headers they are (§3.1). Null for bytes that do not read so.
 */
function requestFields(bytes: Uint8Array): SignedRequestFields | null {
  const head: string[] = [];
  let at = 0;
  while (head.length < 4) {
    const end = bytes.indexOf(0x0a, at);
    if (end === -1) return null;
    let field: string;
    try {
      field = HEAD_TEXT.decode(bytes.subarray(at, end));
    } catch (error) {
      // A fatal decoder throws TypeError on bytes that are not UTF-8: no field of a request.
      if (error instanceof TypeError) return null;
      throw error;
    }
    head.push(field);
    at = end + 1;
  }
  const [method, url, ts, nonce] = head;
  if (method === undefined || url === undefined || ts === undefined || nonce === undefined) return null;
  const tsMs = leaseTs(ts);
  if (tsMs === null || leaseNonce(nonce) === null) return null;
  return { method, url, tsMs, nonce, body: bytes.subarray(at) };
}
