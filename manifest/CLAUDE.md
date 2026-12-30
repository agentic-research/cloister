# The schemas: `manifest/`

What a schema change needs, beside the root's [`CLAUDE.md`](../CLAUDE.md).
[`README.md`](README.md) says what each schema is for. Fields are appended,
their ordinals only increase, and none is renumbered (ADR-0004). `task schemas`
writes every file generated from them.

## What a cluster declares is defined once, in `cluster.capnp`

A gateway serves what its cluster declares, so its own declaration is made of the
cluster's types: `cloister.capnp` defines `Gateway` and imports the rest
(ADR-0031, amended 2026-12-30). A route, a backend or a field of one goes in
`cluster.capnp`, and so does what a vault service, the actor or the policy says.
A field of the gateway as a whole is one of `Gateway` in both files.
`lint/test/gateway-schema.test.mjs` refuses a second definition, and a field no
`cluster.toml` can give.

## The types of a declaration are the generated ones

`task schemas` writes a TypeScript type beside each zod schema
(`src/generated/cluster.zod.ts`, `cloister.zod.ts`), and a declaration's types
are those (ADR-0025, amended 2026-12-30). `src/manifest/types.ts`, and
`src/routes/vault-service.ts` for a vault service, add what a schema has no way
to say: which fields name a binding (`BindingName`, `src/core-env.ts`), and
which it keeps for their ordinals alone. A new field that names a binding is
typed there, and no other is. `lint/test/declared-types.test.mjs` refuses a type
that says no more than the schema.

A declaration that was read has every field, so the code restates no default:
what a field left out means is said in the schema alone.

The gateway's code has a `McpTool` and a `VaultProxyService` of its own, what it
makes of a declared one. The declared ones are its `McpToolSpec` and
`VaultProxyServiceConfig`.

## A description that reaches the generated files is an annotation

A one-line description that SHOULD reach generated files is written as
`$Traits.doc("...")` on the struct or field in `cluster.capnp` (the vocabulary
is LLO's, vendored at `manifest/_traits.capnp`). schema-bridge carries it into
`cluster.zod.ts`, `pkg/cluster/cluster.go` and the published cluster.toml
schema, where an editor shows it on hover. The annotation says what the field
is. Why it is so stands in the schema's `#` comments, which schema-bridge drops
(`ley-line-open-d554a0`).
