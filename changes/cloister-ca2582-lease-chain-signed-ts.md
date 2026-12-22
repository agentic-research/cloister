### 2026-12 — The lease chain folds the timestamp the caller signed

- **The lease counter's chain folds the `X-Signet-Ts` the caller signed**
  (`src/trust-store.ts`, `src/routes/lease-middleware.ts`), as
  interlace-spec 0.1.0 §4.1 and its vectors have it, so a peer reconstructs
  each step from the requests it sent. The row's `updated_at` and the replay
  ledger keep the gateway's clock. `TrustStore.verifyLeaseAndAdvanceChain`
  takes the two times as `signedTs` and `nowMs`. ADR-0007 records the
  decision in its 2026-12-22 amendment, spec §4.1 says whose clock `ts_str`
  is (erratum 4), and the threat model adds row 7.7.f.
- **Tests:** the spec's envelope request, verified by the lease middleware
  5 s after it was signed, leaves the spec's genesis hash in the counter. The
  TrustStore's tests check that the chain folds the signed time while
  `updated_at` and the ledger take the clock, and the spec-vector test reads
  each request 5 s after it was signed.
