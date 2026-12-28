/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Conformance for credential-isolation/v1's reserved-response-header vector
// (cloister-d97415), driven by the vendored cases.
//
// The vector pins two things a second implementation gets wrong in opposite
// directions: passing upstream's `Server: nginx/1.23` through (leaking which
// upstream answered), or failing to stamp the proxy's own identity at all.
// The upstream's other headers reach the caller as it wrote them
// (`returnedResponse`, then `wireResponse`, the path every answer takes).
//
// ── Set-Cookie: returned in a passthrough, kept by the vault ────────────────
//
// The vector expects the upstream's Set-Cookie returned, and lists it among
// the headers "body framing" needs, which it is not. When the vault injected
// the credential it holds, a cookie the upstream sets in answer is a session
// for that credential, which a caller could use with no vault between it and
// the upstream; and the vault forwards none of the caller's cookies, so one
// returned is of use only around it. So the vault keeps it, and returns it
// in an audit passthrough, where the credential was the caller's own
// (ADR-0082, amended 2026-12-21). credential-isolation/v1 does not say yet
// what a proxy that holds the credential does with cookies; the two cases
// below hold each half.
//
// ── Transfer-Encoding: said of the upstream's connection, which it stays on ──
//
// The vector lists `Transfer-Encoding: chunked` as returned too. It says how a
// message is framed on one connection, so a relay leaves it there, with the
// other fields that say something of a connection alone (RFC 9110 §7.6.1;
// `connectionFields`, vault/src/relayed-fields.ts; ADR-0002, amended
// 2026-12-26), and workerd writes the framing of every message it sends. The
// vector's case is one no message carries: beside a `Content-Length`, which
// `Transfer-Encoding` overrides and a relay removes (RFC 9112 §6.3).
// credential-isolation/v1 does not say yet that its "all other headers" are
// what HTTP lets a relay hand on.
//
// ── Scope: the route writes a `Server`, and no `Interlace-Receipt` yet ───────
//
// The vector names two reserved headers. Neither returns as an upstream wrote
// it, and the route can write only one of its own today.
//
// Every other lease-gated route signs its 2xx answers with an
// `Interlace-Receipt` (`receiptedAnswer`, src/routes/receipt-emitter.ts;
// RECEIPTS.md §2.6), and this route verifies a lease too, with the same
// signer in reach. What stops it is that the two specs it answers to say
// different things of the header:
//
//   - interlace-spec RECEIPTS.md §2.1's receipt commits to the answer's body
//     (`body_hash`), so it can be written only once the whole body is read;
//   - credential-isolation/v1 (proxy-envelope.md) has the proxy stream the
//     upstream's answer back unchanged, and names the header as the audit
//     receipt of its ten committed fields (receipt-commitment.md), whose
//     encoding and signature it leaves unspecified.
//
// Note it is also distinct from the `ProxyCallReceipt` this route already
// emits: that one goes to an audit sink, this one rides the response.
//
// So the route attaches no `Interlace-Receipt` header until the two say one
// thing. The vector's own expected value is the placeholder
// `<receipt-base64url-set-by-proxy>`, so it pins the header's PRESENCE and
// not its bytes, and what a present header would hold is the open question.
// Asserted below as an explicit known-gap so the omission is visible rather
// than looking like nobody read the vector.

import { describe, expect, it } from "vitest";
import reservedVectors from "../fixtures/llo-credential-isolation-v1/test-vectors/reserved-response-headers.json";
import {
  errorResponse,
  PROXY_SERVER_HEADER_VALUE,
  wireResponse,
  type VaultOutcome,
} from "../../src/routes/vault-proxy.ts";
import { returnedResponse, type CarriedCredential } from "../../vault/src/inject.ts";

const [reservedSet, passThrough] = reservedVectors.vectors;

/** The caller's response to an upstream's answer, as every answer reaches it. */
async function answered(upstream: Response, credential: CarriedCredential): Promise<Response> {
  return wireResponse({ kind: "answered", response: await returnedResponse(upstream, credential) });
}

const UPSTREAM_STATE = new Set(["set-cookie", "set-cookie2"]);
const CONNECTIONS = new Set(["transfer-encoding"]);

describe("LLO reserved-response-headers vectors", () => {
  it("vendors the cases this suite claims to drive", () => {
    expect(reservedVectors.vectors.length).toBe(2);
    expect(reservedVectors.version).toBe("cloister/credential-isolation/v1");
  });

  it(`${reservedSet.name}: neither header returns as an upstream wrote it, whoever's credential the request carried`, async () => {
    const reserved = reservedSet.expected_reserved_response_headers_lowercase ?? [];
    for (const credential of ["vault", "caller"] as const) {
      // An answer returned as it was written, an error the upstream wrote
      // itself, and one written as Shape U.
      for (const status of [200, 404, 502]) {
        const upstream = new Response("{}", { status, headers: reserved.map((name): [string, string] => [name, "the upstream's own"]) });
        const out = await answered(upstream, credential);
        expect(Object.fromEntries(reserved.map((name) => [name, out.headers.get(name)])), `${credential}, ${status}`)
          .toEqual({ "interlace-receipt": null, server: reservedSet.expected_server_header_value });
      }
    }
  });

  it(`${reservedSet.name}: the Server value matches`, () => {
    expect(PROXY_SERVER_HEADER_VALUE).toBe(reservedSet.expected_server_header_value);
  });

  const expected = Object.entries(passThrough.expected_proxy_response_headers as Record<string, string>)
    .filter(([name]) => name.toLowerCase() !== "interlace-receipt"); // see header note
  const upstream = () => new Response("{}", {
    status: 200,
    headers: passThrough.inputs.upstream_response_headers as Record<string, string>,
  });

  it(`${passThrough.name}: in an audit passthrough, every upstream header returns but its connection's own, and Server is overwritten`, async () => {
    const out = await answered(upstream(), "caller");
    expect(expected.some(([name]) => CONNECTIONS.has(name.toLowerCase()))).toBe(true);
    for (const [name, want] of expected) {
      const left = CONNECTIONS.has(name.toLowerCase());
      expect(out.headers.get(name), left ? `${name} must stay on the upstream's connection` : `${name} must be ${want}`)
        .toBe(left ? null : want);
    }
  });

  it(`${passThrough.name}: with the vault's credential, the same but for the upstream's cookie, which the vault keeps`, async () => {
    const out = await answered(upstream(), "vault");
    expect(expected.some(([name]) => UPSTREAM_STATE.has(name.toLowerCase()))).toBe(true);
    for (const [name, want] of expected) {
      const kept = UPSTREAM_STATE.has(name.toLowerCase()) || CONNECTIONS.has(name.toLowerCase());
      expect(out.headers.get(name), kept ? `${name} must not return` : `${name} must be ${want}`)
        .toBe(kept ? null : want);
    }
  });
});

describe("the headers of the body", () => {
  // Asserted one by one so a failure names the header, for each credential
  // a request to an upstream can carry.
  it.each([
    ["Content-Type", "application/json"],
    ["Content-Length", "348"],
    ["Content-Encoding", "zstd"],
  ])("passes %s through unchanged", async (name, value) => {
    for (const credential of ["vault", "caller"] as const) {
      const out = await answered(new Response("{}", { status: 200, headers: { [name]: value } }), credential);
      expect(out.headers.get(name), credential).toBe(value);
    }
  });
});

describe("Server is the proxy's identity, not the upstream's", () => {
  it("overwrites an upstream Server header", async () => {
    const out = await answered(new Response("{}", { status: 200, headers: { Server: "envoy" } }), "vault");
    expect(out.headers.get("server")).toBe(PROXY_SERVER_HEADER_VALUE);
  });

  it("sets Server even when upstream sent none", async () => {
    const out = await answered(new Response("{}", { status: 200 }), "caller");
    expect(out.headers.get("server")).toBe(PROXY_SERVER_HEADER_VALUE);
  });

  it("stamps Server on error responses too, the vault's own and the upstream's", async () => {
    // The vector's cases are success-shaped, but `Server` identifies the
    // proxy on *every* response it emits. A fixed value cannot leak anything
    // through the constant-time error path, and omitting it there would make
    // the header a success-only signal.
    const outcomes: VaultOutcome[] = [
      { kind: "answered", response: new Response("upstream detail", { status: 502, headers: { Server: "envoy" } }) },
      { kind: "answered", response: new Response("upstream detail", { status: 404, headers: { Server: "envoy" } }) },
      { kind: "refused", response: errorResponse(404, "{}") },
      { kind: "unreached" },
    ];
    for (const outcome of outcomes) {
      expect((await wireResponse(outcome)).headers.get("server"), outcome.kind).toBe(PROXY_SERVER_HEADER_VALUE);
    }
  });
});

describe("known gap — Interlace-Receipt", () => {
  it("is not yet emitted, and this test is the record of that", async () => {
    const out = await answered(new Response("{}", { status: 200 }), "vault");
    // Deliberately asserting the CURRENT state. When credential-isolation/v1
    // and RECEIPTS.md say one thing of what the header holds, this flips to
    // `not.toBeNull()` and the header note above comes out.
    expect(out.headers.get("interlace-receipt")).toBeNull();
  });
});
