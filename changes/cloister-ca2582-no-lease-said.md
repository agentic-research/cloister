### 2026-12 — cloister says when a cluster's gateway will refuse every call

- A gateway checks a lease under its authority's public key, and refuses every
  request that needs one until `cluster.toml` gives it that key. A new cluster
  has none yet: its notme makes the key when it first runs. `cloister init`,
  `cloister cluster generate` and `cloister cluster up` say so now, with what
  is missing and where the guide says how to give it. Before, the first sign
  was a 503 from `/mcp`.
- Nothing is refused that was not before. A key that is no Ed25519 public key
  is named by what is wrong with it.
