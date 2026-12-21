### 2026-12 — Retired cluster.toml fields are stated once

A field `cluster.capnp` keeps only for its ordinal is listed in one table,
`RETIRED` in `cli/lib/cluster/retired-fields.mjs`, with the decision that
retired it and what to write instead. The published schema leaves out each
field the table names, and the parser refuses each one where the file writes
it, whatever its value. Three fields the schema still offered leave it:
`[inputs.<name>.tenancy]` `workerdId` and `sharesWorkerdWith` (ADR-0089 §5)
and a route's `upstreamHost` (ADR-0075 §18). A file that wrote one at its
empty value parsed before and is now refused: remove the key.
