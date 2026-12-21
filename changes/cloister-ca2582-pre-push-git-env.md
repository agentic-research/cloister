### 2026-12 — The pre-push hook clears git's repository variables before it runs the gate

- Git exports the variables that locate a repository to a hook: run from a
  worktree, `GIT_DIR` names the worktree's directory. With one set, the
  working directory no longer chooses the repository, so a test that ran
  `git init` and `git add` in a fixture of its own, as `lint:layers` and
  `lint:rust-exits` tests do, wrote the pushed worktree's index instead: the
  fixture's files staged in, every tracked file staged as deleted.
  `cloister-10804d` fixed one such test. The hook now clears every variable
  `git rev-parse --local-env-vars` names before it runs `task pre-push`, as
  githooks(5) advises a hook that runs git in another repository, so git run
  anywhere in the gate finds its repository from its working directory.
- `dev/test/git-hooks.test.mjs` runs the hook with what git exports, a
  stand-in pnpm and a stand-in Task that runs `git init` and `git add` in a
  fixture, and checks the checkout's index is left as it was.
