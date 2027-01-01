### 2027-01 — A connection may reach a database that Cloud SQL runs (`cloister-ca2582`)

A connection could reach a bundle or a Kubernetes Service. A system that runs
its database in a container on a local cluster, and uses Cloud SQL in Google
Cloud, could not be declared as it runs. A target may be the Cloud SQL
instance now ([ADR-0069](docs/adr/0069-declared-connections.md) §1):

```toml
[[connections.targets]]
env = "dev"
bundle = "postgres"
port = "sql"

[[connections.targets]]
env = "prod"

[connections.targets.cloudSql]
instance = "example-project:us-central1:orders"
port = 5432
```

- The program's settings name the connection, as
  `${CLOISTER_CONNECTION_HOST_db}`, and are the same in both environments.
- Only a bundle placed `cloudRun` may have such a target. The connection's
  `appProtocol` is `art.mysql`, `art.postgres`, which is new, or a vendor's
  label.
- `cluster graph` shows the edge, whose strength is `none`.
- `inspect` holds a plan to it: that the program is given this instance, by an
  address, by its socket, by its connection name or by a reference, and that
  the instance speaks the connection's protocol ([the
  guide](docs/plan-checker.md#a-database-that-cloud-sql-runs)).
- `inspect --draft` writes the connection where a plan gives the instance's
  whole connection name. Where it writes none, the draft says why, and what to
  write by hand.
- The JSON output of both commands has the instance as `cloudSql` (Graph 1.4,
  InspectReport 1.10).

**Upgrade.** A dial to a database or a queue that has a bundle's name counted
as one to the bundle, and no longer does. Where `inspect` now reports such a
database as `undeclared`, declare it as above.
