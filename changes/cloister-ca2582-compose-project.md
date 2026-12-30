### 2026-12 — Compose runs a cluster under the name `cluster.toml` gives it (`cloister-ca2582`)

- `cloister cluster up` and `cloister cluster down` name the cluster's project in
  each compose command. Compose otherwise takes it from `COMPOSE_PROJECT_NAME`,
  in the environment or in a `.env` file beside the compose file, before the name
  the file gives, and `up` read the containers of a project compose had not
  started
  ([ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
  §7).

**Upgrade.** A cluster started without that variable needs nothing. One started
with it runs as the project the variable names, and the volumes that keep its
state are named for that project. Before you upgrade, take it down with the
variable still set: `cloister cluster down` keeps its state. To go on with that
state, give the cluster the variable's name in `cluster.toml`'s `[metadata]`
table and run `cloister cluster generate`.
