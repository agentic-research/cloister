### 2026-12 — A malformed receipt setting is refused by name

- **`RECEIPT_SIGNING_KEY`, `RECEIPT_ACTOR_FP` and `RECEIPT_EPOCH` are read as
  written** (`src/routes/receipt-emitter.ts`, bead `cloister-21e42e`). A value
  that is set and is not one of its format throws `ReceiptConfigError`, which
  names the binding and never the value, so the response carries no receipt
  and the MCP edge logs which setting stopped it. A key that was not base64 or
  not 64 bytes had been read as unset, with no receipt and nothing said; a
  fingerprint that was not 64 hex digits had been replaced by the signer's
  derived one; and an epoch had been read with `parseInt`, so `"2abc"` was
  committed as 2 and `"-1"` as 1. Unset, empty and null still mean unset.
- **The epoch is the decimal text of a uint** (RECEIPTS.md §2.1), read by
  `canonicalDecimalValue`: no sign, point, exponent, space or leading zero, and
  no value past `Number.MAX_SAFE_INTEGER`. `"0"` is epoch 0.
- **`makeReceiptSignerFromKeypair` checks the keypair's halves.** The second
  half must be the seed's public key, which Web Crypto writes as the `x` of the
  seed's JWK (RFC 8037 §2). A keypair whose halves did not match signed
  receipts under one key and committed them to the fingerprint of another, so
  no verifier accepted one. The key that signs is still imported not
  extractable.
- **Tests:** each value the epoch and fingerprint take, and for each setting,
  malformed values that attach no receipt and are logged by name with the
  value in no log line; a keypair whose second half is another key or the
  seed again.
