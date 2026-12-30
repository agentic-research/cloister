### 2026-12 — A declaration's types are the ones its schema generates

- `src/manifest/cluster-types.ts`, a copy by hand of the types of
  `manifest/cluster.capnp`, is gone. `task schemas` writes them from the schema
  (`src/generated/cluster.zod.ts`), and the schema says why each field is there.
- `src/manifest/types.ts` is made of the generated types. It adds what a schema
  has no way to say: which fields name a binding, and which the schema keeps for
  their ordinals alone (ADR-0025, amended 2026-12-30). A field added to the
  schema needs no second definition.
- The gateway's code restates no default of the schema's. Nothing changes for a
  cluster.
