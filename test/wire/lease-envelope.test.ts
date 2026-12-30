/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The lease envelope's wire format (interlace-spec 0.1.0 §3): the canonical
// bytes a lease signs, the reader that takes them apart again, and the rules a
// request's ts and nonce are read by.
import { assert, describe, expect, it } from "vitest";
import {
  MIN_NONCE_BYTES,
  canonicalRequestBytes,
  leaseNonce,
  leaseTs,
  readCanonicalRequest,
} from "../../src/wire/lease-envelope.ts";
import { base64UrlEncode } from "../../src/wire/base64.ts";
import { hexEncode } from "../../src/wire/hex.ts";
import examples from "../fixtures/llo-credential-isolation-v1/test-vectors/proxy-envelope-canonical.json";
import tampered from "../fixtures/llo-credential-isolation-v1/test-vectors/adversarial-tamper-canonical.json";

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

// ── canonicalRequestBytes ────────────────────────────────────────────────

describe("canonicalRequestBytes", () => {
  it("produces deterministic bytes for the same inputs", () => {
    const nonce = new Uint8Array(16).fill(0xAB);
    const a = canonicalRequestBytes("POST", "http://x/mcp", "1000", nonce, utf8('{"a":1}'));
    const b = canonicalRequestBytes("POST", "http://x/mcp", "1000", nonce, utf8('{"a":1}'));
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it("changes when any input changes", () => {
    const nonce = new Uint8Array(16).fill(0xAB);
    const base       = canonicalRequestBytes("POST", "http://x/mcp", "1000", nonce, utf8('{"a":1}'));
    const diffMethod = canonicalRequestBytes("GET",  "http://x/mcp", "1000", nonce, utf8('{"a":1}'));
    const diffUrl    = canonicalRequestBytes("POST", "http://x/health", "1000", nonce, utf8('{"a":1}'));
    const diffTs     = canonicalRequestBytes("POST", "http://x/mcp", "1001", nonce, utf8('{"a":1}'));
    const diffNonce  = canonicalRequestBytes("POST", "http://x/mcp", "1000", new Uint8Array(16).fill(0xCD), utf8('{"a":1}'));
    const diffBody   = canonicalRequestBytes("POST", "http://x/mcp", "1000", nonce, utf8('{"a":2}'));

    const baseStr = new TextDecoder().decode(base);
    expect(new TextDecoder().decode(diffMethod)).not.toBe(baseStr);
    expect(new TextDecoder().decode(diffUrl)).not.toBe(baseStr);
    expect(new TextDecoder().decode(diffTs)).not.toBe(baseStr);
    expect(new TextDecoder().decode(diffNonce)).not.toBe(baseStr);
    expect(new TextDecoder().decode(diffBody)).not.toBe(baseStr);
  });

  it("uses LF separators in the documented order", () => {
    const nonce = new Uint8Array(3).fill(0x00);  // base64-encodes to "AAAA" (no padding)
    const bytes = canonicalRequestBytes("POST", "http://x/mcp", "1000", nonce, utf8("BODY"));
    const text  = new TextDecoder().decode(bytes);
    expect(text).toBe("POST\nhttp://x/mcp\n1000\nAAAA\nBODY");
  });

  // §3.2: "<body>: the raw request body". The form is the four fields' UTF-8
  // and then the body's bytes, as the reference implementation passes them.
  it("appends the body's bytes after the fourth LF as they are, a byte order mark and bytes no UTF-8 reads included", () => {
    const nonce = new Uint8Array(3).fill(0x00);
    const head = utf8("POST\nhttp://x/mcp\n1000\nAAAA\n");
    const bodies = [
      new Uint8Array([0xEF, 0xBB, 0xBF, 0x7B, 0x7D]),  // a byte order mark, then {}
      new Uint8Array([0x00, 0xFF, 0xFE, 0x80]),        // no UTF-8 text is written so
      new Uint8Array(0),
    ];
    for (const body of bodies) {
      const bytes = canonicalRequestBytes("POST", "http://x/mcp", "1000", nonce, body);
      expect(Array.from(bytes)).toEqual([...head, ...body]);
    }
  });

  // Decoding reads 0xFF as U+FFFD, whose UTF-8 is EF BF BD, and the Encoding
  // Standard's UTF-8 decode (TextDecoder's default) drops a leading byte order
  // mark, so a form written from a body's decoded text would be one form for
  // each pair here.
  it("gives two bodies that decode to one text two forms", () => {
    const nonce = new Uint8Array(16).fill(0xAB);
    const form = (body: number[]) =>
      Array.from(canonicalRequestBytes("POST", "http://x/mcp", "1000", nonce, new Uint8Array(body)));
    expect(form([0xFF])).not.toEqual(form([0xEF, 0xBF, 0xBD]));
    expect(form([0xEF, 0xBB, 0xBF, 0x7B, 0x7D])).not.toEqual(form([0x7B, 0x7D]));
  });
});

// ley-line-open's credential-isolation/v1 states the same bytes for a call of
// the vault, a request signed as any other is.
describe("ley-line-open's examples of a signed request", () => {
  type Inputs = (typeof examples.vectors)[number]["inputs"];
  const fields = ({ method, url, ts_ms, nonce_b64url_no_pad, body }: Inputs) => {
    const nonce = leaseNonce(nonce_b64url_no_pad);
    assert(nonce !== null);
    return { method, url, tsText: String(ts_ms), ts: ts_ms, nonce, body: utf8(body) };
  };
  const written = (inputs: Inputs) => {
    const { method, url, tsText, nonce, body } = fields(inputs);
    return canonicalRequestBytes(method, url, tsText, nonce, body);
  };

  it.each(examples.vectors.map((example) => [example.name, example] as const))("%s: the bytes stated are the ones written, and are read back", (_name, example) => {
    const bytes = written(example.inputs);
    expect(hexEncode(bytes)).toBe(example.expected_canonical_bytes_hex);
    expect(readCanonicalRequest(bytes)).toEqual(fields(example.inputs));
  });

  // The file's other row is a receipt, and no code here computes the digest of
  // one's commitment yet (ADR-0082, Consequences).
  it("a request given with another's digest has the digest of its own bytes", async () => {
    const requests = tampered.vectors.flatMap(({ kind, inputs, claimed_digest_sha256_hex, expected_correct_digest_sha256_hex }) =>
      kind === "envelope" ? [{ inputs: inputs as Inputs, claimed: claimed_digest_sha256_hex, correct: expected_correct_digest_sha256_hex }] : []);
    expect(requests).toHaveLength(1);
    for (const { inputs, claimed, correct } of requests) {
      const digest = hexEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", written(inputs))));
      expect(digest).toBe(correct);
      expect(digest).not.toBe(claimed);
    }
  });
});

// ── readCanonicalRequest ─────────────────────────────────────────────────

describe("readCanonicalRequest", () => {
  const NONCE = new Uint8Array(16).fill(0xab);
  const NONCE_TEXT = base64UrlEncode(NONCE);

  it.each([
    ["a JSON body", utf8('{"a":1}')],
    ["a body that holds LFs", utf8("a\nb\n\nc\n")],
    ["an empty body", new Uint8Array(0)],
    ["bytes no UTF-8 reads", new Uint8Array([0x00, 0xff, 0xfe, 0x80])],
    ["a byte order mark", new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d])],
  ])("gives back what the writer was given, for %s", (_name, body) => {
    const bytes = canonicalRequestBytes("POST", "https://cloister.example/mcp?x=1", "1700000000000", NONCE, body);
    expect(readCanonicalRequest(bytes)).toEqual({
      method: "POST",
      url:    "https://cloister.example/mcp?x=1",
      tsText: "1700000000000",
      ts:     1_700_000_000_000,
      nonce:  NONCE,
      body,
    });
  });

  it("keeps a byte order mark that opens the head, as the writer encoded it", () => {
    const bytes = canonicalRequestBytes("\uFEFFPOST", "https://cloister.example/mcp", "1000", NONCE, new Uint8Array(0));
    expect(readCanonicalRequest(bytes)?.method).toBe("\uFEFFPOST");
  });

  it.each([
    ["no bytes", new Uint8Array(0)],
    ["three LFs", utf8(`POST\nhttps://cloister.example/mcp\n1000\n${NONCE_TEXT}`)],
    ["a ts of zero", utf8(`POST\nhttps://cloister.example/mcp\n0\n${NONCE_TEXT}\n{}`)],
    ["a ts with a leading zero", utf8(`POST\nhttps://cloister.example/mcp\n01000\n${NONCE_TEXT}\n{}`)],
    ["a ts that is no decimal", utf8(`POST\nhttps://cloister.example/mcp\n1e3\n${NONCE_TEXT}\n{}`)],
    ["an empty ts", utf8(`POST\nhttps://cloister.example/mcp\n\n${NONCE_TEXT}\n{}`)],
    ["a nonce one byte short", utf8(`POST\nhttps://cloister.example/mcp\n1000\n${base64UrlEncode(new Uint8Array(MIN_NONCE_BYTES - 1))}\n{}`)],
    ["a padded nonce", utf8(`POST\nhttps://cloister.example/mcp\n1000\n${NONCE_TEXT}==\n{}`)],
    ["a head that is not UTF-8", new Uint8Array([0xff, ...utf8(`POST\nhttps://cloister.example/mcp\n1000\n${NONCE_TEXT}\n{}`)])],
  ])("refuses %s", (_name, bytes) => {
    expect(readCanonicalRequest(bytes)).toBeNull();
  });
});

// ── leaseTs and leaseNonce ───────────────────────────────────────────────

describe("leaseTs", () => {
  it.each([
    ["1", 1],
    ["1700000000000", 1_700_000_000_000],
    [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
  ])("reads %s", (text, value) => {
    expect(leaseTs(text)).toBe(value);
  });

  it.each(["0", "01", "+1", "-1", "1.0", " 1", "", String(Number.MAX_SAFE_INTEGER + 1)])("refuses %j", (text) => {
    expect(leaseTs(text)).toBeNull();
  });
});

describe("leaseNonce", () => {
  it("reads the bytes of a canonical base64url text of 16 bytes or more", () => {
    const nonce = new Uint8Array(MIN_NONCE_BYTES).fill(0x42);
    expect(leaseNonce(base64UrlEncode(nonce))).toEqual(nonce);
  });

  it.each([
    ["fifteen bytes", base64UrlEncode(new Uint8Array(MIN_NONCE_BYTES - 1))],
    ["padding", `${base64UrlEncode(new Uint8Array(MIN_NONCE_BYTES))}==`],
    ["base64's own alphabet", base64UrlEncode(new Uint8Array(MIN_NONCE_BYTES).fill(0xfb)).replaceAll("-", "+")],
  ])("refuses %s", (_name, text) => {
    expect(leaseNonce(text)).toBeNull();
  });
});
