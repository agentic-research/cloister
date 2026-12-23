### 2026-12 — The token endpoint signs its answers

- `POST /oauth/token` admits a request by the caller's lease (ADR-0086), and
  the 200 that carries its token now carries an `Interlace-Receipt`, as the
  other lease-gated routes' 2xx answers do: the same commitment, over the
  answer's status and bytes and the request the lease signed, written by
  `receiptedAnswer` (`src/routes/receipt-emitter.ts`;
  [RECEIPTS.md §2.6](interlace-spec/0.2.0-draft/RECEIPTS.md);
  [ADR-0007](docs/adr/0007-interlace-substrate.md), amended 2026-12-23). The
  receipt commits to the body's hash, so it holds no token. A refusal carries
  none, a 503 for want of a token signer included.
