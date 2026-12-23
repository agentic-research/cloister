### 2026-12 — Each process a run starts on the host is given the environment the run states for it

- `cloister run` starts each process beside the harness with an environment
  of its own, and no other variable of the operator's environment
  ([`cli/lib/harness/environment.mjs`](cli/lib/harness/environment.mjs);
  [ADR-0042, amended 2026-12-23](docs/adr/0042-turnkey-harness-dev-run.md)).
  The harness shim is given its settings alone. `cloister-harness` is given
  the variables its policy keeps, as the operator's environment holds them,
  which it gives the harness. Each `wrangler dev`, the gateway's and each
  companion's, is given what every harness keeps, `XDG_CONFIG_HOME`,
  `SSL_CERT_FILE` and `SSL_CERT_DIR` when set, `TMPDIR`, `TMP` and `TEMP` in
  the run's directory, a dev registry of the run's own
  (`WRANGLER_REGISTRY_PATH`), and settings for no usage metrics, no error
  report, no `cf` fetch, no banner and no log file; the gateway's is also
  given the settings that it bind the files the run names.
- A run starts each `wrangler dev` with the wrangler installed for its
  directory, found as Node finds a package
  ([`cli/lib/dev/wrangler-bin.mjs`](cli/lib/dev/wrangler-bin.mjs)), run by its
  bin with the Node that runs cloister, so no package manager runs between
  them. A companion directory with no wrangler installed is reported
  `[not connected]` and not started, and a checkout with none refuses the
  launch, naming `cloister install`. `cloister dev serve` and the image's
  build ([`gen/emit-workerd-code.mjs`](gen/emit-workerd-code.mjs)) start the
  checkout's wrangler the same way.
- Where workerd finds the certificates it trusts is stated once, in
  [`cli/lib/cluster/trusted-certificates.mjs`](cli/lib/cluster/trusted-certificates.mjs),
  which `task serve:local` and each run's `wrangler dev` read.
  [`cli/test/harness/run-wrangler.test.mjs`](cli/test/harness/run-wrangler.test.mjs)
  starts the checkout's wrangler with a run's environment on a Worker of its
  own and reads what each workerd it starts holds.
