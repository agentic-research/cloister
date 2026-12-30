### 2026-12 — a scaffold's cluster has a name of its own (`cloister-ca2582`)

- `cloister init` names the cluster after its directory, or as the new `--name`
  says. It had left the recipe's name in every scaffold, so compose ran two
  scaffolds of one recipe as one cluster, with one state between them
  ([ADR-0078 §7](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
- `--force` keeps the name of the cluster that is there, since its state is kept
  under that name.
- The recipe `rosary-dev` was named `art-default`, as this repository's own
  cluster is. It is now `cloister-rosary-dev`.

**Upgrade.** A scaffold you have keeps its name and its state. Two you have of
one recipe are still one cluster until you give one of them another name in its
`cluster.toml`, and that one then starts with no state. If you run
`recipes/rosary-dev` where it is, take it down before you upgrade, with `cloister
cluster down --dir recipes/rosary-dev`. To keep its state, scaffold the recipe
with `--name art-default`.
