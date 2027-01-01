### 2027-01 — A name with the root's dot is read with the port after it (`cloister-ca2582`)

A program in a pod may dial a Service by its whole name with a dot at the end,
`http://orders.shop.svc.cluster.local.:8080`, after which a lookup adds
nothing to the name. `cluster k8s` read such an address at the port its scheme
implies, here 80, and not at the one after the dot. So it refused a manifest
that dials the declared port by that name, and took one that dials another.

- The port is read after the dot
  ([ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §2).
- `inspect` takes that name for an address of a Kubernetes Service, where it
  had said `unknown`. It takes it for none of a Knative Service: Knative's
  ingress answered a request that stated such a name 404
  ([ADR-0073](docs/adr/0073-resource-facts-are-imported-never-granted.md)).
- Where a refusal says how `cluster.toml` names an address that a manifest
  holds, one after `ws://` is named by its host and port. It had been named by
  the connection's URL, which is an `http://` one.
- A long value is read once. One of 100 KB took about 20 seconds.

**Upgrade.** Run `cluster k8s` again. Where it refuses an address that it took
before, the program dials another port than the connection reaches: correct
the port, or declare a connection to it.
