### 2026-12 — The bead store's tools answer as MCP has them

- The `durableObject` backend sends its Durable Object MCP's `tools/call` and
  reads the answer as an MCP upstream's: the object's JSON-RPC error is its
  refusal of the call, and its result is forwarded whole. It sent a request
  whose method was the tool's name. One function writes the call and reads its
  answer (`upstreamToolCall`, `src/backends.ts`) for the `durableObject` and
  `serviceBinding` backends and for the bead-create orchestrator's call of
  `rsry_bead_create`, which each wrote their own
  ([ADR-0015](docs/adr/0015-mcp-spec-alignment.md), amended 2026-12-22).
- The bead store reads each call of each of its tools by the tool's schema,
  the one `tools/list` gives (`toolArguments`), so an argument of the wrong
  type, a value the schema does not name, or an argument the tool does not
  take is refused `-32602`, naming each problem, before the store reads or
  writes anything ([ADR-0006](docs/adr/0006-derived-tool-schemas.md), amended
  2026-12-22). It answers a request that is not JSON-RPC, a method other than
  `tools/call` and a tool it does not serve with JSON-RPC's and MCP's codes.
  It serves the six tools the declaration lists; `bead_get`, which none
  lists, is gone
  ([ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md),
  amended 2026-12-22).
- `bead_update`, `bead_close` and `bead_comment` of a bead the store does not
  hold answer the tool's failure: a result naming the repository and the id,
  with `isError` set, and nothing written. They answered that the bead had
  changed. A comment and the bead's `updated_at` are written in one
  transaction.
- `bead_search` finds its query as text: `%` and `_` are themselves, where
  they matched any text. The case of ASCII letters is folded, as before.
- The `durableObject` backend refuses a call whose key argument is not a
  non-empty string, by the argument's name. It read the key as text, so
  `repo: 5` reached the store named `5`.
- The edge calls only the tools its route declares, `bead_create` among
  them, with the lease gate on as with it off.
- A refusal of an upstream's `tools/call` result names who answered.
