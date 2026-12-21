### 2026-12 — tsx leaves the repository: the Node tests and the Taskfiles' scripts run TypeScript with Node alone

- The Node test run starts `node --test` with no loader, as the CLI runs.
  The tests that started tsx's loader for a script of their own start plain
  Node, which strips the TypeScript the script imports.
- The Taskfiles run their scripts with `node`, and `NODE_TSX` is gone, as
  are the loader in `dev/verify-go.sh` and the mutation probe, and
  `lint/bundle-isolation.mjs`'s note that it needs one.
- tsx leaves `package.json` and the lockfile, and the test run no longer
  links tsx's cache into its temp directory.
- The gate runs each Node test once. `test:cluster-toml`, `test:harness-shim`
  and `test:artifacts` ran files `test:node` runs: the first ran its file with
  no loader while the rest ran under tsx, and the other two ran theirs under
  tsx a second time. The tasks stay, to run one suite.
- `cli/test/generated-typescript.test.mjs` no longer looks for an import of
  tsx, which nothing installs.
