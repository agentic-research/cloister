### 2026-12 — a container kept in its cluster reaches nothing of Docker's host (`cloister-ca2582`)

- Under compose, each internal network now asks that the engine's host has no
  IPv4 address on it, and that it has no IPv6, which Docker may be set to give
  each network
  ([ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
  §13). Where Docker runs as root, a container that has no way out of its cluster
  reached what the host serves on every address, and now reaches none of it.
  Podman takes what the file asks and gives its host an address all the same: run
  as root, it still answers there. Run without root, neither engine lets a
  container reach it. `cloister cluster graph` says so.
- What the file asks of a network goes with the first word of its name, so an
  internal one is `inside.<A>.<B>` or `inside.<A>`. No release of Compose that was
  tried moves what runs on a network to new settings: one keeps the old ones, and
  another takes away the names that containers find each other by.

**Upgrade.** Run `cloister cluster generate`, then `cloister cluster up`, which
moves a running cluster to the new networks: each container on an internal one is
made anew, and keeps the state its bundle declares. `docker compose up` by itself
leaves the old networks, and Docker may have no addresses for both: it then ends
with an error, and the cluster runs on as it was. A program on the engine's
host that a bundle calls, at the host's address on a network of the bundle's, is
outside the cluster: declare `outside = "any"` for that bundle.
