### 2026-12 — The CLI writes each import as a literal, and the boundary test reads them with the parser

- `cli/test/cli-boundary.test.mjs` holds that what ships, `cli/` and `bin/`,
  imports nothing from `lint/`, `gen/`, `dev/` or `tools/`. It found imports
  with a pattern over the text, and two modules imported
  `gen/fetch-schema-bridge.mjs` by a path they computed from the checkout,
  which the pattern did not read as an import of `gen/`:
  `cloister runtime install`, for LLO's microVM worker, and `cloister dev wasm`,
  for the Worker's wasm module. The test now reads a module's imports with
  TypeScript's parser (`lint/lib/script-imports.mjs`, which
  `lint:runtime-processes` reads through too). It refuses an import whose
  specifier is computed, and an import of `node:module`, `node:vm` or
  `node:worker_threads`, each of which loads or runs code a value names.
- The fetch of an LLO release asset by its pinned digest is the CLI's now,
  `cli/lib/runtime/llo-release.mjs`, and both commands import it as written.
  A call names its checkout: the pins it reads and the cache it writes are
  that checkout's. `gen/fetch-schema-bridge.mjs` stays the script the
  repository's tasks and CI run, and imports it. The one-file build carries
  the fetch, where it used to reach into a checkout for the script. A
  written import is one `lint:harness-types` follows too, so the fetch is
  type-checked now, and the Node surface it uses is declared in
  `cli/lib/harness/node-shims.d.ts`.
- `task cluster:toml:export` is removed, with the script entry of
  `cli/lib/cluster/cluster-to-toml.mjs` behind it, which loaded a
  `cluster.ts` by a path it computed. It turned a hand-edited `cluster.ts`
  back into `cluster.toml`, and `cluster.ts` is generated from `cluster.toml`
  and held to it, so there was none to export from
  ([ADR-0025](docs/adr/0025-bidi-toml-pipeline.md), amended 2026-12-19).
  `clusterToToml`, the function `cloister cluster generate` writes canonical
  TOML with, is unchanged, and the roundtrip test still goes through a
  rendered `cluster.ts`.
