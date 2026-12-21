### 2026-12 — The layers rail lists code as the other rails do

- `lint:layers` listed the tree with its own `git ls-files` and called a file
  code by a pattern of five endings, so a script ending `.cjs`, `.mts`,
  `.cts`, `.jsx` or `.tsx` had no layer and none of its imports was read. It
  now lists the tree through `lint/lib/tracked-files.mjs`, and its code is
  every script `lint/lib/scripts.mjs` reads, every Rust file and every
  Cap'n Proto schema, less a test's files and declaration files, which
  TypeScript names whatever their ending (`ts.isDeclarationFileName`). An
  import of a missing script of any of those endings names no tracked file.
- Which files are a test's is one rule, `isTestFile`
  (`lint/lib/tracked-files.mjs`): a file beneath a directory named `test`,
  `tests` or `__tests__`, where the test runners here read their tests, or
  one named `<name>.test.<ending>`. The vault's `__tests__` is one of them
  now. The rail's rule that a `vendor/` directory holds no code is gone, and
  this tree has no such directory: vendored code has a layer, `vendored`, as
  `manifest/_traits.capnp` does.
- `trackedFiles` and `trackedTextFiles` list the repository at the root they
  are given. They run git without the variables git names as local to a
  repository (`cli/lib/git-env.mjs`), which a hook, an alias and
  `git rebase --exec` set for their own repository. With one of them set, a
  rail's test read that repository in place of its fixture.
