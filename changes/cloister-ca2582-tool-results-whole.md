### 2026-12 — A tool's result reaches the client whole

- The edge wrote every tool's result as one text. From an `mcpProxy` or
  `serviceBinding` upstream it kept the first content block, so an image, an
  embedded resource, a resource link, a second text and `structuredContent`
  were dropped, and a plain sentence came back quoted as a JSON string. A
  companion's several items came back as the JSON of a list inside one text.
  A backend now returns MCP's `CallToolResult`, and the edge writes it whole:
  an upstream's as it wrote it, once MCP's own schema for the result holds it
  (`upstreamToolResult`, [`src/backends.ts`](src/backends.ts)), and a
  companion's items each as the content block of its type
  ([`src/manifest/backends/companion.ts`](src/manifest/backends/companion.ts)).
  The edge holds every result to the schema before it writes one.
- A tool's own failure reaches the client as its result, `isError` set, with
  the tool's words, as MCP has it, so the model can read it and correct
  itself. It was a JSON-RPC error, `-32000`. An upstream's JSON-RPC error is
  passed on as before.
- MCP's schema for the revision the edge speaks is vendored from the
  ley-line-open release cloister pins (`src/generated/mcp/`, by
  `gen/vendor-llo-spec.mjs`), and `llo-checked` holds it to the release.
- A companion's resource item is the UTF-8 JSON of MCP's resource contents,
  and bytes that are not are refused
  ([ADR-0015](docs/adr/0015-mcp-spec-alignment.md), amendment 2026-12-21).
