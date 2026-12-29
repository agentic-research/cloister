### 2026-12 — A port row alone says where a bundle listens

- A `cluster.toml` that sets `httpPort` or `ipcSocket` in a bundle's
  `[bundles.external]` is refused. The error names each bundle that does, with
  the line to remove and the `[[bundles.ports]]` row that states the listener
  already, or the row to declare
  ([ADR-0075](docs/adr/0075-one-graph.md) §22). A file made from a recipe before
  this has `httpPort` lines to remove. Its rows state each of those ports.
- A bundle that binds a socket no other dials declares a row for it, with
  `expose = "none"`. Compose mounts the socket's directory into that bundle
  alone.
- One error names each retired field and each misspelt key a `cluster.toml`
  holds. The parser stopped at the first retired field.
- `cluster.compose.yaml` has a comment on each TCP port it does not publish,
  where it had one for `httpPort`'s.
- `lint:bundle-isolation` compares the `httpPort` and `ipcSocket` a producer's
  `server.json` declares of its bundle with the bundle's port rows, and warns
  where none of them is that listener (Inv 14).
- `task cluster:dev` runs a Worker at the one TCP port its bundle declares, and
  stops where the bundle declares none, or several.
