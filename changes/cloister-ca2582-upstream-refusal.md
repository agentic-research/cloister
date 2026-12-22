### 2026-12 — An upstream's refusal reaches the client one way

- Each backend that calls an upstream read a refusal its own way. The
  companion, the proxy and a service binding read a refusing body whole and
  passed on its first 200 UTF-16 code units; the bead-create orchestrator
  passed on rsry's first 200 with no mark of the cut, and the proxy's
  `initialize` passed on none. Each now makes the refusal with
  `upstreamHttpRefusal` (`src/backends.ts`), which reads at most a bound of the
  body, cancels the rest, and passes on up to 2000 code points with the mark a
  tool's own failure text has: `<who> returned HTTP <status>: <text>`.
- An upstream's JSON-RPC error is held to MCP's `Error`, and its message is
  bounded the same way (`upstreamRpcRefusal`). `-32602`, an unknown tool name
  or invalid tool arguments, and `-32603`, an internal error, are kept; every
  other code describes the request cloister made the upstream, not the
  client's, and reaches the client as `-32603` naming it.
- A tool no backend handles is answered with `-32602`, MCP's code for an
  unknown tool name, where the edge wrote `-32601`, JSON-RPC's code for a
  method that does not exist.
- A backend whose tools are all declared (`durableObject`, `serviceBinding`,
  `leylineNet`, `udsForward`) handles those alone (`DeclaredTools`,
  `src/manifest/spec.ts`), where it handled every name under its prefix.
  `tools/list` offers the declared tools alone, so a call of another name is
  of an unknown tool, which the edge answers; the bead store answered it with
  `-32601`. The store's `bead_get`, which no declaration lists, is no longer
  reached through the edge, and a test holds every tool a Durable Object
  backend declares to a method its store serves.
- [ADR-0015](docs/adr/0015-mcp-spec-alignment.md) records the rule in its
  amendment of 2026-12-22, and
  [ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md) is
  amended to match.
