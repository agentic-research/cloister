### 2026-12 — Each wrangler cloister starts reads the config it is named

- **Every `wrangler` cloister starts is named its config, with `--config`.**
  The gateway's, in a run, `cloister dev serve`, `task cluster:dev`, the
  image's build, `task build`, the smoke and the cold-start bench, reads the
  checkout's `wrangler.toml`; a run's companion Worker's, the config its
  directory holds. Named none, wrangler reads a config it finds in a
  directory above the one it runs in, and follows a redirect file a build
  writes (ADR-0042, amended 2026-12-24).
- **A run reports a companion directory that holds no wrangler config**, or
  one it cannot read, `[not connected]`, and does not start it; the run goes
  on. `task cluster:dev` skips notme's Worker the same way, naming its
  directory.
- ADR-0042 is amended and the threat model adds row P.6
  ([ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md)).
