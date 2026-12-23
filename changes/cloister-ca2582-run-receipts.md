### 2026-12 — A run's authority signs its gateway's receipts

- A run's gateway trusts the run's authority, and now signs its receipts with
  that authority's master, as a deployed gateway signs with notme's
  ([ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md), amended 2026-12-23).
  The run serves a signer on the host's loopback address
  (`serveReceiptSigner`, `cli/lib/harness/receipt-signer.mjs`), by notme's
  contract: `GET /receipt-facts` and `POST /sign-receipt`. It answers only
  the run's token, sent as a bearer credential, refuses a request without it
  with 401 before reading anything else, closes every answer's connection,
  and holds a request to 64 KiB and 5 s.
- The authority signs a commitment and nothing else (`signReceipt`,
  `cli/lib/harness/dev-authority.mjs`): bytes the gateway's reader reads as
  one (`decodeCommitment`, `src/wire/receipts.ts`), after notme's checks, in
  notme's order, each refusal named by notme's code.
- The run gives the gateway the signer's origin and token as
  `DEV_RECEIPT_SIGNER` and `DEV_RECEIPT_SIGNER_TOKEN`, in its own
  `gateway.env`, and stops the signer however the run ends. In dev mode, with
  them set, the gateway signs each receipt through it (`httpReceiptSigner`,
  `src/wire/receipt-delegated-signer.ts`) and through no other signer: an
  answer it does not sign carries no receipt, and the log says why. Outside
  dev mode neither name is read.
