### 2026-12 — A CA bundle's active key is the root the gateway pins

- The gateway takes a CA bundle when the key it names as active is
  `INTERLACE_ROOT_PUBKEY` and that key signed it. So one key signs the bundle,
  verifies the certificates it admits, and is named in a disclosure page's
  header. interlace-spec 0.1.0 §1.3 says so now, in its erratum 8
  ([ADR-0007](docs/adr/0007-interlace-substrate.md), amended 2026-12-24).
- When the authority rotates its master key, give the gateway the new one as
  `INTERLACE_ROOT_PUBKEY`. Until then it refuses each lease with `-32005`, and
  its log names both keys ([GETTING-STARTED](GETTING-STARTED.md), §10).
- An empty `prevKeyId` is read as an absent one, as a bundle's signed form
  writes both.
- `INTERLACE_ROOT_PUBKEY` is read as the 32 bytes it writes, in base64 or
  base64url. One that writes no key is refused by name before a bundle is
  fetched, and the disclosure header writes the key in base64.
