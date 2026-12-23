### 2026-12 — A receipt commitment's optional keys are named in the spec

- RECEIPTS.md §2.1 names the commitment's optional keys: `origins_hash`
  (ADR-0065), 32 bytes, and `delegation`, the UTF-8 text of the delegation an
  answer was made under. A commitment holds eight, nine or ten keys, and a
  verifier refuses any other key (§2.2.1 step 3).
- The gateway's decoder admits `delegation` and carries it, so a receipt
  signed with one verifies (`src/wire/receipts.ts`). The gateway writes none.
- The canonical-bytes vectors gain one with each optional key and one with
  both (`interlace-spec/0.2.0-draft/test-vectors/receipt-canonical-bytes.json`).
- ADR-0007, amended; threat model §11 rows L.23 and L.24.
