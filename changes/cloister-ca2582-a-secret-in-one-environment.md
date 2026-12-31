### 2026-12 — A variable may be a secret in one environment alone (`cloister-ca2582`)

A `[[bundles.placements.secrets]]` row says what a secret is called in one
environment. It could name only a variable whose env row reads a secret. On a
placement of kind `kubernetes`, `knative` or `cloudRun` it may now name any of
its bundle's variables, so a password that is text under compose can be a
secret in the environment whose placement says so:

```toml
[[bundles.external.env]]
name = "DB_PASSWORD"
value = "postgres"          # wherever a placement says nothing

[[bundles.placements]]
env = "prod"
kind = "kubernetes"
manifest = "orders.yaml"

[[bundles.placements.secrets]]
variable = "DB_PASSWORD"    # here it is read from a secret
secret = "orders-db"
secretKey = "password"
```

- `cloister cluster lower --env prod` writes a `secretKeyRef` for it, and the
  manifest's header says which `Secret` to create. The text is nowhere in that
  manifest.
- `cloister inspect --env prod` holds a workload to that secret. Where a
  workload reads a secret that `cluster.toml` declares as text, the report now
  says that no row declares it.
- A variable bound to a connection may be read from a secret the same way. The
  secret then holds that connection's address, its `path` included.

Compose and a microVM take no such row, and a row that names a Worker's
binding is refused
([ADR-0074](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)
§4, amendment of 2026-12-31).
