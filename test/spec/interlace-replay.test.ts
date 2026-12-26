/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// interlace-spec 0.2.0-draft REPLAY.md §4: the vectors of what a request and
// a certificate are known by. The file is built from 0.1.0's vectors, value
// for value. The gateway's verifier takes each certificate it says is taken
// and refuses each it says is refused, for the step it names (§3), and the
// trust store's ledger says of each request of its sequence what it says
// (§2).
//
// The certificates carry scopes of 0.1.0's grammar, which the gateway's
// pipeline reads as none, so the sequence runs through the two signature
// checks and the ledger. test/routes/lease-middleware.test.ts sends the same
// kinds of request through the whole pipeline.

import { env } from "cloudflare:test";
import { assert, describe, expect, it } from "vitest";
import certVectors from "../../interlace-spec/0.1.0/test-vectors/cert-vectors.json";
import envelopeVectors from "../../interlace-spec/0.1.0/test-vectors/lease-envelope.json";
import vector from "../../interlace-spec/0.2.0-draft/test-vectors/replay.json";
import { trustStoreStub } from "../../src/trust-store.ts";
import { base64Decode, base64Encode, base64UrlDecode, base64UrlEncode } from "../../src/wire/base64.ts";
import { hexEncode } from "../../src/wire/hex.ts";
import { sha256, verifyEd25519 } from "../../src/wire/receipts.ts";
import { verifyCertChain } from "../../src/wire/signet-verify.ts";
import { otherEncodings } from "../helpers/other-encodings.ts";
import { withTrustStoreOfItsOwn } from "../helpers/trust-store.ts";

const MASTER = base64Decode(vector.master_public_key_b64);

/** 0.1.0's vector of that name. */
function named<T extends { readonly name: string }>(list: readonly T[], name: string): T {
  const found = list.find((entry) => entry.name === name);
  if (found === undefined) throw new Error(`0.1.0's vectors hold no entry named ${name}`);
  return found;
}

/** The vector's taken certificate of that name. */
const certificateOf = (name: string): Uint8Array => base64Decode(named(vector.certificates.taken, name).cert_der_b64);

describe("the vector is built from 0.1.0's", () => {
  it("its keys and the certificates taken are cert-vectors.json's", () => {
    expect(vector.master_public_key_b64).toBe(certVectors.fixed_inputs.master_pubkey_b64_standard);
    expect(vector.ephemeral_pubkey_b64url_no_pad).toBe(certVectors.fixed_inputs.ephemeral_pubkey_b64url_no_pad);
    expect(vector.certificates.taken.map(({ name, cert_der_b64 }) => [name, base64UrlEncode(base64Decode(cert_der_b64))])).toEqual(
      ["cert_full", "cert_noncritical_unknown_ext"].map((name) => [name, named(certVectors.vectors, name).input_cert_b64url_no_pad]),
    );
  });

  it("each request of its sequence is one lease-envelope.json holds, with its signature", () => {
    const requests = envelopeVectors.vectors.flatMap(({ inputs, expected_signature_b64url_no_pad: signature }) => {
      if (signature === undefined) return [];
      const { method, url, ts_ms, nonce_b64url_no_pad: nonce, body } = inputs;
      return [{
        request_b64: base64Encode(new TextEncoder().encode(`${method}\n${url}\n${ts_ms}\n${nonce}\n${body}`)),
        nonce_b64url_no_pad: nonce,
        sig_b64: base64Encode(base64UrlDecode(signature)),
      }];
    });
    for (const { name, request_b64, nonce_b64url_no_pad, sig_b64 } of vector.sequence) {
      expect(requests, name).toContainEqual({ request_b64, nonce_b64url_no_pad, sig_b64 });
    }
  });

  it("each certificate refused is cert_full with one element written another way, or followed by a byte", () => {
    const full = certificateOf("cert_full");
    const forms = [...otherEncodings(full).map(({ bytes }) => bytes), Uint8Array.of(...full, 0)].map(base64Encode);
    for (const { name, cert_der_b64 } of vector.certificates.refused) expect(forms, name).toContain(cert_der_b64);
  });
});

describe("a certificate's bytes (REPLAY.md §3)", () => {
  it.each(vector.certificates.taken)("takes $name, which names the vector's key, and has its digest", async ({ cert_der_b64, cert_fp_sha256_hex }) => {
    const cert = base64Decode(cert_der_b64);
    const chain = await verifyCertChain(cert, MASTER);
    assert(chain.ok);
    expect(base64UrlEncode(chain.claims.ephemeralPubkey)).toBe(vector.ephemeral_pubkey_b64url_no_pad);
    expect(hexEncode(await sha256(cert))).toBe(cert_fp_sha256_hex);
  });

  // What the verifier says of each step's refusal.
  const REASON: Readonly<Record<number, string>> = {
    1: "not an Ed25519 certificate written in DER",
    2: "the master key did not sign it",
  };

  it.each(vector.certificates.refused)("refuses $name at step $failing_step", async ({ cert_der_b64, failing_step }) => {
    expect(await verifyCertChain(base64Decode(cert_der_b64), MASTER)).toEqual({ ok: false, reason: REASON[failing_step] });
  });
});

describe("the ledger (REPLAY.md §2)", () => {
  it("says of each request of the sequence what the vector says, and counts the ones it admits", async () => {
    const store = trustStoreStub(withTrustStoreOfItsOwn(env));
    let admitted = 0;
    for (const { name, certificate, request_b64, nonce_b64url_no_pad, sig_b64, outcome } of vector.sequence) {
      const cert = certificateOf(certificate);
      const chain = await verifyCertChain(cert, MASTER);
      assert(chain.ok);
      const request = base64Decode(request_b64);
      expect(await verifyEd25519(chain.claims.ephemeralPubkey, base64Decode(sig_b64), request), name).toBe(true);

      const signedTs = Number(new TextDecoder().decode(request).split("\n")[2]);
      const step = await store.verifyLeaseAndAdvanceChain({
        peerFp: "sha256:replay-vector",
        certFp: hexEncode(await sha256(cert)),
        ephemeralPubkey: base64UrlEncode(chain.claims.ephemeralPubkey),
        nonce: nonce_b64url_no_pad,
        signedTs,
        nowMs: signedTs,
      });
      expect(step.replayed ? "replay" : "admitted", name).toBe(outcome);
      if (!step.replayed) expect(step.seq, name).toBe(admitted += 1);
    }
    expect(admitted).toBe(2);
  });
});
