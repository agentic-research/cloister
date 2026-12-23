### 2026-12 — A receipt commits to the length its answer is sent with

- The gateway writes `content-length` on each answer it signs, as the count
  of the bytes it signs, over any length a route wrote, and none on a 204
  (`attachReceipt`, `src/routes/receipt-emitter.ts`). The server that sends
  an answer writes the length of a body it knows, so the headers a receipt
  commits to are now the ones a peer receives
  ([ADR-0007](docs/adr/0007-interlace-substrate.md), amended 2026-12-23).
- A peer that verifies a receipt asks for the identity coding
  (`Accept-Encoding: identity`) and reads the status, headers and body as it
  receives them: a coding applied after the answer is signed changes them
  ([RECEIPTS.md](interlace-spec/0.2.0-draft/RECEIPTS.md) §2.1 and §2.2.1,
  amended 2026-12-23).
