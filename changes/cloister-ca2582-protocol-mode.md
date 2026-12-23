### 2026-12 — An mcpProxy backend's protocol mode is one the proxy implements

- `protocolMode` is an enum in both schemas: `current` (MCP 2025-11-25),
  `next` (2026-07-28, sessionless) or `auto`, with `current` the default. It
  was text, and the proxy read every value but `next` and `auto` as
  `current`, so an empty or misspelt mode spoke 2025-11-25 with nothing to
  say so. cluster.toml's parser and the gateway's declaration reader now
  refuse a mode the enum does not hold, naming the field and the modes
  ([ADR-0015, amended 2026-12-23](docs/adr/0015-mcp-spec-alignment.md)).
- The text field keeps its ordinal as `protocolModeRetired`, and a value for
  it is refused by name, in cluster.toml and in `gateway/gateway.json`.
- The gateway's declaration reader names a mistake inside a route's or a
  backend's kind at its field, as cluster.toml's parser does, where it said
  the kind was "Invalid input".
- `gateway/gateway.json` leaves out each value the gateway's reader gives a
  field the file leaves out, an enum's default among them, where it left out
  only a value that was its type's zero: a backend's mode is written when it
  is not `current`.
