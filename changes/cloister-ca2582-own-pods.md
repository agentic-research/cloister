### 2026-12 — a bundle on Kubernetes is every pod its manifest runs (`cloister-ca2582`)

A bundle's manifest may run more pods than its Service selects: a Job that
prepares the database a Deployment serves, or a worker beside a web server. The
policies `cloister cluster k8s` writes for a bundle placed `kubernetes` refused
two calls of such a pod, and admit both now
([ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §4):

- a call to another pod of its own bundle, which `cluster.toml` cannot declare;
- a call that its bundle's connection declares.

**Upgrade.** Run `cluster k8s` again and apply each bundle's directory. A
NetworkPolicy of your own that admitted those calls is not needed any more.
