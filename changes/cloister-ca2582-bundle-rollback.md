### 2026-12 — The gateway takes no CA bundle older than one it has accepted

- The TrustStore keeps the newest CA bundle the gateway has accepted from each
  root (`accepted_ca_bundles`), under the SHA-256 of the root key's
  SubjectPublicKeyInfo, as signet names a pinned root (`rootAnchor`).
  `getCABundle` offers it each fetched bundle that verifies, is current and
  has a whole seqno, and serves the newer bundle it holds in place of an older
  one while that is current ([ADR-0007](docs/adr/0007-interlace-substrate.md),
  amended 2026-12-23; threat model §5, row C.13).
- A `CABundle`'s `seqno` is described as notme issues it: one higher with each
  bundle, across epochs.
