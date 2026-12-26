// SPDX-License-Identifier: AGPL-3.0-or-later
//
// seal_key — the key the gateway seals with what a client is to bring back
// (ADR-0015, amended 2026-12-26).
//
// An answer may give a client a text that its next request brings back, and
// the gateway keeps nothing of it between the two. A MAC over the text, made
// under this key, says that the gateway gave it, and to whom
// (src/routes/request-state.ts).
//
// The key is TrustStore's own. The store makes it from the platform's random
// bytes the first time a seal is asked for, and keeps it here, so a seal
// holds when the store starts again. It leaves the store in no answer: what
// is sealed comes to the store as a digest, and the store makes the MAC and
// checks it. So no operator sets a key, and a gateway whose store is lost
// refuses what it sealed before.

import { base64UrlEncode, canonicalBase64UrlBytes } from "../wire/base64.ts";
import type { SqlExecutor } from "./peer-lease-counters.ts";
import type { Digest } from "./types.ts";

const HMAC = { name: "HMAC", hash: "SHA-256" } as const;

/** The key's length in bytes: the hash's output, below which RFC 2104 §3 advises no key. */
const KEY_BYTES = 32;

/** SQL DDL for the seal_key table, which takes one row: the key. */
export const SCHEMA_SEAL_KEY = `
CREATE TABLE IF NOT EXISTS seal_key (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  key BLOB NOT NULL CHECK (length(key) = ${KEY_BYTES})
);
`;

/**
 * The store's key, made the first time it is asked for. The read and the
 * write are one synchronous step, so two calls that arrive together find one
 * key.
 */
function sealKey(sql: SqlExecutor): Promise<CryptoKey> {
  const [row] = sql.exec("SELECT key FROM seal_key").toArray();
  let key: ArrayBuffer | Uint8Array;
  if (row === undefined) {
    key = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
    sql.exec("INSERT INTO seal_key (one, key) VALUES (1, ?)", key);
  } else {
    key = row.key as ArrayBuffer;
  }
  return crypto.subtle.importKey("raw", key as BufferSource, HMAC, false, ["sign", "verify"]);
}

/** The seal of `digest` under the store's key: an HMAC-SHA-256, in base64url. */
export async function sealOf(sql: SqlExecutor, digest: Digest): Promise<string> {
  const mac = await crypto.subtle.sign(HMAC.name, await sealKey(sql), new TextEncoder().encode(digest));
  return base64UrlEncode(new Uint8Array(mac));
}

/** Whether `seal` is the one `sealOf` gives `digest`, written as it writes one. Web Crypto compares the two in constant time. */
export async function sealHolds(sql: SqlExecutor, digest: Digest, seal: string): Promise<boolean> {
  const mac = canonicalBase64UrlBytes(seal);
  if (mac === null) return false;
  return crypto.subtle.verify(HMAC.name, await sealKey(sql), mac as BufferSource, new TextEncoder().encode(digest));
}
