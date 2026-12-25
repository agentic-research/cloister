/**
 * Canonical bytes + content digest — see ADR-0003 §"Bead canonical form."
 *
 * Two substrates produce the same Digest for the same logical value iff their
 * `canonical(value)` produces identical bytes. The serialization rules:
 *
 *   - JSON, no whitespace
 *   - object keys sorted lexicographically by code-point order
 *   - UTF-8 encoded
 *   - no trailing newline
 *
 * `null` and primitives serialize as JSON. Arrays preserve order. Functions /
 * symbols / undefined are rejected — there is no canonical encoding for them.
 *
 * The digest is SHA-256 over the canonical bytes, hex-encoded lowercase. A
 * digest a client gives may be a BLAKE3 one: `algorithmOf` says which.
 */

import { createHash } from "node:crypto";

import { blake3HexOfParts } from "../wire/cas-hash.ts";
import { hexEncode } from "../wire/hex.ts";

import { type Digest, asDigest } from "./types.ts";

export type CanonicalValue =
  | null
  | boolean
  | number
  | string
  | CanonicalValue[]
  | { [key: string]: CanonicalValue };

/** Canonical serialization. Throws on non-canonicalizable input. */
export function canonical(value: CanonicalValue): Uint8Array {
  return new TextEncoder().encode(stringify(value));
}

/** Hash arbitrary bytes; returns a Digest (hex-encoded SHA-256). */
export async function digestBytes(bytes: Uint8Array): Promise<Digest> {
  const hashBuf = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return asDigest(hexEncode(new Uint8Array(hashBuf)));
}

/** Convenience: canonicalize then hash. */
export async function digestValue(value: CanonicalValue): Promise<Digest> {
  return digestBytes(canonical(value));
}

/** Content in parts: how many bytes it has, and its parts in order, the same each time they are asked for. */
export interface Content {
  readonly length: number;
  parts(): Iterable<Uint8Array>;
}

/** What a digest here may be the digest of content by. */
export type DigestAlgorithm = "sha256" | "blake3";

/**
 * The algorithm by which `digest` names `content`: its SHA-256, or its
 * BLAKE3-256, or null when it is neither.
 *
 * A digest does not say which it is. build-cache/v1 writes a BLAKE3 one, the
 * algorithm LLO's substrate names content by (Σ §3.4), behind OCI's `sha256:`
 * (leyline-schema-spec/build-cache/v1/wire/digest-encoding.md), and OCI's own
 * clients (Docker, ORAS, cosign) write a SHA-256. A collision in either is
 * infeasible, so content that either names is the content its client means.
 * SHA-256 is asked first, so an OCI client's content is hashed once.
 *
 * It is synchronous, so a store checks content and writes it with nothing
 * between.
 */
export function algorithmOf(digest: string, content: Content): DigestAlgorithm | null {
  const sha256 = createHash("sha256");
  for (const part of content.parts()) sha256.update(part);
  if (hexEncode(sha256.digest()) === digest) return "sha256";
  return blake3HexOfParts(content.length, content.parts()) === digest ? "blake3" : null;
}

// ── internals ──────────────────────────────────────────────────────────────

function stringify(value: CanonicalValue): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean": return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonical: non-finite number (${value})`);
      }
      // Use Number.prototype.toString — V8 produces the shortest round-trip
      // representation, which is deterministic across V8 instances.
      return String(value);
    case "string": return JSON.stringify(value);
    case "object":
      if (Array.isArray(value)) {
        return "[" + value.map(stringify).join(",") + "]";
      }
      // Sort keys by code-point order (the default for Array#sort on strings).
      const keys = Object.keys(value).sort();
      const parts: string[] = [];
      for (const k of keys) {
        const v = value[k];
        if (v === undefined) continue; // omit undefined entries (matches JSON.stringify)
        parts.push(JSON.stringify(k) + ":" + stringify(v));
      }
      return "{" + parts.join(",") + "}";
    default:
      throw new TypeError(`canonical: unsupported value of type ${typeof value}`);
  }
}
