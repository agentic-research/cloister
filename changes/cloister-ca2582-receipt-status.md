### 2026-12 — A receipt verifies for the status it was signed over

- A peer and an auditor check a receipt's `status` against the status of the
  answer they hold: RECEIPTS.md §2.2.1 step 13, which §2.2.2 makes in its
  audit form ([RECEIPTS.md](interlace-spec/0.2.0-draft/RECEIPTS.md), amended
  2026-12-23). A receipt signed over a 200 is refused for a 201 with the same
  body and allowlisted headers.
- `verifyReceiptPLive` and `verifyReceiptVArchival`
  (`src/wire/receipt-verify.ts`) take the status of the response the
  verifier holds, `responseStatus`.
