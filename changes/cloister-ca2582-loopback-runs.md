### 2026-12 — A gateway run on the operator's machine listens on its loopback

- `task serve:local` has workerd listen at `127.0.0.1:8787`, and `task
  image:run` publishes the container's port there, as the compose file does.
  Until now each listened at every address of the machine. The companion stub
  (`task companion:stub`) and the two ports `task cluster:test` publishes
  listen on loopback too.
- For a client on another machine, run a tunnel beside the gateway, or name an
  address: `task serve:local -- --socket-addr=mcp=<address>:8787` moves the
  gateway there for a run, and `task image:run -- -p 0.0.0.0:9787:8787`
  publishes it at another port too.
- `task cluster:test` no longer deletes `/tmp/cloister-uds` and
  `/tmp/cloister-integration-uds` when it ends. Nothing here makes either.

  ([ADR-0078 §5](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md),
  amended 2026-12-26.)
