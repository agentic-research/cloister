### 2027-01 — a running gateway follows an edit of its routes (`cloister-ca2582`)

The gateway reads `gateway/` once, as it starts, and compose does not compare
the files that a container mounts. So after a route was edited in
`cluster.toml` and generated, `cloister cluster up` left the gateway running,
and it went on serving what it had read.

`cluster up` now records what the gateway serves in a label of its container.
Compose makes the container anew once that has changed, and `up` says so. An
edit that changes nothing the gateway serves leaves it running.

**Upgrade.** Nothing to do. The first `cloister cluster up` makes the
gateway's container anew once, since nothing says what an older one read.

The decision is
[ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)
§4, amended 2027-01-01.
