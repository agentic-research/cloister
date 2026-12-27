### 2026-12 — a command acts on the cluster it is asked of (`cloister-ca2582`)

`cloister add`, `cloister artifacts pull` and `cloister runtime plan` act on the
cluster in the directory they are run in, or in the one `--dir` names, as every
other command that takes a cluster directory does. `add` and `artifacts pull`
took no `--dir` and acted on the checkout the CLI runs from, and `runtime plan`
read that checkout when it was given none. So in a scaffold, `task pull` listed
the images of this repository's lock.

- A command asked of a directory that holds no `cluster.toml` ends with 2 and
  names the directory. `cluster resolve`, `lower`, `graph`, `k8s` and
  `up --env`, and `runtime import`, ended with 1.
- `cloister artifacts pull` in a cluster whose bundles all run local builds says
  that there is nothing to pull. It had asked for a lock that no resolve writes.
- `CLOISTER_CLUSTER_TOML` and `CLOISTER_LOCKFILE`, which no document named, are
  read no more. They won over a `--dir` that was given.
- What `artifacts pull` and `cluster resolve` print begins with the command's
  name, where it began with `pull-inputs:` and `resolve-inputs:`.

[ADR-0026](docs/adr/0026-tool-composition-model.md), amended twice 2026-12-27.
