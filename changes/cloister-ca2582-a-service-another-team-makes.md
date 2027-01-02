### 2027-01 — A connection may reach a Cloud Run service that another team makes (`cloister-ca2582`)

A program on Cloud Run may call a service that another team's Terraform makes.
`cluster.toml` had no way to declare that call. `cloister inspect` listed it
and did not judge it, and a draft kept the service's address in the program's
settings, for every environment. A target may be that service now
([ADR-0069](docs/adr/0069-declared-connections.md) §1):

```toml
[[connections.targets]]
env = "dev"
bundle = "rates-stand-in"
port = "http"

[[connections.targets]]
env = "prod"

[connections.targets.cloudRun]
name = "rates"
region = "us-central1"
project = "other-project"
```

- The program's settings name the connection, and are the same in both
  environments.
- The project goes by its ID or its number. Only a bundle placed `cloudRun`
  may have such a target. The connection's `appProtocol` is `art.http`,
  `art.http2`, `art.grpc` or `art.mcp-jsonrpc`.
- `cluster graph` shows the edge, whose strength is `none`. `cluster lower`
  does not write the service's address yet, and refuses the connection by
  name.
- `inspect` holds a plan and a state to it: that the program is given this
  service, by an address of it or by a reference, and that the call gets
  there. It reads a service that the configuration looks up
  (`data "google_cloud_run_v2_service"`) too ([the
  guide](docs/plan-checker.md#a-service-that-another-configuration-makes)).
- A lookup that waits for the apply is read from what the plan has of it, a
  database's and a project's too. So a connection may be `evidenced` by what
  the configuration takes of one.
- `inspect --draft` writes the connection, and its token where a text has the
  service's address. It no longer fails where a program's database has the
  name of a workload that is not drafted.
- The JSON output of both commands has the service as `cloudRun` (Graph 1.5,
  InspectReport 1.12).

**Upgrade.** Some calls that no connection reaches are `undeclared` now, where
they were only listed or not read: one from a program on Cloud Run to a
service that the inputs do not make, or only look up, and one to a database
whose lookup waits for the apply. A service that has a bundle's name in
another region or another project is such a service too. That fails a check
that runs with `--fail-on undeclared`, as cloister's GitHub action does by
default. Declare the call: `inspect --draft` writes the row.
