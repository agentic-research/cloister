// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The format a receipt is kept in: one line of a receipt log, which holds a
// receipt the harness shim verified and what an auditor checks it against at
// any later time (RECEIPTS.md §2.2.2). The shim writes a line with the writer
// here (./receipt-log.ts), and `cloister receipts verify` reads one with the
// reader (cli/lib/harness/receipt-audit.mjs).
//
// The reader takes a line for a record when it is the text the writer writes
// for what the reader read from it. So a line cut short is no record, nor is
// one that names a field twice, holds a field or a header the format does not,
// or writes its base64 another way, and no list says which ways there are
// (ADR-0040, amended 2026-12-26).

import { constants } from "node:buffer";

import { base64Decode, base64Encode } from "../wire/base64.ts";
import { ed25519PublicKeyBytes } from "../wire/public-key.ts";
import { committedHeaders, type DecodeResult } from "../wire/receipts.ts";

/** The format each line of a receipt log is written in. */
export const KEPT_RECEIPT_VERSION = "cloister/kept-receipt/v1";

/** A receipt that verified, the exchange it covers, and the shim's notes of the check. */
export interface KeptReceipt {
  /** The `Interlace-Receipt` header's value, as the answer carried it. */
  receipt: string;
  /** The request's canonical bytes, which its lease signed (interlace-spec §3.2). */
  request: Uint8Array;
  /** The answer's status. */
  status: number;
  /** The answer's headers. A record holds each one the receipt commits to, and no other. */
  headers: Headers;
  /** The answer's body, as it arrived. */
  body: Uint8Array;
  /** The Ed25519 public key the shim checked the receipt against, 32 bytes. */
  key: Uint8Array;
  /** The shim's clock as the answer arrived, in Unix milliseconds. */
  arrivedMs: number;
}

/** The line that keeps `kept`, without the line's end. */
export function keptLine(kept: KeptReceipt): string {
  return JSON.stringify({
    version: KEPT_RECEIPT_VERSION,
    receipt: kept.receipt,
    request: base64Encode(kept.request),
    status: kept.status,
    headers: committedHeaders(kept.headers),
    body: base64Encode(kept.body),
    key: base64Encode(kept.key),
    arrivedMs: kept.arrivedMs,
  });
}

/** One line of a log: its number, from 1, and the receipt it keeps, or why it is no record. */
export interface LogLine {
  line: number;
  kept: DecodeResult<KeptReceipt>;
}

const LF = 0x0a;

/** A string holds no more than this, so no line the shim wrote is longer. */
const LONGEST_LINE = constants.MAX_STRING_LENGTH;

/**
 * Each line of a receipt log, whose bytes arrive in `log`, read in turn. A
 * line ends at an LF or where the log does. One longer than a string can be is
 * no record, and its bytes are let go as they are read.
 */
export async function* keptReceipts(log: AsyncIterable<Uint8Array>): AsyncGenerator<LogLine> {
  let line = 0;
  let parts: Uint8Array[] = [];
  let length = 0;
  const add = (part: Uint8Array) => {
    length += part.length;
    if (length > LONGEST_LINE) parts = [];
    else parts.push(part);
  };
  const ended = (): LogLine => {
    const kept = length > LONGEST_LINE ? TOO_LONG : readLine(parts);
    parts = [];
    length = 0;
    line += 1;
    return { line, kept };
  };
  for await (const chunk of log) {
    let from = 0;
    for (let end = chunk.indexOf(LF); end !== -1; end = chunk.indexOf(LF, from)) {
      add(chunk.subarray(from, end));
      yield ended();
      from = end + 1;
    }
    add(chunk.subarray(from));
  }
  if (length > 0) yield ended();
}

const TOO_LONG = { ok: false, reason: "it is longer than any the shim writes" } as const;
const NOT_JSON = { ok: false, reason: "it is not JSON text, as a record cut short is not" } as const;
const NOT_A_RECORD = { ok: false, reason: `it is not a record as the shim writes one (${KEPT_RECEIPT_VERSION})` } as const;

/** What the line whose bytes are `parts`, one after another, keeps. */
function readLine(parts: readonly Uint8Array[]): DecodeResult<KeptReceipt> {
  // Fatal, and with a byte order mark kept, so the text is the line's own.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let text = "";
  let value: unknown;
  try {
    for (const part of parts) text += decoder.decode(part, { stream: true });
    text += decoder.decode();
    value = JSON.parse(text);
  } catch (error) {
    // Bytes that are not UTF-8 are a TypeError, and text that is not JSON a SyntaxError.
    if (error instanceof TypeError || error instanceof SyntaxError) return NOT_JSON;
    throw error;
  }
  const kept = keptIn(value);
  return kept !== null && keptLine(kept) === text ? { ok: true, value: kept } : NOT_A_RECORD;
}

/**
 * What `value`, a line's JSON, keeps, or null when one of its fields is not of
 * the field's type. The line's text is held to the rest by the writer.
 */
function keptIn(value: unknown): KeptReceipt | null {
  if (typeof value !== "object" || value === null) return null;
  const { receipt, request, status, headers, body, key, arrivedMs } = value as Record<string, unknown>;
  if (
    typeof receipt !== "string" || typeof request !== "string" || typeof status !== "number" ||
    typeof headers !== "object" || headers === null || typeof body !== "string" ||
    typeof key !== "string" || typeof arrivedMs !== "number"
  ) return null;
  try {
    return {
      receipt,
      request: base64Decode(request),
      status,
      headers: new Headers(headers as Record<string, string>),
      body: base64Decode(body),
      key: ed25519PublicKeyBytes(key, "key"),
      arrivedMs,
    };
  } catch (error) {
    // `atob` refuses text that is no base64 with a DOMException, the key's
    // reader text that is no key with a RangeError, and `Headers` a name or a
    // value that is no header's with a TypeError.
    if (error instanceof DOMException || error instanceof RangeError || error instanceof TypeError) return null;
    throw error;
  }
}
