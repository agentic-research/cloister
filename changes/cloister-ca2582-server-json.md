### 2026-12 — An input's ref names its server.json

- `github://<owner>/<repo>@<ref>`, and its `io.github.org/` sugar, name the
  repository's root `server.json`, as the authoring guide has it. They fetched
  the repository's tarball, which the resolver read as a `server.json` with no
  `_meta.art.cloister/v1` block ([ADR-0026](docs/adr/0026-tool-composition-model.md),
  amended 2026-12-23).
- Bytes an input's ref names that are not a JSON object written as UTF-8 are
  refused, naming the input, the file and which they are. They resolved to one
  backend claiming every tool, read as sessionless.
- The resolver reads the `server.json` once (`readServerJson`,
  `cli/lib/cluster/resolve-inputs.mjs`), and each reading of the tool's
  declaration reads the object it returns.
- ADR-0059's whole-repository pin of a source is a declaration of its own,
  not an input ([ADR-0059](docs/adr/0059-attested-ephemeral-run.md), amended
  2026-12-23).
