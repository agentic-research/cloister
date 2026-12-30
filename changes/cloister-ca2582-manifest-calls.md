### 2026-12 — what a manifest lets its pods call is held to `cluster.toml` (`cloister-ca2582`)

- The NetworkPolicies that select a pod add up, so `cloister cluster k8s` reads what
  the ones in a bundle's manifest let its pods call, as it reads whom they admit
  ([ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §4). One may admit
  the pods that the bundle's connections reach, its own on Kubernetes, and port 53.
  One that admits anything else is refused, with what to declare. In the manifest of
  a bundle that declares `outside = "any"`, none is.
- A policy that names the namespace a connection reaches is evidence of the
  connection, as a container's value is. So `--fail-on unknown` takes one that only a
  sidecar uses.
- A bundle placed `knative` is its Knative Service's pods. Another workload in its
  manifest, such as a Job, is refused: no policy held what that called, and no bundle
  admitted it.
- The pods of a Knative `Configuration` or `Revision` are read as a Knative Service's
  are.

**Upgrade.** Run `cluster k8s` again. Where it refuses a rule of your manifest,
declare what the rule admits: a connection to another bundle, or to a Service
cloister does not place (`kubernetesService`), such as a mesh's control plane, and
`outside = "any"` for a host outside the cluster. Where it refuses a workload beside a
Knative Service, make that a bundle of its own, placed `kubernetes`, with its own
manifest.
