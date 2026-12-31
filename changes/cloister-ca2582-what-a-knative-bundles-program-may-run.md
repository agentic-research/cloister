### 2026-12 — a Knative bundle's program is given no right to run pods beside its Service (`cloister-ca2582`)

- A Role in a Knative bundle's manifest gives its program no right to run a
  pod, by whatever kind of object runs one: a Pod, a Job, a Deployment or a
  Knative Configuration, for four. Nor does one let it add a container to a
  pod that runs. The bundle's namespace may hold what is no bundle's, so what
  `cloister cluster k8s` writes there holds its Service's pods alone
  ([ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
  §15). The command refuses such a right by name, as it refuses another
  workload in the manifest.
- The program of a bundle placed `kubernetes` may be given each of them. That
  bundle's policies and its Namespace hold every pod there.

**Upgrade.** Run `cloister cluster k8s` again. It names each such right. Take
it out of the Role, or, where the program is to run pods, place its bundle
`kubernetes`. The manifest holds a Deployment and a core Service then, as
`cloister cluster lower` writes them. Delete the Knative Service before you
apply that, since Knative keeps a core Service of the same name ([the
guide](docs/deployment/cluster-in-a-pod.md#kubernetes-and-knative) has the
command). A pod that the program made before runs until somebody deletes it.
