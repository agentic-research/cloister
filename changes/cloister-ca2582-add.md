### 2026-12 — `cloister add` writes nothing unless every input resolves, and names an input only by what its ref names

- `cloister add` resolves every input `cluster.toml` would declare with the
  new one, and reads back the lock that would record them, before it writes
  either file. An input that does not resolve, or a lock no command could
  read, leaves `cluster.toml` and `cluster.lock.toml` as they were, as a
  failed `cloister cluster resolve` leaves the lock. It wrote `cluster.toml`
  first, so a ref that did not resolve was left declared.
- A ref the resolver's reader refuses (`readRef`) is a usage error, refused
  before anything is read or fetched.
- `--name` defaults to the repository's name for a github ref to a
  repository's root `server.json`, and is required for any other ref. The
  name was guessed from the file's name, cutting off what looked like
  extensions, though every `server.json` is named `server.json`. An empty
  `--name` is refused.
- The server.json guide says what `cloister add` writes and when, and what a
  `from` meets in `task lint`
  ([`docs/integration/authoring-server-json.md`](docs/integration/authoring-server-json.md)).
