### 2026-12 — A gateway answers to its names

- **What to set:** a gateway reached by a public name, on Cloudflare or behind a
  tunnel or a proxy that keeps the client's `Host`, needs that name in the new
  setting `ALLOWED_HOSTS`: in `wrangler.toml`, or as an env row of
  `cloister-router` in `cluster.toml`. Until it is there, every request gets a
  404, and the gateway's log says which host was asked for. A gateway reached by
  `localhost` or by an IP address needs nothing
  ([GETTING-STARTED.md §10](GETTING-STARTED.md#10-hardening-for-prod)).
- The gateway answers a request that names it by one of its names: an IP
  address, `localhost`, the name its placement gives it, and each host
  `ALLOWED_HOSTS` holds. One that names another host gets the gateway's one 404
  before any route sees it. Each setting names whole hosts, never a pattern, and
  `*` alone names every host. A placement gives the gateway its name on the
  placement's network in `CLOISTER_NAMES`, so a connection declared into the
  gateway needs no second declaration
  ([ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md),
  [ADR-0075](docs/adr/0075-one-graph.md) §18, both amended 2026-12-26).
- A tenant's host is its tenant's at every path. A `tenantDispatch` row matched
  by host takes every request for that host, wherever its table stands among the
  routes, so its `/health` is the tenant's and not the router's. A row's host is
  one host: a pattern, or a host with an empty label, is refused where the
  cluster is generated.
- No tracked `wrangler.toml` gives `wrangler dev` a host to write into a
  request, and a check holds each to that.
