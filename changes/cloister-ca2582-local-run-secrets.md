### 2026-12 — A run on this host reads a secret from the variable compose reads

- **`task serve:local` and compose read one variable**
  ([ADR-0074](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)
  §4, amendment of 2026-12-19). `task serve:local` gave workerd a secret from
  the shell's variable of the env row's name, and compose reads the variable
  the secret names, or the one a `[[bundles.placements.secrets]]` row gives
  it. A row `KEY` that reads the secret `GATEWAY_KEY` was read from two
  variables. With the variable unset the gateway started without a key it
  declares, where compose refuses to start. One function now names the
  variable (`secretVariables`, `cli/lib/cluster/compose-placement.mjs`), the
  emitter and the run both read it, and the run stops while a variable is
  unset or empty, naming each in the line the compose file's header gives it.
  It reads the shell alone: the `.env` file beside the compose file is
  compose's own.
- **`task cluster:dev` stops at a secret row compose refuses**, with the
  refusal `cloister cluster generate` gives. It set a row that reads a secret
  to no value: the plan printed `NAME=undefined` and the bundle was started
  without it. The launcher gives no secret and reads none. It runs the
  gateway's host through `wrangler dev`, which reads one from `.dev.vars`,
  and the plan names each such row with the variable compose reads. Which
  bundle `wrangler dev` runs is the one that runs the gateway's Worker,
  whatever it is named.
- The launcher had no test. `dev/test/cluster-dev.test.mjs` starts it, on a
  fixture and on this repository's cluster.
