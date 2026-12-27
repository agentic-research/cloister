### 2026-12 — an input's version is the one its server.json states (`cloister-ca2582`)

`cloister cluster resolve` and `cloister add` refuse an input whose declared
`version` is not the one its `server.json` states, naming both
([ADR-0026](docs/adr/0026-tool-composition-model.md), amended 2026-12-27). The
version was copied into `cluster.lock.toml` and compared with nothing, so a `ref`
moved to another commit kept its old one.

- A version is exact. A range (`^0.1`) is refused: a `ref` names one
  `server.json`, so there is nothing to choose from.
- An input that declares no version is not checked. The lock's `resolved` is the
  version the `server.json` states either way.
