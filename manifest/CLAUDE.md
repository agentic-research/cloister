# The schemas: `manifest/`, and the types written by hand from them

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

## Two type surfaces are mirrored by hand, and why they still exist

`src/manifest/types.ts` types the gateway's declaration, and
`src/manifest/cluster-types.ts` mirrors `cluster.capnp`. Most of the latter's
types are also generated from that schema into `src/generated/cluster.zod.ts`. A
field added to a route, a backend, a vault service, the actor or the policy is
added to both.

**Do not "consolidate" it by deleting the hand copies yet.** schema-bridge
carries a field's `$Traits.doc` line into the generated file (below), but none
of the schema's `#` comments, which say why. capnp's `schema.capnp` declares
`docComment` and `capnp compile` fills it in, so the comments reach
schema-bridge, which drops them. The hand file is the only TypeScript that says
why, so deleting it trades duplication for lost documentation. Tracked upstream
as `ley-line-open-d554a0`; when comments are projected, re-export instead.

Until then `lint/test/type-duplication.test.mjs` holds that the two do not
DIVERGE: the real risk is silent disagreement, not duplication itself. It reads
the field names each file's `Cluster` holds, at every depth, with TypeScript's
checker, so it compares a type the two files name differently too.
`src/manifest/bundle-drift-guard.ts` holds the types, the generated `Cluster`
assignable to the hand one.

The gateway's code has a `McpTool` and a `VaultProxyService` of its own, what it
makes of a declared one. The `*Spec` / `*Config` suffixes in the hand files tell
the declared ones apart; they are not accidental renames to be reconciled.

## A description that reaches the generated files is an annotation

A one-line description that SHOULD reach generated files is written as
`$Traits.doc("...")` on the struct or field in `cluster.capnp` (the vocabulary
is LLO's, vendored at `manifest/_traits.capnp`). schema-bridge carries it into
`cluster.zod.ts`, `pkg/cluster/cluster.go` and the published cluster.toml
schema, where an editor shows it on hover. The `#` comments still say why; the
annotation says what the field is.
