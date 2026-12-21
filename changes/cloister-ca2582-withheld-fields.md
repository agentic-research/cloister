### 2026-12 — Fields nothing reads are withheld, and a connection's socket is one cloister dials

- Three fields `cluster.capnp` declares were offered by the published
  cluster.toml schema and read by nothing: an input's
  `[inputs.<name>.tenancy] mode`, a connection's `vaultSlice`, and a hosted
  Worker's `[bundles.workerd] entryPoint`, which ADR-0089 §3 retired. The
  schema leaves them out, and the parser refuses each one whatever its value
  and says what to write: `host`, or `perTenant` on the bundle the input
  runs in, for `mode` (ADR-0030 §A5, amended 2026-12-21); nothing, for
  `vaultSlice`, until a transport carries a credential (ADR-0051 §5). The
  table of retired fields is now the table of withheld ones, `WITHHELD` in
  `cli/lib/cluster/withheld-fields.mjs`, which was `RETIRED` in
  `retired-fields.mjs`.
- An input's connection is held to what dials it (ADR-0051 §5). A uds
  connection names its socket as a canonical absolute path, dialed as
  written: the input resolver trimmed it before, and the parser did not look
  at it. A `socketPath` beside another transport is refused, where it was
  carried and dialed by nothing. One function states the rule
  (`cli/lib/cluster/input-connection.mjs`), and the parser and the resolver
  both read it.
- A file that wrote one of these parsed before and is refused now: remove
  the key, or write the field the refusal names.
