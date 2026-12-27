### 2026-12 — a port served on loopback alone is presented by its placement (`cloister-ca2582`)

Some programs serve on loopback alone, whatever address they are told, and mache
is one. The port says so now, with `loopbackOnly = true` on its
`[[bundles.ports]]` row, and each placement presents it to the bundle's peers.
Under compose that is a relay: one more container, which runs the gateway's image
and hands each request to the program.

mache ran inside the gateway's network namespace under compose, so that the
gateway could reach it, and no connection of the cluster was held for that
reason. Each bundle has a namespace of its own now. The gateway's connections to
mache, rosary and notme-identity are each held by a network of their two ends,
and `cloister cluster graph` says so.

- `sharesNetworkOf` on a placement is retired. A cluster that sets it is refused,
  and told what to write instead. One scaffolded from `agent-cluster`,
  `oss-launch-minimal` or `rosary-dev` takes mache's port and placement rows from
  the recipe's `cluster.toml` as it is now, then runs `cloister cluster generate`.
- The gateway's image holds the relay's config, so build it again
  (`task image:load`) before the cluster is started.
- `cloister cluster up` starts a bundle's container again when its relay has been
  started since, because the two share a network namespace, which ends with the
  relay.

[ADR-0091](docs/adr/0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md).
