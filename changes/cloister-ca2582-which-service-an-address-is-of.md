### 2027-01 — A first plan shows which Cloud Run service an address is of (`cloister-ca2582`)

Google gives a Cloud Run service an address that can be written down before the
service is made, `https://<service>-<project number>.<region>.run.app`.
`cloister inspect` did not know which service such an address is of, so a
connection given by one was `unknown` until the first apply. Now it reads the
name, the project and the region in it.

- On a first plan the connection is `evidenced`, and its variable is held to it,
  where the plan shows whose number that is. It does where the configuration
  looks the project up (`data "google_project"`), or has made it, or a service
  in it, already. Otherwise the finding says what is missing.
- A variable given the address of another service than it is bound to is
  `contradicted`, though that service may have the same name in another region
  or another project.
- A service that is not in the inputs is listed with what dials it. `--json` has
  it in `cloudRun` (InspectReport 1.11).
- A service of Cloud Run's first API version is found by the address that its
  state gives it.
- A secret whose full name has the number of its project is compared with the one
  that `cluster.toml` names, where the inputs show whose number it is.
- `inspect --draft` writes a connection where such an address is of a service in
  the plan, and its header names the others.

**Upgrade.** Some findings that were `unknown` are evidenced now, and some are
`contradicted`, where a program is given the address of another service, or
another secret, than `cluster.toml` says.

The decisions are
[ADR-0074](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4
and [ADR-0073](docs/adr/0073-resource-facts-are-imported-never-granted.md),
amended.
