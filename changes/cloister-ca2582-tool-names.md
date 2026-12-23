### 2026-12 — A listed tool's name is the one a call of it is sent back by

- **One rule names each tool an `mcpProxy` backend lists, and the call it
  forwards.** The listing added the backend's prefix to an upstream tool's
  name unless the name already began with it; `handles` matched the prefix
  or, with `claims`, a claimed name with `stripPrefix` or without it; and the
  forward removed `stripPrefix`. The three agreed only where `stripPrefix` was
  the prefix and the upstream's names were bare, or both were empty. Now a
  backend lists an upstream tool under its `stripPrefix` followed by the
  upstream's name, sends a call of that name with `stripPrefix` removed, and
  handles the names it declares and those it lists, computed from the
  declaration alone (`ProxyToolNames`, `src/manifest/spec.ts`;
  [ADR-0006](docs/adr/0006-derived-tool-schemas.md), amended 2026-12-23). A
  backend whose `dynamicTools` is false lists and serves the tools it
  declares, as the other four kinds do.
- **No two backends of a route can list one name.** The declaration's check
  compared prefixes for equality and declared names for duplicates, so two
  backends whose prefixes nest, or a claimed name under another backend's
  prefix, passed it, and the edge sent a call to whichever backend the
  declaration named first. It now takes the names each backend can list and
  refuses two that share one, naming both backends and the name
  (`src/manifest/check.ts`;
  [ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md),
  amended 2026-12-23). It also refuses a claim the backend would list outside
  its prefix, an empty claim, claims on a backend that does not list its
  upstream's tools, and a backend with no claims that could list no name. The
  edge's listing no longer drops a second tool of one name, since none can
  occur. Every declaration this repository and its recipes ship passes, and
  the rows the resolver writes already hold to the rule.
