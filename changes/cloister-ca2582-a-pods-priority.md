### 2027-01 — A bundle's pod takes no place that its cluster keeps for its own (`cloister-ca2582`)

A Kubernetes cluster has two priorities for its own pods,
`system-cluster-critical` and `system-node-critical`, and takes a pod of
either in any namespace. Where a node has no room for such a pod, others are
put off it.

- `cloister cluster k8s` refuses a manifest whose pods name either, for a
  bundle placed `kubernetes` or `knative`.
- In the directory of a bundle placed `kubernetes` it writes a ResourceQuota,
  `20-resourcequota.yaml`. By that the cluster refuses any other such pod in
  the bundle's namespace, whoever makes it. It counts no other pod, and a
  quota of your own holds beside it.

**Upgrade.** Run `cloister cluster k8s` again and apply what it writes. Where
it refuses a manifest, take `priorityClassName` out of it. If the bundle's
pods are to go before others', name a PriorityClass there that is applied
apart from these manifests. A pod of either priority that runs already goes on
until it is replaced.

[ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
§12, amended 2027-01-01.
