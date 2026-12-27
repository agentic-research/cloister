# `dev/`: things a contributor runs

Local launchers, smoke and integration tests, benchmarks, and the git hooks.

These files are repository plumbing.
They are not the installed product interface,
and normal `cloister` commands must not depend on them at runtime.
The first-party command lives under [`cli/`](../cli/) with its entry point at
[`bin/cloister.mjs`](../bin/cloister.mjs).

A task runs most of these files: search the Taskfiles for a file's path to
find its task. The comment at the top of a file no task names says what runs
it.

Tests for these files are in [`dev/test/`](test/).

## Where the rest is

A script lives in the directory named for what it is for:

| Directory | Holds |
|---|---|
| [`cli/`](../cli/) | The `cloister` command and its tests ([`cli/test/`](../cli/test/)) |
| [`lint/`](../lint/) | The rails `task lint` runs, and their tests |
| [`gen/`](../gen/) | Code generators and build steps, and their tests |
| `dev/` | This directory |

Nothing in `lint/`, `gen/` or `dev/` forwards to `cli/`. A file that only
re-exports product code is refused by `lint/test/gate-integrity.test.mjs`.
