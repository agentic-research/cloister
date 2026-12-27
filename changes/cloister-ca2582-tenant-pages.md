### 2026-12 — Each MCP server behind the gateway has a page (`cloister-ca2582`)

- ley-line-open's daemon gives the gateway more tools than any other server
  and had no page. [Its page](docs/tenants/llo-mcp.md) says what each group of
  them does, how the daemon is started, and what starting it without its token
  check opens.
- [The index](docs/tenants/README.md) says what each kind of route serves,
  where it left out four, and links to the declaration for what it had
  restated of it.
- `lint:tenant-docs` read the backends `cluster.toml` declares by hand and the
  services of `cluster.compose.yaml`. It reads the backends an input brings
  too, so an input with no page is refused, and so is a page no tenant has.
- rosary's page is `docs/tenants/rosary-mcp.md`, named for its input as each
  other is.
