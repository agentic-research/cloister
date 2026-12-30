### 2026-12 — One CBOR encoder writes every byte the gateway signs or checks

- What a CA bundle's signature covers is written by the encoder the receipts use
  (`canonicalCbor`, `src/wire/receipts-cbor.ts`), and the `cbor-x` library is
  gone. Eight more packages leave the lockfile with it, one of which was let run
  a script at install, and the gateway's Worker is 82 KB smaller.
- A bundle whose `epoch`, `seqno` or `issuedAt` is no whole number from 0 to
  2^53 − 1 has no signed form. It is refused by the field's name before its
  signature is checked.
- A number of 2^32 or more is written as the integer interlace-spec 0.1.0 §1.3
  asks for, where the library wrote a floating-point one. The first a bundle
  would hold is the time it was issued, in 2106.
- One function joins byte strings (`joined`, `src/wire/bytes.ts`), where six
  files each did so by hand.
