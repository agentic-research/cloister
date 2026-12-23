### 2026-12 — The lease check applies the gateway's declared policy

- The lease check refuses a certificate whose validity window spans more than
  `[gateway.policy].maxCertLifetimeSeconds` (300 s unless declared), on every
  lease-gated route: the MCP edge, the disclosure endpoint, the registry's
  writes, the vault proxy and the token endpoint, each built with the declared
  policy (`LeasePolicy`, `src/routes/lease-middleware.ts`;
  [ADR-0007](docs/adr/0007-interlace-substrate.md), amended 2026-12-23).
- A token from `/oauth/token` lives for the declared maximum and ends no later
  than the certificate that asked for it.
- The gateway refuses a declaration whose `minAlgorithm` is not `"ed25519"`,
  or that sets `requireInterlock = true`, and `cloister cluster generate`
  writes none: a `cluster.toml` that sets either leaves it out. The root
  cluster and the agent-cluster and rosary-dev recipes no longer declare
  `requireInterlock`.
- The threat model adds rows L.25-L.27.
