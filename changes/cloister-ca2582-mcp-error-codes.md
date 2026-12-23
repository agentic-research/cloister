### 2026-12 — The edge's errors carry the codes MCP's schema gives them

- A sessionless request whose `MCP-Protocol-Version` header names a version
  the edge does not support is answered with MCP's
  `UnsupportedProtocolVersionError` code, `-32022`, and one whose `_meta`
  protocol version disagrees with the header with its `HeaderMismatchError`
  code, `-32020`. Both were `-32600`; the HTTP status, the message and the
  `data` are unchanged
  ([ADR-0015](docs/adr/0015-mcp-spec-alignment.md), amended 2026-12-23).
- Every code the gateway writes that MCP's schema fixes is read from the
  vendored schema by one rule (`fixedCodes`, `src/mcp-error-codes.ts`), which
  reads MCP's own codes as well as JSON-RPC's, and `lint:mcp-error-codes`
  refuses one written as a number in the gateway's code.
