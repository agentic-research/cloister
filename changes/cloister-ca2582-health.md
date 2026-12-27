### 2026-12 — `/health` says that the gateway is up (`cloister-ca2582`)

- Its answer is `{"status":"ok","service":"cloister"}`. It also named three
  peers, by a list written in the code: notme as a service binding in every
  cluster, one with no notme too. A probe that reads `backends` from it finds
  none, and `/.well-known/mcp-registry` lists what the gateway serves.
- `SIGNET_URL` is gone from `wrangler.toml` and the gateway's config: nothing
  but that answer read it. A cluster whose gateway runs from an image runs
  `cloister cluster generate` again once the image is built anew.
