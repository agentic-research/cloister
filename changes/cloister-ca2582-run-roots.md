### 2026-12 — A confined run's grants stay outside the trees that serve it

- `cloister run` and `cloister run --dry-run` refuse a `--repo` that is, lies
  inside or holds the checkout the run is served from, or a companion Worker's
  directory, with exit 2. Any other grant that reaches one, such as a system
  directory every confined run reads, refuses the run before it mints, and the
  dry run reports it. Paths are compared by device and inode with every link
  followed, so a link to a tree is the tree
  ([ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md), amended 2026-12-21).
- A run grants only the roots it is given. `task harness:dev` passes its
  arguments to `cloister run` and names no root itself, and
  `dev/harness-dev.mjs` no longer takes the directory it was started in.
- The agent's `TMPDIR` is a directory of the run's own beneath the system's
  temporary directory, readable by its user alone, made when the agent starts
  and removed once it has ended. It replaces `.harness-scratch` in the
  checkout. `cloister run --dry-run` names it.
- A harness executable whose path cannot be resolved is refused before
  anything is minted.
