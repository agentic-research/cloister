### 2026-12 — `cloister receipts verify` checks the receipts a shim kept

- `cloister receipts verify <log>` checks each receipt a harness shim kept, at
  any later time: the gateway's key signed it, and it covers the request and
  the answer its line holds. You say whose receipts these should be, by the
  gateway's receipt key (`--key`, with `--epoch` and `--actor`) or by a saved
  copy of its `/.well-known/interlace/index.json` (`--index`). It prints each
  line that does not verify and why, and exits 0 when every line does, 3 when
  one does not and 1 when nothing could be checked. `--json` prints what each
  receipt covers, in the `ReceiptAudit` format of
  [`schema/cli.schema.json`](schema/cli.schema.json). The one-file build runs
  it too.
- When `cloister run` ends it prints that command, with the log's path and the
  public key of the run's authority.
- Each integer a receipt commits to is at most 2^53 − 1, and a verifier refuses
  a larger one, where it had rounded a larger `timestamp_ms` (RECEIPTS.md §2.1).
- RECEIPTS.md §2.7 says where a compromise notice is published, as the index
  has published it: in its epoch's own entry, `null` where there is none.
- ADR-0040 is amended.
