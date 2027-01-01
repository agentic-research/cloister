### 2027-01 — One rule trims each recorded plan (`cloister-ca2582`)

The plans that the checker is tested on are trimmed by
`gen/trim-plan-fixture.mjs`. It did not follow a Kubernetes plan, so that one
was kept whole.

- What is kept is at a path that a mapping reads, or on the way to one
  ([ADR-0073](docs/adr/0073-resource-facts-are-imported-never-granted.md)). A
  Kubernetes plan is trimmed by this rule as any other, and `--whole` is gone.
  A state is taken too.
- A plan of `kubernetes_manifest` objects, and the state after it, were
  rendered with a cluster and are recorded beside the others.
