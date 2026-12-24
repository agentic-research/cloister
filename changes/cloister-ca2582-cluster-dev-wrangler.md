### 2026-12 — `task cluster:dev` runs each Worker with its own checkout's wrangler

- **The gateway's Worker and notme's run under the wrangler installed for each
  one's directory**, with the Node that runs the launcher, as `cloister run`
  and `cloister dev serve` start one: the release the checkout pins. The
  launcher ran the `wrangler` it found on `PATH`, so it needed one installed
  there.
- A Worker whose directory has no wrangler installed is skipped, and the plan
  says where to install one. `CLUSTER_DEV_BIN_<BUNDLE>` still names another
  program for a bundle.
- ADR-0042 is amended, and the threat model's row P.5 names the launcher
  ([ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md)).
