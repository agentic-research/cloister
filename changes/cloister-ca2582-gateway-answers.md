### 2026-12 — `task cluster:test` asks for the answers its gateway gives, and the gate holds them

- `task cluster:test` asks the gateway it starts what it answers a caller with
  no lease: its health, the MCP servers its registry lists, notme's health at
  `/identity/health`, and the refusal at `/mcp`. It had expected a discovery
  index, which this cluster's gateway has no actor to publish, and tools listed
  to a caller with no lease, which a gateway outside dev mode refuses
  ([ADR-0053](docs/adr/0053-lease-gate-authority-resolution.md)), so its cluster
  phase failed.
- `dev/gateway-answers.mjs` holds the questions, and `task lint` runs it on the
  gateway the image's build makes, beside a stand-in for notme
  (`gen/test/emit-workerd-code.test.mjs`). A change to one of the answers now
  fails there, not only in a run that builds every image.
- The same file holds that a caller a lease admits is listed the tools of every
  MCP server the gateway's host dials, over the address its placement gives each
  binding ([ADR-0075](docs/adr/0075-one-graph.md) §14).
