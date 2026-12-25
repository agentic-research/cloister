### 2026-12 — A path asked by a method it does not take is answered 405

- A request for a path the gateway serves, by a method no route takes there,
  is answered 405, and `Allow` names the methods the path does take
  ([ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md),
  amended 2026-12-25). It had been answered 404, as a path nothing serves is.
  `/mcp` answers with the same 405, which now tells a cache not to keep it.
