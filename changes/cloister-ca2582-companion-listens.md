### 2026-12 — A companion Worker listens on this machine's loopback, whatever its config says

- `cloister run` tells each companion Worker it starts to listen at
  `127.0.0.1`, and so does `task cluster:dev` each Worker it runs. The Worker's
  debugger is told too, where its wrangler takes the flag (4.61.0 and later).
  Until now the `[dev]` of the Worker's own config decided, which another
  repository keeps.
- One whose config named no address listened at `localhost`, which may be `::1`
  as well. A client that asked for one at `[::1]` asks at `127.0.0.1`.

  ([ADR-0078 §5](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md),
  amended again 2026-12-26.)
