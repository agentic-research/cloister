### 2026-12 — ws 8.23.4 in the test toolchain (`cloister-ca2582`)

- The `ws` override in `pnpm-workspace.yaml` lifts every `ws` below 8.23.4 to
  8.23.4, for GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525, GHSA-rx28-c24h-x234 and
  GHSA-w7p6-25gg-jppr: a peer could exhaust or stop a program that uses `ws`.
  miniflare and jsdom reach it, both only in the tests and the local tools. The
  Worker runs on workerd's own WebSocket.
