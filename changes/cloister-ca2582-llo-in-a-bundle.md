### 2026-12 — ley-line-open's daemon runs in the default cluster (`cloister-ca2582`)

- This repository's cluster and the `rosary-dev` recipe run ley-line-open's
  daemon as a bundle, `llo`, from the image its `server.json` names, so under
  compose their gateways list its 42 tools. They declared the tools before, and
  no placement ran what serves them
  ([ADR-0075](docs/adr/0075-one-graph.md) §21).
- It parses the workspace each time it starts. For this repository that took 31
  seconds and 1.75 GiB of memory.
  [Its page](docs/tenants/llo-mcp.md#run-it) says how to take it out.
- A cluster scaffolded from `rosary-dev` before this one takes the bundle `llo`,
  the connection `llo-bundle` and the env row `LSP_MCP` from the recipe's
  `cluster.toml`, and runs `cloister cluster generate`.
