### 2026-12 — a backend names the companion its calls go through (`cloister-ca2582`)

A `udsForward` or `leylineNet` backend names its companion, as an `mcpProxy`
backend names its upstream: `companionBinding` is the service binding workerd
reaches it through, and `companionUrlBinding` the variable that holds its URL on
Cloudflare. Until now the gateway's code read `COMPANION`, and for `udsForward`
`COMPANION_URL`, whatever a cluster declared.

A backend that gives neither name is refused when its declaration is read, an
`mcpProxy` backend that names no upstream among them. A `cluster.toml` with a
`udsForward` or `leylineNet` backend, served by workerd, adds
`companionBinding`, the name of the gateway's env row for its companion.

This repository's cluster has no such backend, so it no longer declares
`notme-proxy`, which ends as soon as it starts.
[Its page](docs/tenants/notme-proxy-mcp.md) keeps the declaration, for a cluster
that needs one.

[ADR-0005](docs/adr/0005-internal-wire-leyline-net.md), amended 2026-12-27.
