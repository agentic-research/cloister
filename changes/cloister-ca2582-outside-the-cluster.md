### 2026-12 — a bundle that calls hosts outside the cluster says so (`cloister-ca2582`)

- A bundle declares that it calls hosts outside the cluster, `outside = "any"`
  under `[bundles.external]`
  ([ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
  §10). One that does not, and whose port is not published on the host, has no
  way out under compose: its networks are internal, so the engine gives it no
  route out and looks up no name outside for it. A microVM gives a guest none,
  so one that declares it is refused there.
- The config rendered for the gateway sends what its Worker requests with no
  binding to workerd's `internet` where its bundle declares it, and to the
  no-network Worker where it does not. A cluster whose vault has a service, and
  whose gateway's bundle does not declare it, is refused.
- `cloister cluster graph` says of each bundle whether it calls out, and what
  holds it if it does not, or that nothing does. A compose bundle whose port is
  published on the host is not held, since Docker publishes no port from an
  internal network. Nor is a workload on Kubernetes, Knative or Cloud Run. An
  engine run as root still lets a container it holds reach what the engine's
  host serves on every address.
- Compose's networks have other names: `between.<A>.<B>` for the two ends of a
  connection, and `alone.<A>`, `outside.<A>` or `published.<A>` for one bundle.

**Upgrade.** Write `outside = "any"` under `[bundles.external]` for each bundle
that calls a host outside the cluster: notme, which asks an issuer for its keys,
the gateway where its vault has services, and any tool of yours that calls an
API. Run `cloister cluster generate`, then `cloister cluster up`, which moves a
running cluster to the new networks: each of its containers is made anew, and
keeps the state its bundle declares.
