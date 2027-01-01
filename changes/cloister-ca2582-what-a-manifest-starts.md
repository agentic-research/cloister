### 2027-01 — `cluster k8s` holds what a manifest starts its bundle with to `cluster.toml` (`cloister-ca2582`)

`cloister cluster lower` never overwrites a manifest. So an argument, a
variable or a limit that `cluster.toml` gained after a manifest was written
stayed out of it, and no command said so. `cloister cluster k8s` now refuses
such a manifest and names each difference:

```text
cloister cluster k8s: a workload is started with what its bundle declares, in every environment (ADR-0074 §4). These are not:
  bundle "orders" manifest orders.yaml: Deployment "orders" container "orders": its arguments differ
  bundle "orders" manifest orders.yaml: Deployment "orders" container "orders": the bundle's memory limit is "256Mi", and the workload states none
```

- It holds the image (by digest, whatever registry each names), the command
  and arguments, each variable, each limit, and whether the workload runs to
  completion. It makes the comparison that `cloister inspect --env` makes of a
  Terraform plan.
- What a manifest adds is not said: a variable, a limit or a container that
  its bundle does not declare.
- Where a manifest reads a secret, or holds an address, that `cluster.toml`
  has otherwise, the refusal prints what to write there: a
  `[[bundles.placements.secrets]]` row, or a token such as
  `${CLOISTER_CONNECTION_ADDR_<connection>}`.
- What a manifest does not show is a note, which `--fail-on unknown` refuses.
  So is a command, or arguments, that only the manifest states, since they
  take the place of the image's own.
- A manifest that keeps back what `needsRoot = true` asks for is taken. The
  command prints what it keeps back and the `securityContext` that gives it.
- A placement row's `name` and `container`, which `inspect` reads, now say
  here too which workload is the bundle, where a manifest runs several, and
  which of its containers. A Knative Service among several in one file is
  found by that `name`.

**Upgrade.** Run `cloister cluster k8s` again. For each manifest it names:

- Delete one that you have not edited, and run `cloister cluster lower` again.
  It is written with what `cluster.toml` declares now, by the digest that
  `cloister cluster resolve` last pinned.
- In one that you keep, write what the refusal names, or correct
  `cluster.toml`. A text that is to differ by environment, such as a log
  level, comes out of `cluster.toml`, and each manifest states its own.
- With `--fail-on unknown`, declare the command or arguments that only a
  manifest states, and give the placement row the `container` that is the
  bundle where its pod runs a sidecar.

What the command writes for a manifest that it takes is as before
([ADR-0074](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)
§4, amendment of 2027-01-01).
