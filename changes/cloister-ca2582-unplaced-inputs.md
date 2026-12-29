### 2026-12 — A cluster is told which of its servers nothing starts (cloister-ca2582)

An input that runs in no bundle is started by no placement, and none gives the
gateway its address ([ADR-0075](docs/adr/0075-one-graph.md) §17). This
repository's cluster declares one, canonical-hours, so `cloister cluster up`
started every bundle, served none of its four tools, and said nothing of it.
`cloister init`, `cluster generate` and `cluster up` now name each such input
and say what would have it served: a bundle that runs it, and a connection to
that bundle. Nothing is refused. `cluster generate --check` says nothing new.
