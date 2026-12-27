### 2026-12 — A bundle given the workspace can write it on Linux (`cloister-ca2582`)

- `cloister cluster up` runs a bundle that declares `workspace` as the owner of
  the directory it is given, so mache and rosary read and write your checkout,
  and what they write there is yours. Before, each ran as its image's user, who
  on Linux may write only where every user may. `up` prints who it chose and why
  ([ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md) §3).
- On a rootless engine that is the container's root, who is you. On an engine in
  a virtual machine, as on macOS, nothing changes. Where no user of a container
  is the owner (`userns-remap`, or a rootless engine and someone else's
  directory), or the directory is root's, `up` starts nothing and says so until
  `CLOISTER_WORKSPACE_USER` names one.
- **Render again**: the compose file has a new line for each such bundle, so run
  `cloister cluster generate`. Compose run by hand runs each bundle as its
  image's user, as before, unless that variable is set.
