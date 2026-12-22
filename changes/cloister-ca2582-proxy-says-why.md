### 2026-12 — A proxy upstream's failed listing says why

- A dynamic `mcpProxy` backend lists its upstream's tools when a client asks
  for them, and the client's `tools/list` is answered whether the listing
  succeeds or not. Each failure returned silently, so an upstream's tools went
  missing with nothing to say why. The listing now throws its reason (no
  upstream bound, a request that got no answer, a refusal, an answer that is
  not a JSON-RPC response listing tools), and the backend records it with
  `logEvent` (`target: "mcp_proxy"`, `op: "list_tools"`) and keeps the tools it
  had.
- In `auto` mode a `server/discover` that gets no answer fails the listing,
  where it moved the backend to the session protocol for good. In `next` mode a
  refused probe fails the listing, where it returned silently.
- A refused `notifications/initialized` fails the session handshake with the
  refusal, where the proxy went on with a session the upstream had not
  initialized.
- A roots notification and an answer to an upstream's `roots/list`, both
  best-effort, are recorded when the upstream refuses them or cannot be
  reached, where each was dropped silently.
- A body the proxy does not read is cancelled, where it was read to its end.
- The compliance fixture answers a notification with 202 Accepted, as a server
  that accepts one does, where it answered `notifications/roots/list_changed`
  with a 404 and a JSON-RPC error.
- [ADR-0006](docs/adr/0006-derived-tool-schemas.md) records it in its
  amendment of 2026-12-22.
