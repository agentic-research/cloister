### 2027-01 — A bundle placed `kubernetes` keeps the state it declares (`cloister-ca2582`)

`cluster.toml` was refused where it placed a bundle that declares `state` on
Kubernetes. So a database in a container there had nowhere to keep its rows.
It may be placed there now:

```toml
[bundles.external]
image = "docker.io/library/postgres:17"
state = "orders"
```

- `cloister cluster lower` writes a claim (`PersistentVolumeClaim`) named
  `orders`, which the bundle's container has at `/data`. It asks for 1 GiB:
  write how much each environment needs.
- One pod at a time has the claim (`ReadWriteOncePod`), and the bundle's
  Deployment ends its pod before it starts the next one (`Recreate`). So no
  two processes write one store.
- `cloister cluster k8s` refuses a manifest that does not give its bundle the
  state it declares, or whose claim two pods may have, and prints what to
  write.
- A bundle that comes to declare a state is changed in place.

[The guide](docs/deployment/cluster-in-a-pod.md#a-bundles-state-on-kubernetes)
says what to know of such a claim, and how its volume is moved when its bundle
is renamed
([ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
§4, amended 2027-01-01). A bundle that declares a state is still refused on
`knative` and `cloudRun`.
