### 2026-12 — notme's identity schema is notme's alone

- `manifest/identity.capnp` was a copy of notme's schema, kept to run the
  schema-bridge generator on a second one while the generator was cloister's.
  ley-line-open has the generator now, and its tests hold what the copy showed.
  So the copy is gone, and with it `src/generated/identity.zod.ts`, the Go
  package `pkg/identity` and the four `identity:*` tasks. No code here read
  them, and nothing held the copy to notme's
  ([ADR-0036](docs/adr/0036-schema-bridge-multi-output.md), amended
  2026-12-28).
