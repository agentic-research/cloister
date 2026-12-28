### 2026-12 — The default cluster's check asks what it started again (`cloister-ca2582`)

- `task smoke:compose-serves` kills each container and starts it again with
  `cloister cluster up`. It asked the gateway for its tools after each, and the
  gateway keeps what an upstream lists for a minute, so an upstream's answer
  could be from before it was killed. The gateway is killed last now, and what
  it lists then it has asked of every upstream since. A tool of each upstream is
  called after its own kill, as before.
