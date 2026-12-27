### 2026-12 — a recipe runs the images its projects publish (`cloister-ca2582`)

The `agent-cluster`, `rosary-dev` and `oss-launch-minimal` recipes declare what
they run of mache, rosary and notme as inputs, as this repository's own cluster
does ([ADR-0026](docs/adr/0026-tool-composition-model.md)). Each ships a
`cluster.lock.toml` that pins the image each project publishes by digest, and
`task up` pulls the ones it does not find. The recipes named `mache:0.8.0`,
`rosary:0.2.0` and `notme:0.1.0`, which nobody publishes, so each had to be
built by hand before the cluster started.

- Each recipe's tools come from the projects' `server.json` files, in place of a
  backend declared by hand, and its gateway's declaration names them.
- mache is given a directory to work on: the one `CLOISTER_WORKSPACE` names, or
  the scaffold's own. It was given none.
- The gateway's own image, `cloister:0.1.0`, is published nowhere. Each recipe's
  README says how to build it.
- A recipe's inputs, and each bundle it shares with this repository's own
  cluster, are held to that cluster's (`gen/test/recipes.test.mjs`).
- The `compose-serves` CI job scaffolds each of the three, starts it from the
  images its lock pins and, where its gateway reaches a notme, calls its tools.

A cluster scaffolded before this keeps the images its `cluster.toml` names. To
move one, take the recipe's `[inputs]` and bundles as they are now, then run
`cloister cluster resolve` and `cloister cluster generate`.
