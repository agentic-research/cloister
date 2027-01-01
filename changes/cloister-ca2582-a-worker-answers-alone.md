### 2027-01 — A Worker that wrangler serves for cloister answers alone at its port (`cloister-ca2582`)

- `wrangler dev` serves a local explorer at a Worker's own port, beneath
  `/cdn-cgi/`: a page, and an API, that read and change the Worker's stores.
  Each `wrangler dev` that cloister starts is now told to serve none, so the
  gateway's port answers as the gateway alone. That covers the gateway and
  each companion of a `cloister run`, `cloister dev serve` and `task dev`,
  `task cluster:dev`, the cold-start bench and `task smoke`.
- **To use the explorer** with `task dev`, `cloister dev serve` or
  `task cluster:dev`, set `X_LOCAL_EXPLORER=true` in the shell. A run takes no
  such setting.
- [ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md) has the decision, and
  the threat model's row P.9 what holds it.
