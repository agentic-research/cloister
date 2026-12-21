### 2026-12 — One function clears the variables git names as local to a repository

- `cloister inspect` and the tree stamp each kept a function that dropped
  every `GIT_*` variable before running git, so that git, run under a hook
  in another repository's directory, finds that repository and not the
  hook's (cloister-10804d). The pre-push hook clears the variables git itself
  names as local to a repository (`git rev-parse --local-env-vars`), as
  githooks(5) advises. Both now clear that list through
  `cli/lib/git-env.mjs`, and keep git's other variables, an editor or an SSH
  command among them.
