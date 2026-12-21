### 2026-12 — The kinship rail reads the runner's syntax, and mache's severity file where it is

- `lint:smell-rule-kinship` reads `dev/done-runner.mjs`'s reject guard and
  default severity from its syntax tree (`parseScript`,
  `lint/lib/scripts.mjs`), where it matched the file's text: a guard in a
  comment above the live one was read as the runner's, and a guard or default
  written across lines with a comment, or in parentheses, was not found. Each
  must be written once, and a guard that compares anything but a string after
  its `!== undefined` is a toolchain error.
- mache moved its severity vocabulary from `cmd/smell_rules.go` to
  `internal/smells/smell_rules.go`, so the rail reported the mache half
  UNKNOWN beside a mache checkout and said there was none. The record names
  the file where it is now, observed at mache `a1646e7`, and a checkout beside
  this one that lacks the file is named as one.
