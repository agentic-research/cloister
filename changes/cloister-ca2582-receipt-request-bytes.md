### 2026-12 — A receipt's request hash is over the bytes the caller signed

- **`request_hash` commits to the request the caller signed** (RECEIPTS.md
  §5): the lease carries the canonical request bytes its signature verified
  over (`VerifiedLease.requestCanon`), and the receipt hashes those. It hashed
  bytes the gateway wrote again with its own clock for the timestamp, so a
  caller's check failed unless the two clocks read the same millisecond.
  `VerifiedLease.serverTs` goes, and with it the receipt emitter's re-export
  of `canonicalRequestBytes`, which nothing imported.
- **The receipt test signs 5 s before the gateway's clock** and verifies the
  receipt from the request as signed, with no frozen clock; the lease test
  holds the carried bytes to the fixture's.
