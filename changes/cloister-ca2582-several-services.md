### 2026-12 — a Kubernetes bundle's manifest may hold several Services (`cloister-ca2582`)

- The manifest of a bundle placed `kubernetes` may hold as many Services as its
  operator runs: a second one for metrics, one with no address of its own beside
  one that has one, or one for each of two workloads
  ([ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §2).
  `cloister cluster k8s` refused more than one.
- A Service presents a port that `cluster.toml` declares when it has a TCP port
  of the same name, number and `appProtocol`. The callers your connections name
  reach the bundle at each Service that presents the port they dial. One that
  presents none is for the bundle's own pods, and nobody else is admitted there.
- A bundle that callers outside the cluster reach at one of its ports alone
  publishes that port by a second Service, of type `NodePort` or `LoadBalancer`.

**Upgrade.** Run `cluster k8s` again. It refuses three things that it took
before. Give a declared port of a headless Service the number its pods answer at,
in `cluster.toml` too: no caller arrives at another. Take out a `hostPort` in a
pod that no Service sends the callers of an `edge` port to. In a NetworkPolicy of
yours, give a declared port's name in place of its number where that number is
another port in some of the bundle's pods.
