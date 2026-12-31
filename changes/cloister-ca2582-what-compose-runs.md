### 2026-12 — compose runs the bundles placed `compose`, and no others (`cloister-ca2582`)

- A placement row of kind `compose` names env `compose`, the one environment a compose
  file is written for. Nothing ran a bundle placed `compose` for another, and such a row
  is now refused when `cluster.toml` is parsed
  ([ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §2, amended 2026-12-31).
- A bundle with `executionMode = "microvm"` and no placement row is a microVM in every
  environment. In a cluster with no placement row at all, compose ran it as a plain
  container.
- `cloister cluster up` names each bundle compose does not run, and why, as
  `cloister cluster up --env` does. It refuses a cluster with none for compose to run,
  where compose had answered `no service selected`.
- **Upgrade.** In a row of kind `compose` for another env, write `env = "compose"`, or take
  the row out where the bundle has one for that env. A microVM bundle that compose is to
  run as a container gets a row for env `compose` of kind `compose`, and one of kind
  `microvm` for each environment it is a microVM in. The next `cluster up` removes the
  container an earlier one made of a bundle compose no longer runs, and `cluster down`
  does where compose has none left to run.
