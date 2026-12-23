### 2026-12 — The edge's sessionless answers are MCP's

- `server/discover` answers MCP's `DiscoverResult`. It writes `cacheScope`
  (`"private"`) and `ttlMs` (`0`), which MCP requires, and no longer writes
  `protocolVersion` or `serverInfo`, which it does not define: the server's
  name is in `_meta`, as on every sessionless result
  ([ADR-0015](docs/adr/0015-mcp-spec-alignment.md), amended 2026-12-23).
- `subscriptions/listen` is answered with `MethodNotFoundError`, as a method
  the gateway does not implement. The gateway delivers no notifications, and
  the acknowledgement it answered with was not MCP's. The
  `subscriptions:listen` scope goes with it.
- On the sessionless revision, an error to a request with no id the edge can
  read (a body too large or not JSON, a notification) leaves `id` out, as
  MCP's schema has it, instead of writing `null`.
