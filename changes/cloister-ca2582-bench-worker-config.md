### 2026-12 — The benches run against the Worker the tests run against

- `vitest.bench.config.ts` kept its own copy of the test config's worker
  config, and the copy fell behind. It named `src/index.ts` and
  `wrangler.toml`, where the tests run `src/cloudflare.ts` on
  `test/wrangler.vitest.toml`, which keeps an operator's `.dev.vars` out of
  the test Worker. It stubbed only `NOTME`, so the Workers runtime refused
  to start the bench Worker (`NOTME_JWT` names a service the bench defined
  nowhere), and no bench ran. The bench config now takes the worker config
  `vitest.config.ts` exports.
- The dispatch bench gave its route an env with no authority, which turned
  the lease gate off before ADR-0053. Such an env enforces and fails closed,
  so the bench stopped at its warmup with a 503. It now sets
  `CLOISTER_MODE=dev`, the one way the gate is off, as the test suite does.
- `test/README.md` and `docs/perf/README.md` list `task bench:registry`.
