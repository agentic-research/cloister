/// <reference types="@cloudflare/vitest-pool-workers/types" />
/// <reference types="vite/types/importMeta.d.ts" />
//
// interlace-spec 0.2.0-draft URL-CANONICALIZATION.md §7: the vectors of the
// path-suffix a lease signs in the URL's place, derived by
// test/helpers/path-suffix.ts. The gateway signs and verifies 0.1.0's bytes,
// over the whole URL, and derives none.
//
// path-suffix.json says what one side derives. Each other file is one request
// from both sides: what P signs, the URL A observes, and whether A derives
// the same.

import { describe, expect, it } from "vitest";
import derivations from "../../interlace-spec/0.2.0-draft/test-vectors/url-canonicalization/path-suffix.json";
import { base64UrlDecode } from "../../src/wire/base64.ts";
import { hexEncode } from "../../src/wire/hex.ts";
import { canonicalRequestBytes } from "../../src/wire/lease-envelope.ts";
import { sha256 } from "../../src/wire/receipts.ts";
import { isPrefix, pathSuffix, requestTarget } from "../helpers/path-suffix.ts";

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** `target` as WHATWG's URL parser writes it: what a side reads that is given a parsed URL. */
function parsed(target: string): string {
  const { pathname, search } = new URL(`http://a.example${target}`);
  return `${pathname}${search}`;
}

/** Every text of one to `most` of `pieces`. */
function texts(pieces: readonly string[], most: number): string[] {
  if (most === 0) return [""];
  const shorter = texts(pieces, most - 1);
  return ["", ...shorter.flatMap((text) => pieces.map((piece) => `${text}${piece}`))];
}

describe("what one side derives (§3.3)", () => {
  it.each(derivations.cases)("$target beneath $prefix: $why", ({ target, prefix, path_suffix: suffix }) => {
    expect(pathSuffix(target, prefix) ?? null).toBe(suffix);
  });

  it("is the same whether the side reads the target as it was sent or as a URL parser wrote it", () => {
    // Beneath the empty prefix, only a target RFC 3986 does not admit has no path-suffix.
    const admitted = derivations.cases.filter(({ prefix, path_suffix: suffix }) => prefix !== "" || suffix !== null);
    expect(admitted.length).toBeGreaterThan(0);
    for (const { target, prefix, path_suffix: suffix } of admitted) {
      expect(pathSuffix(parsed(target), prefix) ?? null, target).toBe(suffix);
    }
  });

  it("is so of every character a target may hold, and every short path and query, and a path-suffix is its own", () => {
    const characters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~!$&'()*+,;=:@/", ...Array.from({ length: 256 }, (_, byte) => `%${hexEncode(Uint8Array.of(byte))}`)]
      .flatMap((one) => [`/a${one}b`, `/a?b${one}c`]);
    const paths = texts(["/", ".", "%2e", "a", "%2f"], 5).map((rest) => `/${rest}`);
    const queries = texts(["&", "=", "'", "%27", "a", "%61", "?"], 4).map((query) => `/a?${query}`);
    const differ: unknown[] = [];
    for (const target of [...characters, ...paths, ...queries]) {
      const suffix = pathSuffix(target, "");
      const whenParsed = pathSuffix(parsed(target), "");
      const again = suffix === undefined ? undefined : pathSuffix(suffix, "");
      if (suffix === undefined || whenParsed !== suffix || again !== suffix) differ.push({ target, suffix, whenParsed, again });
    }
    expect(differ).toEqual([]);
  });

  it("takes a prefix that is empty or a path in its normal form", () => {
    const { admitted, refused } = derivations.prefixes;
    expect([...admitted, ...refused].filter(isPrefix)).toEqual(admitted);
    for (const prefix of refused) {
      expect(() => pathSuffix("/v1/cluster/mcp", prefix), prefix).toThrow(new RangeError("a prefix is empty or a path in its normal form"));
    }
  });
});

/** One request from both sides: the fields README.md lists. */
interface Vector {
  readonly name: string;
  readonly prefix: string;
  readonly mount: string;
  readonly previous_mount?: string;
  readonly p_signed_url: string;
  readonly a_received_url: string;
  readonly expected_path_suffix: string;
  readonly inputs: { readonly method: string; readonly ts_ms: number; readonly nonce_b64url_no_pad: string; readonly body: string };
  readonly canonical_bytes_template: string;
  readonly canonical_bytes_len: number;
  readonly canonical_bytes_hex: string;
  readonly canonical_bytes_sha256_hex: string;
  readonly verifier_outcome: "accept" | "accept_via_fallback" | "reject";
  readonly receipts_request_hash_hex: string;
}

const VECTORS = Object.values(import.meta.glob<Vector>(
  ["../../interlace-spec/0.2.0-draft/test-vectors/url-canonicalization/*.json", "!**/path-suffix.json"],
  { eager: true, import: "default" },
));

describe("one request from both sides", () => {
  it.each(VECTORS)("$name: P signs what the vector says (§3.2)", async (vector) => {
    const { method, ts_ms: ts, nonce_b64url_no_pad: nonce, body } = vector.inputs;
    const suffix = pathSuffix(requestTarget(vector.p_signed_url), vector.prefix);
    expect(suffix).toBe(vector.expected_path_suffix);

    const bytes = canonicalRequestBytes(method, vector.expected_path_suffix, String(ts), base64UrlDecode(nonce), utf8(body));
    expect(hexEncode(bytes)).toBe(vector.canonical_bytes_hex);
    expect(bytes.length).toBe(vector.canonical_bytes_len);
    expect(hexEncode(utf8(vector.canonical_bytes_template.replaceAll("\\n", "\n")))).toBe(vector.canonical_bytes_hex);
    const digest = hexEncode(await sha256(bytes));
    expect([vector.canonical_bytes_sha256_hex, vector.receipts_request_hash_hex]).toEqual([digest, digest]);
  });

  it.each(VECTORS)("$name: A derives it, or refuses the request, as the vector says (§3.3.7, §3.3.8)", (vector) => {
    const { mount, previous_mount: previous } = vector;
    const target = requestTarget(vector.a_received_url);
    const same = (under: string | undefined): boolean => under !== undefined && pathSuffix(target, under) === vector.expected_path_suffix;
    const outcome = same(mount) ? "accept" : same(previous) ? "accept_via_fallback" : "reject";
    expect(outcome).toBe(vector.verifier_outcome);
  });
});
