### 2026-12 — One check starts the cluster from its images, and `task cluster:test` is gone

- `task cluster:test`, run by hand, built an image from a checkout each of
  notme, ley-line-open, mache and rosary, and asked each for its version, its
  health or its tools. Then it started this repository's cluster, which runs the
  images its lock pins and none of those four. `task smoke:compose-serves` starts
  that cluster on every pull request, calls a tool of each upstream it runs, and
  kills each container and starts it again.
- That check now asks a running cluster for the two answers only the other did:
  the MCP servers the gateway's registry lists, and notme's health, each to a
  caller with no lease. It asks a scaffold of each recipe it starts for them too,
  where the recipe declares the route (`dev/gateway-answers.mjs`).
- [The pod guide](docs/deployment/cluster-in-a-pod.md#verifying-your-deployment)
  says how to run it.
