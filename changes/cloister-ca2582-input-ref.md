### 2026-12 — An input's ref is read by its grammar, and the `io.github.org/` form is retired

- Every reader of an input's ref reads it in one function (`readRef`,
  `cli/lib/cluster/resolve-inputs.mjs`): `cloister cluster resolve`,
  `cloister add`, a `from`, and the lockfile-drift rail, which had a reader of
  its own. A ref is a `file://`, `https://` or `github://` URL written as a
  URL parser writes it, with no username or password, and one the resolver
  would read another way is refused before anything is fetched, naming the
  form to write ([ADR-0026](docs/adr/0026-tool-composition-model.md), amended
  2026-12-23).
- `io.github.org/<owner>/<repo>@<ref>` is refused, naming the `github://` ref
  it stood for. A registry name is `io.github.<owner>/<name>`, as a
  `server.json`'s `name` writes it, and the resolver does not ask a registry
  yet. The `rosary-dev` recipe, the guides and ADR-0038 write the
  `github://` form.
- The `ref` field's description in the published cluster.toml schema says
  what a ref names: the input's `server.json`, as a file, https or github URL.
