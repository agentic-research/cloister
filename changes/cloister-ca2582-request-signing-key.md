### 2026-12 — A request is known by the key that signed it

- The replay ledger names a request by the key it verified under and its
  nonce, so a request is admitted once whatever certificate it comes with, a
  renewed one for the same key included (ADR-0007, amended 2026-12-26). A
  store made earlier gains the key's column as it starts, and a request it
  recorded before that is still refused when it comes again.
- A lease's certificate is admitted as its authority wrote it, byte for byte.
  The authority's signature is checked over the certificate's bytes as sent,
  as Go's `crypto/x509` checks one, and before anything parses them. A run's
  authority and signet write certificates so, and nothing changes for a
  client.
- interlace-spec 0.2.0-draft states both, in
  [`REPLAY.md`](interlace-spec/0.2.0-draft/REPLAY.md), with vectors in
  `test-vectors/replay.json`.
- One function writes DER for a run's authority, the verifier and the tests
  (`der`, `src/wire/certificate.ts`).
