# interlace-spec 0.2.0 amendment: what a request and a certificate are known by (replaces 0.1.0 §2 steps 1 to 4 and §3.4 step 9)

> **Status**: Draft, 2026-12-26.
> **Target version**: interlace-spec 0.2.0. A caller that follows
> [0.1.0](../0.1.0/README.md) meets no new refusal: its authority writes
> certificates in DER, and it draws a nonce of its own for each request.
> **Tracking bead**: `cloister-ca2582`.
> **Replaces**: 0.1.0 §2 steps 1 to 4, §3.4 step 9, and the `seen_nonces`
> ledger of [`wire/lease-envelope.md`](../0.1.0/wire/lease-envelope.md).
> **Vectors**: [`test-vectors/replay.json`](test-vectors/replay.json) (§4).

## 1. Background

0.1.0 §3.4 step 9 has a recipient record each request it admits as
`(cert_fp, nonce)`, where `cert_fp` is the SHA-256 of the certificate's
bytes. A request's signature covers its nonce (§3.2) and not its certificate:
it verifies under the key the certificate names, and an authority may name
one key in more than one certificate, as it does when it renews one. §2 has
the certificate's own signature checked over `tbs_certificate` encoded again,
while `cert_fp` is over the bytes the recipient was sent.

This amendment names a request by what its signature binds, the key and the
nonce (§2), and has a recipient take a certificate only as its authority
wrote it, so that a certificate's digest names one certificate (§3).

## 2. The ledger

Step 9 of 0.1.0 §3.4 becomes:

> 9. **Replay defense.** Record `(ephemeral_pubkey, nonce)` as seen; reject if
>    already present. `ephemeral_pubkey` is the key the request's signature
>    verified under (step 7).

Two keys are one when their 32 bytes are equal, and two nonces when theirs
are. A request sent again is a replay whatever certificate it comes with, and
a key uses a nonce once, however many certificates name it.

A recipient MUST keep a pair for at least twice the bound of step 2, 120
seconds, from when it admitted the request. The recipient's clock admits a
timestamp from 60 seconds before it until 60 seconds after it, so a request
admitted at the first of those would pass step 2 until the last. A recipient
SHOULD evict pairs older than that, so that the ledger stays bounded.

The step keeps its place, after the checks of steps 1 to 8 and before the
lease counter's update, so a request that is refused uses up no nonce and a
replay does not advance the chain. `cert_fp` stays the SHA-256 of the
certificate's bytes wherever a record names a certificate, the lease
counter's chain (0.1.0 §4.1) among them.

## 3. A certificate's bytes

An ephemeral certificate (0.1.0 §1.4) is written in DER, which writes a value
one way (X.690 §10 and §11):

```
Certificate ::= SEQUENCE {
    tbsCertificate       TBSCertificate,
    signatureAlgorithm   AlgorithmIdentifier,   -- 30 05 06 03 2B 65 70
    signatureValue       BIT STRING             -- 03 41 00, then the signature's 64 bytes
}
```

Ed25519's `AlgorithmIdentifier` has no parameters (RFC 8410 §3), and an
Ed25519 signature fills every bit of its octets. So everything outside
`tbsCertificate` and the signature is fixed by the two of them, and they make
one certificate.

Steps 1 to 4 of 0.1.0 §2 become:

> 1. Take `tbs_certificate` and the signature from `cert_der`. Reject unless
>    `cert_der` is, byte for byte, the certificate those two make.
> 2. Verify `Ed25519.verify(master_pubkey, signature, tbs_certificate)` over
>    `tbs_certificate` as it stands in `cert_der`. Reject on failure.
> 3. DER-decode `tbs_certificate`. Reject on malformed input.

The steps after them read what step 3 decoded, as before.

0.1.0 has the signature checked over `tbs_certificate` encoded again, and
calls a verifier that relies on the bytes as received non-conformant. This
withdraws that. An authority signs the DER encoding of `tbs_certificate`
(RFC 5280 §4.1.1.3), so for a certificate as its authority wrote it the two
are the same bytes, and a verifier may check the signature over both. Bytes
that differ from their re-encoding are not the ones the authority signed.

A verifier that follows these steps parses no certificate its authority did
not sign.

## 4. Vectors

[`test-vectors/replay.json`](test-vectors/replay.json) is built from 0.1.0's
vectors: two certificates one master signed for one key
(`cert-vectors.json`'s `cert_full` and `cert_noncritical_unknown_ext`), and
two requests that key signed (`lease-envelope.json`'s `sample_envelope` and
`near_not_before_envelope`). The file records where each value comes from
(`sources`).

- `certificates.taken` holds the two, each with its digest.
- `certificates.refused` holds `cert_full` written other ways, each with the
  step of §3 that refuses it (`failing_step`).
- `sequence` holds requests in the order a recipient reads them, each with
  its certificate, and what the ledger says of it (`outcome`). The recipient
  has admitted none of the key's requests before the first.

The two certificates carry scopes of 0.1.0's grammar, which
[SCOPES.md](SCOPES.md) replaces. So the sequence is read with the checks this
document states and the request's signature, and not with the whole pipeline.

## 5. Reference implementation (informational)

cloister's ledger is [`src/storage/seen-nonces.ts`](../../src/storage/seen-nonces.ts),
written in the transaction that advances the lease counter
(`verifyLeaseAndAdvanceChain`, [`src/trust-store.ts`](../../src/trust-store.ts)).
It keeps a pair for at least an hour. One function writes a certificate from
its two parts and takes one apart
([`src/wire/certificate.ts`](../../src/wire/certificate.ts)), and
`verifyCertChain` ([`src/wire/signet-verify.ts`](../../src/wire/signet-verify.ts))
runs §3's steps.
[`test/spec/interlace-replay.test.ts`](../../test/spec/interlace-replay.test.ts)
runs every vector.
