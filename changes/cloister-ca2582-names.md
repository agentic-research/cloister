### 2026-12 — a cluster's name is one compose takes (`cloister-ca2582`)

- Compose runs a cluster as the project of its `[metadata].name`. It changed a
  name it does not take without saying so, `My Shop` to `myshop`, and cloister
  looked for the cluster's containers under a name none had. A cluster's name is
  now lower-case letters, digits, hyphens and underscores, the first a letter or
  a digit, and any other is refused, by `cloister inspect --draft --name` too
  ([ADR-0078 §7](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
- Every bundle's name is a DNS label. It was held to that only where a
  connection touched the bundle, one of its ports was exposed, or it was placed
  `kubernetes` or `knative`.

**Upgrade.** Where a cluster's name is refused, give it the one compose ran it
under, which `docker compose ls --all` lists, and run `cloister cluster
generate`. The cluster keeps its state. So does a bundle you give another name,
since a state is declared by a name of its own.
