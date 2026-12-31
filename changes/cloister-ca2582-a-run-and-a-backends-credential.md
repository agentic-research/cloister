### 2026-12 — A run changes one vault service, and `.env.local` gives the others their keys (`cloister-ca2582`)

A `cloister run` admitted its peer to every service of the vault, so it wrote the
binding of each but its harness's own empty, and a backend that names a vault
service ([ADR-0092](docs/adr/0092-a-backends-credential-is-the-vaults.md)) had no
credential in a run. A run changes the one service its harness uses now
([ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md), amended 2026-12-31).

- **That service alone admits the run's peer**, and in audit it alone passes the
  harness's own credential on. The run gives it its key in custody, and none in
  audit.
- **Every other service has the key the checkout's `.env.local` gives it**, as
  under `task dev`. The vault sends it for a backend that names the service, or
  for a peer `cluster.toml` admits to it.
- **A run names a backend whose service has no key**, and why, before it makes
  anything, and goes on without that backend's tools.

A run writes `DEV_RUN_SERVICE`, `DEV_RUN_PEER` and `DEV_RUN_MODE`. The gateway
reads `DEV_ALLOWED_SUBS` and `DEV_PASSTHROUGH_SERVICES` no more.
