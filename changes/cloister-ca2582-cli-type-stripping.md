### 2026-12 — The CLI imports its generated schemas as written, and Node strips their types

- The CLI loaded `src/generated/cluster.zod.ts` and `cli.zod.ts` through
  tsx, which starts esbuild's binary to strip a file's types whenever its
  cache under the temp directory does not hold them. Every Node
  `engines.node` admits strips a file's types by itself, with no flag and no
  warning, so both are imported as written, and the reverse export reads
  `src/generated/cluster.ts` the same way. `lint:runtime-processes` lists
  one module fewer.
- One load still goes through tsx: the function the gateway reads its
  declaration with. It is the gateway's source, which names the files it
  imports `.js`, and Node finds no such file. The tool schemas loaded beside
  it are generated, and no longer go through tsx.
- The Node tests run with tsx's loader, which reads all of TypeScript, so an
  import of a file Node does not load passed every one of them and failed
  for whoever ran the command. `cli/test/generated-typescript.test.mjs`
  starts a Node with no loader and imports each TypeScript file a CLI module
  imports. It lists the one Node does not load, with what ends that, refuses
  an import of tsx anywhere else in the CLI, and holds `engines.node` to the
  releases that strip types. `task test:cluster-toml` runs with no loader
  too.
- The one-file build carried a stub for tsx that nothing reached. The build
  now refuses an import of tsx and names the module that makes it.
