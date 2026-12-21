### 2026-12 — `task install-hooks` installs the hook where git runs it, from a worktree too

- The task linked each hook into `$(git rev-parse --git-dir)/hooks`. From a
  linked worktree that is the worktree's own directory under
  `.git/worktrees`, which git never reads, so the hook never ran. The task
  is now `dev/install-hooks.mjs`, and it installs into the directory
  `git rev-parse --git-path hooks` names: the one every worktree of the
  repository shares, or `core.hooksPath`.
- What it installs is a short script, not a link: it runs
  `dev/git-hooks/<name>` of the checkout git runs it in. A worktree runs its
  own branch's hook, and removing the worktree that ran the task breaks
  nothing, where a link into it would be left dangling and git would skip
  the hook without a word.
- A link already there, which is what the task installed before, is
  replaced without writing through it to the file it points to. Any other
  hook is left as it is, and the task fails and names it.
- `dev/test/install-hooks.test.mjs` pushes from a fixture's linked worktree
  and its main checkout to a bare repository, so git itself decides which
  hook runs.
