### 2026-12 — A bead's id is a version 4 UUID

- `bead_create` gives a bead a version 4 UUID (RFC 9562 §5.4) for its id,
  made by one function that the orchestrator and the store both call
  (`newBeadId`, `src/beads.ts`). Each made an id of 32 random bits, by a copy
  of its own. An attestation names its bead by id alone, in TrustStore, which
  holds every repository's attestations
  ([ADR-0003](docs/adr/0003-content-addressed-bead-store.md), amended
  2026-12-22).
