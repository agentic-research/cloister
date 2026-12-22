### 2026-12 — `bead_create` takes the arguments its schema describes, and stores the bead it hashed

- The orchestrator reads `bead_create`'s arguments by the schema its
  `tools/list` entry is generated from (`toolArguments`,
  `src/tool-schemas/arguments.ts`), before anything is written. It read them
  by hand, so a missing title became `""` and a `priority` the schema
  refuses became a number anyway. A call the schema refuses is now answered
  `-32602`, naming each problem, and nothing is stored
  ([ADR-0006](docs/adr/0006-derived-tool-schemas.md), amended 2026-12-22).
- The bead tools' schemas are strict and bounded: an unknown argument is
  refused, `repo` is not empty, `labels` holds at most 64, and `bead_create`
  declares `origins`, at most 64 non-empty URIs of at most 2048 characters
  ([threat model](docs/security/threat-model.md) §21.5).
- The store writes the bead the orchestrator hashed, through a typed call,
  `BeadStore.writeBead(bead, digest)`, its timestamps included, so the digest
  recomputed from the row is the one the attestation names. The store's
  JSON-RPC `bead_create` makes its own id and writes no digest
  ([ADR-0003](docs/adr/0003-content-addressed-bead-store.md), amended
  2026-12-22).
