### 2026-12 — The edge's answer is whole when a receipt cannot be signed

- **An answer whose receipt cannot be signed is written whole, with no
  receipt** (`cloister-ca2582`). The MCP edge signs a receipt for each 2xx
  answer to a request a lease admitted (RECEIPTS.md §2.6), and when one
  cannot be attached it logs why and answers without one. `attachReceipt`
  ([`src/routes/receipt-emitter.ts`](src/routes/receipt-emitter.ts)) reads the
  answer's body before it signs, and a delegated signer can refuse the
  commitment after that read, so the edge answered with a response whose body
  had been read, and the client got no answer. The edge now passes it a copy
  ([`src/routes/mcp.ts`](src/routes/mcp.ts)), and
  `test/spec/interlace-receipts.test.ts` holds the answer whole, with the
  failure logged, when the signer refuses.
