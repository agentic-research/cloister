### 2026-12 — a manifest's NetworkPolicies are held to `cluster.toml`, and `expose = "edge"` is taken on Kubernetes (`cloister-ca2582`)

- The NetworkPolicies that select a pod add up, so `cloister cluster k8s` reads the
  ones in the manifest of a bundle placed `kubernetes`, beside those it writes
  ([ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §3). One may admit
  the bundle's own pods, and each declared caller at the port its connection
  reaches. One that admits any other caller is refused, with whom it admits, at
  which port, and what to declare.
- `expose = "edge"`, which was refused on such a bundle, says that callers of any
  kind reach a port, and the manifest's policies say which. `cluster lower` writes a
  first one, `<bundle>-edge`, that admits every source, for you to narrow. `cluster
  k8s` prints each caller the manifest admits there. Every connection into the port
  has strength `none`.
- A Service whose every port has `expose = "edge"` may have type `NodePort` or
  `LoadBalancer`, or `externalIPs`, and `kind.conf` publishes the node port it states
  on the host's loopback.
- A policy that `cluster k8s` wrote is refused in a manifest.

**Upgrade.** Run `cluster k8s` again. Where it refuses a policy of your manifest,
declare the caller: a connection where it is a bundle, and `expose = "edge"` on the
port where it is not. An `edge` port can be one environment's alone, in that
environment's placement row. A connection with a `minStrength` above `none` into
such a port fails the build.
