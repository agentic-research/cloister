### 2026-12 — the default cluster runs from the images it pins (`cloister-ca2582`)

The gateway reaches rosary over the transport rosary serves MCP on: `rsry serve
--transport http`, on port 8383. The command `cluster.toml` gave it before serves
capnp on a unix socket, so the gateway listed none of rosary's 41 tools, in this
repository's cluster and in the `agent-cluster` and `rosary-dev` recipes. A
cluster scaffolded from either takes rosary's new bundle and connection from the
recipe's `cluster.toml`.

rosary is given the workspace at `/work`, so its bead tools take
`{"repo_path": "/work"}`. [Its page](docs/tenants/rosary-mcp.md) says how to give
it a configuration.

A new CI job, `compose-serves`, starts this repository's cluster from the images
it pins, and holds that its gateway lists every tool the cluster declares of
them. `task smoke:compose-serves` runs it by hand, on this checkout's cluster or
on a recipe, and `task image:tools` installs what builds the gateway's image.

Under compose the edge from the gateway to rosary was held by the socket's
directory. It is a network now, which mache is on too while it shares the
gateway's, so `cloister cluster graph` says `none` of it.

[ADR-0075 §19](docs/adr/0075-one-graph.md), and
[ADR-0033](docs/adr/0033-bd-substrate-binding.md), Amendment 4.
