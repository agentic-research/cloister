### 2026-12 — a recipe runs the images its projects publish (`cloister-ca2582`)

The `agent-cluster`, `rosary-dev` and `oss-launch-minimal` recipes declare mache,
rosary and notme as inputs, as this repository's own cluster does
([ADR-0026](docs/adr/0026-tool-composition-model.md)). Each ships a
`cluster.lock.toml` that pins the image each project publishes by digest, so in
a scaffold `task pull` fetches them. The recipes named `mache:0.8.0`,
`rosary:0.2.0` and `notme:0.1.0`, which nobody publishes, so each had to be
built by hand before the cluster started.

- The gateway of each recipe lists the tools the projects' `server.json` files
  name, and its declaration holds them.
- mache is given a directory to work on: the one `CLOISTER_WORKSPACE` names, or
  the scaffold's own. It was given none.
- The gateway's own image, `cloister:0.1.0`, is published nowhere. Each recipe's
  README says how to build it.
- A recipe's inputs are held to this repository's own
  (`gen/test/recipes.test.mjs`).
