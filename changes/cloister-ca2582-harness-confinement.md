### 2026-12 — A confined run's identity commits to what its sandbox applies

- A confined `cloister run` writes one confinement/v1 manifest
  (`confinementManifest`, `cli/lib/harness/launch.mjs`): every path the run
  grants, as the kernel resolves it, read-only or read-write, and the shim's
  port as `network.connectLocal`. The run's identity commits to its digest,
  and `cloister-harness` (`tools/harness-sandbox`) verifies the digest, then
  compiles that manifest into the sandbox as ley-line-open's runtime compiles
  one. It refuses a dimension it does not apply, and a path the kernel
  resolves to another, and runs nothing
  ([ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md), amended 2026-12-22).
- The digest names the repositories a run is given and its scratch
  directory, so each run commits to its own.
- The agent may dial the shim's port and may not listen on it. Every other
  port is denied.
- A grant that is, holds or lies inside a directory that holds the
  operator's credentials (`~/.ssh`, `~/.aws`, `~/.config/gcloud`) refuses the
  run, as one that reaches the checkout serving it does, and
  `cloister run --dry-run` reports it in the same words.
- A `--no-sandbox` run writes no manifest, and its identity commits to none.
- The confinement goldens (`test/fixtures/golden/`) are the manifests a run
  writes, produced from the grants it gives.
