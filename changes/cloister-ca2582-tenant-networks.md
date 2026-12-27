### 2026-12 — Compose reaches each tenant's instance over HTTP (`cloister-ca2582`)

- A connection over HTTP to a bundle that runs once per tenant (`perTenant`)
  reaches the instance of the tenant it names, at `<bundle>-<tenant>:<port>`.
  Compose refused such a connection, and carried one to a unix socket alone
  ([ADR-0075](docs/adr/0075-one-graph.md) §20). The tenancy page's sample
  serves a port on a number now.
- Each instance has a network of its own with each bundle that reaches it and
  each it reaches.
- `lint:bundle-isolation`'s Inv 7 takes a tenant row that reaches such a bundle
  when an input runs there.
