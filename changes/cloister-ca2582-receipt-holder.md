### 2026-12 — A receipt is kept by the peer it is sent to

- TrustStore keeps no receipt and makes no `peer_receipts` table. As it
  starts, it drops the table an earlier version made when the table holds no
  row, and keeps one that holds a row, logging `retired_table_kept` with the
  count ([ADR-0007](docs/adr/0007-interlace-substrate.md), amended
  2026-12-23). Its hourly alarm sweeps the nonce ledger alone.
- The receipt store (`src/storage/peer-receipts.ts`) and the reader of an
  `interlace` capability in MCP's `initialize` result
  (`src/wire/interlace-capability.ts`) are removed. The auditor's check,
  `verifyReceiptVArchival`, stays.
- [RECEIPTS.md](interlace-spec/0.2.0-draft/RECEIPTS.md) §9 says a receipt is
  kept by the peer it is sent to, and §2.6 names the read-receipt log's place
  and leaves what it holds open (§11, question 8).
- [ADR-0024](docs/adr/0024-credential-isolation-capability.md) says a proxy
  call's receipt is the gateway's log line until credential-isolation/v1 says
  how it is signed and carried.
