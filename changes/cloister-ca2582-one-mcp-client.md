### 2026-12 — One MCP client writes every request of an upstream and reads its answer

- The `serviceBinding` and `durableObject` backends and the bead-create
  orchestrator's call of rsry made MCP's `tools/call` through a function of
  their own, which sent no `Accept`, `Mcp-Method` or `Mcp-Name` header, read
  every answer as JSON whatever its media type, and read a response to
  another request as the answer. They now make it through
  `src/mcp-client.ts`, which writes and reads every request the proxy makes
  too: a POST that lists both media types an answer may be, with its routing
  headers derived from the request, and an answer read by its media type, an
  event stream as HTML reads one, held to MCP's schema. A request an upstream
  makes in an event stream is answered by the caller's rule, POSTed on its
  own, and the plain call answers each one as a method it does not serve
  ([ADR-0015](docs/adr/0015-mcp-spec-alignment.md), amended 2026-12-23).
