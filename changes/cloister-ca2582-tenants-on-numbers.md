### 2026-12 — the two-tenant recipe's tenants serve a port on a number (`cloister-ca2582`)

- In `recipes/multi-tenant-smoke`, `alice-tenant` and `bob-tenant` declare port
  8080 where each declared a unix socket. A tenant's workerd leaves its socket's
  file when it stops, and one started again over that file stops at once, so a
  tenant could not be started again while the router ran. Each tenant is on a
  network with the router alone, so neither reaches the other's port
  ([ADR-0075](docs/adr/0075-one-graph.md) §7).
