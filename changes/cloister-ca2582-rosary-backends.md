### 2026-12 — A backend that can list no tool is refused, and the recipes that run rosary serve its tools

- **A backend that can list no tool is refused.** A backend serves the tools
  it declares, and an `mcpProxy` whose `dynamicTools` is true its upstream's
  as well, so one that declares none and lists none of its upstream's is a
  route no call reaches. The declaration's check passed it, and now refuses
  it by name (`src/manifest/check.ts`;
  [ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md),
  amended 2026-12-23).
- **The recipes that run rosary serve its tools.** `agent-cluster` declared a
  `leylineNet` backend for `rsry_*` with no tools, through a companion whose
  image nothing builds, and `rosary-dev` connected rosary but declared no
  backend for its tools. Each now reaches rosary as the repository's own
  declaration does: an `mcpProxy` backend for `rsry_*` over the connection
  `ROSARY_BUNDLE`, which lists rosary's tools. `agent-cluster` runs rosary on
  a unix socket in place of the companion.
