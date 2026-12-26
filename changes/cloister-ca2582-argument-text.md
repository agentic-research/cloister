### 2026-12 — A bead's text is kept as it was sent

- A tool the gateway serves itself (`bead_create`, `bead_update`,
  `bead_comment`, …) refuses a call when a text in its arguments holds a lone
  surrogate, half of a pair that JSON can write as an escape (`"\ud800"`) and
  no UTF-8 encodes. The refusal is `-32602` and names each such text by where
  it is. The store keeps text as UTF-8, so it could only hold other text in its
  place, and the bead it showed would not be the one its digest is over
  ([ADR-0003](docs/adr/0003-content-addressed-bead-store.md), amended
  2026-12-26).
- Text that UTF-8 encodes is kept as it was sent, a NUL and a byte order mark
  included.
- The [threat model](docs/security/threat-model.md) adds row H.10: the digest
  recomputed from the row `bead_create` writes is the one attested. It is open
  for a bead rosary writes.
