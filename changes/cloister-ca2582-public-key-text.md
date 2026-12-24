### 2026-12 — An Ed25519 public key's text is read in one place

- The gateway's root (`INTERLACE_ROOT_PUBKEY`), a dev run's master
  (`DEV_CA_MASTER`), the key a harness shim checks receipts with
  (`HARNESS_SHIM_RECEIPT_KEY`), the key `cloister dev bootstrap` takes a
  fingerprint of, and the key in a certificate's claims are each read by one
  function, `ed25519PublicKeyBytes` (`src/wire/public-key.ts`): 32 bytes, in
  base64 or base64url, padded or not. `DEV_CA_MASTER` was read in base64 alone.
- A text that writes no key is refused one way, by the setting's name and
  never its value: `INTERLACE_ROOT_PUBKEY is 31 bytes, and an Ed25519 public
  key is 32`.
- `base64UrlDecode` (`src/wire/base64.ts`) reads as `atob` does, in either
  alphabet: ASCII whitespace is skipped, however much there is, and padding is
  whole or left out. It padded a text by its length, whitespace counted, so a
  padded key with a newline after it was refused, and an unpadded one was read.
- ADR-0007, ADR-0040 and ADR-0042.
