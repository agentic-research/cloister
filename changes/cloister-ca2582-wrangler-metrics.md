### 2026-12 — Wrangler sends no usage metrics for this project

- Only the image's build told Wrangler not to send usage metrics, by setting
  `WRANGLER_SEND_METRICS` for its own run. Every other run on
  `wrangler.toml` (`task dev`, `task cluster:dev` and the benches among them)
  sent them, and, where the user had recorded no choice, recorded in their
  own Wrangler config that it may. Every `wrangler.toml` this repository
  tracks now says `send_metrics = false`, the root's and each fixture's,
  since Wrangler takes a fixture's for its config when it runs beside it, as
  the non-dev proof harness has it do. The build sets no variable of its own,
  and `WRANGLER_SEND_METRICS`, where a shell sets it, still decides.
- `lint/test/wrangler-metrics.test.mjs` holds every tracked `wrangler.toml`
  to it. The build's test gives the build a home and a config directory of
  its own, so Wrangler writes its logs and its metrics state there, not in
  the user's, and checks that Wrangler recorded no permission to send
  metrics. Without the setting it records one, and tries to send them.
