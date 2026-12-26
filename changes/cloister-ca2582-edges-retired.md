### 2026-12 — A cluster.toml that declares `[[edges]]` is refused

- `[[edges]]` named two tenants and a label for what passes between them, and
  nothing read a row but a lint that checked the label's form. It is retired,
  as `[[wires]]` was
  ([ADR-0069](docs/adr/0069-declared-connections.md) §4, amended 2026-12-26).
  What one bundle reaches of another is a `[[connections]]` row, to a port the
  other declares (`[[bundles.ports]]`), and its `appProtocol` is that port's.
- **A `cluster.toml` that declares `[[edges]]` no longer parses.** The refusal
  says what to write. The published schema no longer offers the table, so an
  editor marks it. No file here declares one.
- `task lint:app-protocol` is gone with the rows it walked. The parser still
  holds the label of each port and each connection to ADR-0030 §A4's
  namespace.
