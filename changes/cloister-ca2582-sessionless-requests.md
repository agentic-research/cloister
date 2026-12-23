### 2026-12 — The edge reads each message by its client's revision

- A sessionless message is read by MCP's 2026-07-28 schema before the lease
  gate: one that is no JSON-RPC request or notification as MCP defines them
  is refused with `InvalidRequestError` and HTTP 400, and one the message MCP
  defines for its method refuses (a `tools/list` with no `params`, a `_meta`
  with no client capabilities, a `tools/call` that names no tool) with
  `InvalidParamsError`
  ([ADR-0015](docs/adr/0015-mcp-spec-alignment.md), amended 2026-12-23).
  Every method MCP defines is read this way, whether the gateway serves it
  or not.
- A message on the legacy revision is read by JSON-RPC 2.0: one that is not
  a request is refused with `-32600` and a null id, and `tools/call` refuses
  a tool name that is not text and arguments that are not an object as
  invalid params.
- A refusal names the first problem it finds, bounded, and how many more
  there are.
- The proxy's sessionless requests carry the `_meta` MCP defines
  (`io.modelcontextprotocol/clientCapabilities` and `…/clientInfo`, beside
  the protocol version), and it sends no `notifications/roots/list_changed`
  on that revision, which does not define it.
