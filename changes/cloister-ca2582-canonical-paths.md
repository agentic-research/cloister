### 2026-12 — A canonical path is written one way

- A canonical absolute path is the form realpath(3) returns: from `/`, with
  no empty, `.` or `..` segment, no trailing slash but the root's, and no NUL
  ([ADR-0051 §6](docs/adr/0051-uds-input-transport.md)). The check admitted
  `/run//x.sock` and `/run/x.sock/`, so a `uds` connection's `socketPath`
  could name a socket no companion dials as written. The paths
  `cloister runtime plan` takes are read by the same rule, so
  `--channel-dir`'s own trailing-slash check goes.
- A confinement/v1 §2 `fs.allow` path is a canonical prefix: a canonical
  absolute path, or one followed by a slash, the spelling the spec's
  canonical vector gives a directory. Inv 11 refuses an empty segment there.
- The host runtime reads a plan's paths by the same two rules, and
  `test/fixtures/canonical-paths.json` holds the CLI and the runtime to one
  table of paths.
