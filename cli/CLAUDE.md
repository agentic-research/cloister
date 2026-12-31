# The `cloister` command: `cli/`

What a change to the command needs, beside the root's
[`CLAUDE.md`](../CLAUDE.md). What it reads of a cluster, and renders and starts
from it, has [a file of its own](lib/cluster/CLAUDE.md).
[`lint/README.md`](../lint/README.md) lists the rails that read [a cluster's
declaration](../lint/README.md#what-a-cluster-declares-and-renders) and [the
scripts](../lint/README.md#the-command-and-the-scripts).

## A command acts on the cluster directory it is asked of

That is `--dir`'s or else the current one (ADR-0026, amended twice 2026-12-27);
`cloister run`, which starts the checkout's gateway, reads the checkout's. It
finds that directory's two files through
`cli/lib/cluster/cluster-directory.mjs`, whose functions have no directory to
fall back on, and declares `--dir` in `cli/surface.mjs`. So a test that runs one
in its own process names the test's directory: with none named, it acts on this
checkout. `cli/test/cluster/cluster-directory.test.mjs` runs every such command,
and refuses a script of the CLI's that joins either file's name to a directory
itself.

## What starts a gateway asks first whether its files are current

An edit to `cluster.toml` reaches the gateway's files when
`cloister cluster generate` runs (ADR-0090 §4, amended 2026-12-31). So a
launcher, here or in `dev/`, asks before it makes or starts anything:
`gatewayDrift` where workerd serves `gateway/config.capnp`, and
`declarationDrift` where wrangler bundles `gateway/gateway.json`
(`cli/lib/cluster/generate.mjs`). It prints what it is told and exits 1. It
doesn't generate, which would rewrite the operator's `cluster.toml`.

A test that runs a launcher runs it over a copy, `clusterCopy`
(`cli/test/fixtures/cluster-copy.mjs`), or gives it the declaration: over this
checkout it would fail whenever `cluster.toml` was edited and not generated.

## Where the command's code ends

`cli/` never imports from `lint/`, `gen/` or `dev/` (`cli/test/` may), and it
writes each import as a literal: `cli/test/cli-boundary.test.mjs` reads every
script git tracks under `bin/` and `cli/`, whatever its ending, `cli/test/`
aside, with TypeScript's parser (`lint/lib/script-imports.mjs`), and refuses an
import whose specifier is computed, which no rail can follow, and a call that
starts Task by its name.

Code both sides need lives in `cli/` and the script imports it, as
`gen/fetch-schema-bridge.mjs` does `cli/lib/runtime/llo-release.mjs`. A file in
those three that only re-exports `cli/` code is refused
(`lint/test/gate-integrity.test.mjs`).

## What cloister sends LLO's execution provider is checked in one place

That is `callLloJson` (`cli/lib/runtime/llo-client.mjs`; ADR-0063 §1). Before it
connects, it checks the line it writes, read back, against the pinned artifact
(`src/generated/llo-execution-tools.json`), and it checks the reply against the
same artifact, with the validator ADR-0067's checks use
(`cli/lib/runtime/json-schema-subset.mjs`), which refuses a keyword it does not
implement. Build a request through `lloExecutionRequest`. No other module the
CLI runs connects to LLO's socket: `lint:runtime-processes` lists each that
imports a builtin that connects to a unix socket, with what it connects to
(`SOCKET_MODULES`).

## A declared skill's state is read in one place

That is `readSkills` (`cli/lib/harness/skills.mjs`; ADR-0061). A run,
`cloister run --dry-run` and `cloister skills` ask it, and take the directory
from the declared harness (`harnessStateDir`, `cli/lib/harness/targets.mjs`).
Which states refuse a run is stated once beside it (`skillRefusal`): ABSENT,
CHANGED and UNREADABLE, the state of a skill holding anything but directories
and files it can read. The dry run reads the declaration with the function a run
reads it with (`describeRun`), so it refuses what a run refuses of it. Don't
classify a skill, decide what a state refuses, or name a harness's directory,
anywhere else.

## Each directory in `recipes/` is a recipe `cloister init` lists

What a recipe is, `listRecipes` (`cli/commands/init.mjs`) alone says: a directory
with a `cluster.toml`, a `gateway/gateway.json` and a `cluster.compose.yaml`.
`gen/test/recipes.test.mjs` holds each directory in `recipes/` to it, and to a
README, but for `recipes/_shared/`, which holds what every scaffold ships. Don't
write a second check of what a recipe is: one that asked less than the command
let a recipe ship whose README gave a command that answered `unknown recipe`
(`cloister-449f82`). `task recipes:generate -- <name>` writes every file a
recipe's `cluster.toml` renders, and `recipes:check` fails `task lint` when one
does not match it.
