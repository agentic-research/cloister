### 2026-12 — A test makes a git repository through one fixture

- `lint/test/fixtures/repository.mjs` makes the git repository a rail test
  reads (`repository`), and runs git in it (`gitIn`). The tests of
  `lint:shell`, `lint:changelog-fragments`, `lint:layers`, `lint:rust-exits`,
  `lint:runtime-processes` and `lint:doc-links`, the tracked-text test, the
  checkout the trust rails' tests read, and the tests of `changelog:fold` and
  of the LLO vendoring each made their own, in their own way.
- The git it runs reads nothing of the machine: none of git's own variables,
  no global or system configuration, a fixed author, and a bounded run. Most
  of the tests' own ran git in the test's environment, where a hook's
  variables point git at the hook's repository, and the LLO vendoring test
  signed its stand-in release with the user's key where the user's
  configuration signs commits. `lint/test/repository-fixture.test.mjs` holds
  each, and fails on a fixture that reads git's variables or the user's
  configuration, or leaves the branch to git's default.
