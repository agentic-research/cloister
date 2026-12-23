### 2026-12 — A receipt's time is when it is signed

- A receipt's `timestamp_ms` is the time the gateway signs it, read once the
  answer is whole, where it was the time the gate admitted the request
  ([RECEIPTS.md §2.1](interlace-spec/0.2.0-draft/RECEIPTS.md), amended
  2026-12-23; [ADR-0007](docs/adr/0007-interlace-substrate.md), amended
  2026-12-23). The request's own time is its `ts`, which the receipt's
  `request_hash` commits to. A receipt for an answer that took longer than
  five minutes now verifies, and notme's delegated signer signs it.
- The receipt verifiers hold the time no earlier than the request's `ts` less
  the lease's 60 s skew bound and, for a peer, no later than its clock as the
  answer arrives plus the bound (§2.2.1 step 12, amended), reading the
  request's nonce and `ts` from its canonical bytes (`readCanonicalRequest`).
- `src/wire/lease-envelope.ts` holds the lease envelope's wire format, which
  the gate, the harness shim and the verifiers share: the canonical bytes a
  lease signs, the rules a `ts` and a nonce are read by, and the skew bound.
  `RECEIPT_CLOCK_SKEW_MS` and `RECEIPT_EMIT_MAX_AGE_MS`, which nothing read,
  are retired.
