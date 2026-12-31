### 2026-12 — a server's tools are listed whole, however many pages they come in (`cloister-ca2582`)

- An `mcpProxy` backend that lists its server's tools (`dynamicTools`) now reads every
  page of the server's `tools/list`
  ([ADR-0006](docs/adr/0006-derived-tool-schemas.md), amended 2026-12-31). It read the
  first page alone, so a server that lists its tools in several had the others left out,
  with nothing to say so.
- A page the gateway cannot get fails the listing: the tools listed before stay, and a
  `list_tools` line in the log says why.
- On MCP 2026-07-28 a client is told what is left of the time a server gave its listing
  (`ttlMs`), however long the gateway has held it.
- **Upgrade.** Each page is a request, so a vault service whose server lists its tools in
  many pages needs a `rateLimitPerMinute` above their number.
