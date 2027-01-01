### 2027-01 — A variable is held to the secret that a plan or a state names (`cloister-ca2582`)

`cloister inspect --env` knew which secret a variable is read from only where
the configuration writes the secret's name out. Where the name comes from a
variable or another resource, in a module, in a `dynamic` block and in every
state, it said `unknown`. Now it reads the name where the plan or the state
shows it.

- Each variable is held to that secret, at its key or version. A name that is
  known only after apply is still `unknown`, and the finding says what it is
  taken from.
- A variable that is empty is found to be empty, however the configuration gives
  it, and in a state.
- A secret of the workload's own Google Cloud project is the same by its ID and
  by its full name, `projects/<project>/secrets/<id>`. A plan with one and a
  `cluster.toml` with the other were `contradicted`.
- A service of Cloud Run's first API version may give another project's secret a
  name of its own. Its variable is held to the secret that name stands for.
- A declared `PORT` is held to the port that Cloud Run serves the workload on.
- `inspect --draft` writes the name that each secret has in the plan, or in the
  state. A note says which of them another environment may name otherwise.

**Upgrade.** Some findings that were `unknown` are evidenced now, and some are
`contradicted`, where `cluster.toml` has another secret, version, text or port.
Where a secret goes by another name in one environment, a
`[[bundles.placements.secrets]]` row on the placement there says so. A
`cluster.toml` that names a secret by a first-version service's own name for it
names the secret itself: `projects/<project>/secrets/<id>`.

The decision is [ADR-0074](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)
§4, amended.
