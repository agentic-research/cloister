### 2026-12 — The disclosure endpoint and the registry's writes sign their answers

- A disclosure page and the answer to a registry write carry an
  `Interlace-Receipt` when a lease admitted the request, as `/mcp`'s answers
  do: the same commitment, over the answer's status and bytes and the request
  the lease signed, from the same signer
  ([RECEIPTS.md §2.6](interlace-spec/0.2.0-draft/RECEIPTS.md);
  [ADR-0007](docs/adr/0007-interlace-substrate.md), amended 2026-12-23). One
  function writes it for every such route, `receiptedAnswer`
  (`src/routes/receipt-emitter.ts`). A 404, a refused write, and an answer
  the gate lets through with no lease carry none.
