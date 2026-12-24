### 2026-12 — The harness shim keeps each receipt it verifies

- A harness shim named a file by `HARNESS_SHIM_RECEIPT_LOG` keeps each receipt
  on `/mcp` that verifies there, one JSON record a line
  (`cloister/kept-receipt/v1`), with what the receipt commits to: the
  canonical bytes the request's lease signed, and the answer's status,
  committed headers and body as they arrived, with the key it was checked
  against. It relays the answer once the record is on the disk. An answer
  whose record it cannot write is answered `500 shim_receipt_not_kept`, and so
  is every later one.
- `cloister run` names its shim a file of the run's own,
  `harness-receipts/<run id>.jsonl` beneath cloister's state directory, which
  outlives the run and which no grant of a confined run reaches: a `--repo`
  that holds the directory is refused. When the run ends it says where the
  receipts are kept.
- ADR-0040 is amended, RECEIPTS.md's §2.6 status and §9 say so, and the shim's
  README describes the record
  ([`src/harness-shim/README.md`](src/harness-shim/README.md#what-it-keeps)).
