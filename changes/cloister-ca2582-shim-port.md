### 2026-12 — `cloister run --shim-port` says where a run's shim listens

- `cloister run` takes `--shim-port <port>`, 8799 when it is not given. The
  guide and a run's own messages said that `HARNESS_SHIM_PORT` moves the shim,
  and `cloister run` never read it.
- A shim port that is cloister's own or a companion Worker's is refused with
  exit 2, and by `--dry-run` too.
- `dev/harness-dev.mjs` is removed. It started a run from variables of the
  environment, and no task used it any more. `cloister run` has a flag for each
  thing it read
  ([ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md), amended 2026-12-30).
