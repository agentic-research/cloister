### 2027-01 — A value in a Kubernetes manifest is read as the cluster is given it (`cloister-ca2582`)

A `kubernetes_manifest` may write a value in another type than Kubernetes
takes, and its provider gives the cluster the right one: `value = 8080`
arrives as `"8080"`. `cloister inspect` took text alone. An argument that is a
number was left out of its list, so a draft had part of the command line, and
a check found that part the same as the workload's.

- The plan has the object as the provider gives it to the cluster, and a value
  is read from there
  ([ADR-0073](docs/adr/0073-resource-facts-are-imported-never-granted.md)).
  That is an argument, a variable's value, a label, a limit (`cpu = 1`) or a
  port (`"8080"`).
- A value that the plan does not show there is not read, and the report and
  the draft say so. Knative's default port no longer stands in for a port that
  is written as text.

**Upgrade.** Run the check again. A `cluster.toml` drafted before from such a
plan may lack an argument, and the check now says that the two differ. Add it,
or draft the file again.
