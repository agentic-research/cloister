### 2026-12 — A lock is held to the cluster.toml it was written for

- A command that reads a `cluster.toml` and its `cluster.lock.toml` refuses a
  lock that another `cluster.toml` resolves to, and names each difference and
  the command that writes the right one: `cluster generate`, `cluster up`,
  `cluster lower`, `cluster k8s --locked`, `inspect`, `runtime plan`,
  `runtime import --bundle` and `artifacts pull`. Before this, an input edited
  and not resolved again was rendered from its old rows, with exit 0 and no
  word. An input that was removed kept its backends in the gateway's
  declaration, one at a new ref ran the image of the ref before, and one under
  a new `serviceBinding` had backends that named the old one
  ([ADR-0026](docs/adr/0026-tool-composition-model.md), amended 2026-12-27).
- A `cluster.toml` that declares an input and has no lock is refused the same
  way. After an input is added, edited or removed, run
  `cloister cluster resolve`, then `cloister cluster generate`.
- The `rosary-dev` recipe reads ley-line-open's `server.json` at the release
  this repository pins, and ships the lock. Its input had followed `main`, and
  could no longer be resolved. `cloister init` copies a recipe's lock with the
  recipe, and writes nothing over a directory that holds the lock of another
  `cluster.toml` when the recipe ships none.
- `lint:upstream-pins` and `task llo:bump` read and move the ley-line-open input
  of every `cluster.toml` git tracks. `lint:lockfile-drift` is gone: it compared
  one input's local file, which no tracked `cluster.toml` may name.
