### 2026-12 — A bead is shown once the trust store has its attestation

- `bead_create` writes a bead where the tools read it once the trust store has
  the bead's attestation, in its peer's chain or pending. Until then the bead
  is staged in its repository's store, with the attestation it is owed, and
  the store's alarm takes it up again until it is shown. So a bead the store
  shows has its record whenever the gateway ends
  ([ADR-0012](docs/adr/0012-truststore-vs-beadstore.md), amended 2026-12-26).
- A call whose attestation the trust store takes nowhere is refused (-32603)
  and names the bead, which the store shows later. A client that asks again
  makes a second one.
- A handoff that has begun ends, though its caller has gone.
- This is cloister's own bead store. With `BEAD_STORAGE_BACKEND = "rsry"` the
  bead is rosary's to show
  ([threat model](docs/security/threat-model.md) §11 row H.9).
- The bead store's alarm logs `staged_bead_shown` for each bead it shows and
  `attempt_failed` for each it could not. The trust store's alarm counts a
  write that had landed with the ones it lands (`pending_landed`), and no
  longer logs `pending_already_landed`.
