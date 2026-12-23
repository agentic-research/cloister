### 2026-12 — Comments name the backend kind the gateway dispatches

- Comments in the registry listing, the gateway's types,
  `manifest/cloister.capnp`, the backend interface, the MCP edge, a plan and
  the registry's tests called today's `mcpProxy` backends `httpForward`, the
  kind [ADR-0015](docs/adr/0015-mcp-spec-alignment.md) renamed, and the
  schema's `mcpProxy` comment said the old field stays for one release as a
  deprecation alias. They now name `mcpProxy`, and say that a declaration
  that uses `httpForward` is refused when it is read
  (`parseGatewayDeclaration`, `src/manifest/declaration.ts`). The registry's
  helper is `buildDetailFromMcpProxy`.
