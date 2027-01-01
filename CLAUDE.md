# CLAUDE.md — project memory for Claude Code in this repo

Every session loads this file whole, so it holds what any change needs. What one
part of the tree needs is in a file of that part's own, which Claude Code loads
once a session works there. Read it before you change that part:

| Part | Its rules |
|---|---|
| The gateway's code, `src/`, and its routes | [`src/CLAUDE.md`](src/CLAUDE.md), [`src/routes/CLAUDE.md`](src/routes/CLAUDE.md) |
| Its tests, `test/` | [`test/CLAUDE.md`](test/CLAUDE.md) |
| The schemas, `manifest/`, and the types generated from them | [`manifest/CLAUDE.md`](manifest/CLAUDE.md) |
| The credential vault, `vault/` | [`vault/CLAUDE.md`](vault/CLAUDE.md) |
| The `cloister` command, `cli/`, and what it makes of a `cluster.toml` | [`cli/CLAUDE.md`](cli/CLAUDE.md), [`cli/lib/cluster/CLAUDE.md`](cli/lib/cluster/CLAUDE.md) |
| What `task lint` holds of each part | [`lint/README.md`](lint/README.md) |
| The ley-line-open pins | [`rs/README.md`](rs/README.md#pinning-ley-line-open) |

Each `CLAUDE.md` stays under 200 lines (`lint/test/claude-md.test.mjs`): a rule
goes in the file of the part it is about, and its reason in the ADR it names.

## What cloister is

A v8-isolate hypervisor running on workerd. The public face is MCP over
Streamable HTTP: JSON-RPC POST, the one method `/mcp` serves, since the gateway
sends no message a client did not ask for. Inside, a typed capnp manifest
declares routes and backends. The same TypeScript bundle runs on workerd,
serving the config its cluster directory renders (`gateway/config.capnp`), and
on Cloudflare Workers in production.

That is the workerd gateway: one driver plus the MCP features, and today the
home of most of core (ADR-0081). **Core** is what every deployment guarantees:
the declaration, authority, credentials, audit, confinement policy and content
addressing. **Drivers** run bundles: compose, microVM, kubernetes and Cloud Run
each place a process, and workerd runs Workers inside one (ADR-0089).
**Features** build on both.

`lint/layers.mjs` maps every source file to its layer: give a new file the right
one, and a new core file a reason. Imports point inward, and core stays under
ADR-0081's `core-budget`, a coarse ceiling and not a target. Core reads its
environment through `CoreEnv` (`src/core-env.ts`), which the workerd `Env`
extends: declare a new core need there, typed by the calls core makes, not by a
platform's binding.

If you're new, read [README.md](README.md),
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and then the ADRs in order: they
say *why*, and the docs *what*.

## Source-of-truth files

- **`cluster.toml`** — the declaration: bundles, inputs, routes, backends and
  the gateway's identity. Edit it, then run `task cluster:toml`, which writes
  `gateway/` (the gateway's declaration, `gateway.json`, and the workerd config
  its image serves, `config.capnp`, which embeds it; ADR-0090) and
  `cluster.compose.yaml`. The schemas are `manifest/cluster.capnp` and
  `manifest/cloister.capnp`: append-only fields, monotonically-increasing
  ordinals, never renumber (ADR-0004).
- **`config.capnp` + `wrangler.toml`** — the gateway's two deployment paths,
  workerd and Cloudflare. Each declares the bindings the gateway's code reads,
  and `lint:binding-parity` holds the two together (`cloister-9aeb3f`).
  `config.capnp` is a template, which `cloister cluster generate` renders for
  each cluster directory.
- **`docs/adr/`** — every architectural decision. An ADR's design status is its
  own frontmatter's, which `task adr:index` writes into
  [`docs/adr/INDEX.md`](docs/adr/INDEX.md): don't restate the list or a status
  anywhere, since it rots. Whether one has shipped is its tracking bead's and
  git's to say. Reserved numbers: 0032 (unused), 0037 (secure MCP ingress
  transports).

## Build & test

```sh
task lint            # the gate: tsc, the worker tests, every rail and their tests
task test            # workerd integration (real DOs, real SQLite)
task verify          # strict CI gate: lint + the companion stub smoke + the Rust audit
task cluster:toml cluster:ts  # after a cluster.toml edit; after an input's, `task cluster:resolve` first
task dev             # wrangler dev hot-reload on :8787
task build:local serve:local  # workerd serves gateway/config.capnp, each peer at its host port (no CF account)
task smoke           # end-to-end with leyline + cloister on private ports
```

`task lint` is the inner-loop gate. Run it before every commit. It needs Task
3.55.0 or newer, and an older Task refuses the Taskfile and says so.

**An invariant with no rail is a comment.** [`lint/README.md`](lint/README.md)
lists the rail that holds each rule this repository states of itself. When you
add a substrate rule, add its rail in the same change, with a test that runs
against the real tree, not just fixtures.

## Where code goes

There is no `scripts/` directory. A file lives in the directory named for what
it is for, with its tests in that directory's `test/`:

| Directory | Holds |
|---|---|
| `src/` (tests in `test/`) | The worker: router, routes, vault, trust state |
| `cli/` | The `cloister` command. The only one of these that ships. `cli/lib/<area>` is tested in `cli/test/<area>` (cluster, facts, harness, runtime, dev) |
| `lint/` | The rails `task lint` runs |
| `gen/` | Code generators and build steps |
| `dev/` | Local launchers, smoke tests, benchmarks, git hooks |

`cli/` never imports from `lint/`, `gen/` or `dev/` (`cli/test/` may). A
`*.test.mjs` anywhere outside the four `test/` directories (and
`cli/test/<area>/`) is never run, and the gate refuses one.

A directory's tasks live in its own `Taskfile.yml`, never in the root's, which
is an index: it wires `includes:` and owns the cross-cutting gates (`lint`,
`verify`, `ci`, `pre-push`). `rs:` and `recipes:` are namespaces, and every
other task keeps its name wherever it lives. No task lists `sources:` or
`generates:`, so each runs every time it is asked: a build's own tool decides
what it redoes, and a slow check is skipped by the tree stamp alone
(`dev/tree-stamp.mjs`).

## Commit conventions

Every commit references a bead, which the commit-msg hook holds (Golden Rule
11): `[cloister-abc123] type(scope): description`. The hook adds the prefix if
`.rsry-bead-id` exists at the repo root. Otherwise write it (no trailer stands
in for it): file a bead, or reference the one the work was discovered under.

**Name what you did, not what you were looking for.** This repo is public.
"Swept for <specific thing>, found none" advertises the concern to every reader;
"OSS PII sweep" says everything a maintainer needs. The same applies to bead
titles and comments, which ship in `.beads/beads.jsonl`. It is a habit for new
messages, not a reason to rewrite history, whose commits other repositories pin
and beads cite (`cloister-aa6a71`).

**A change's changelog entry is a file of its own**,
`changes/<bead-id>[-slug].md`, written as
[`changes/README.md`](changes/README.md) says. Don't edit `CHANGELOG.md`;
`task changelog:fold` writes it.

## Conventions of every part

- **Routes are declarative** — declared in `cluster.toml`'s `[[routes]]`,
  written into `gateway/gateway.json`, instantiated by
  `src/manifest/runtime.ts`. Don't hand-code one, and add no logic to
  `src/index.ts` or `src/cloudflare.ts`, the entries on workerd and on
  Cloudflare.
- **Backends are kind-typed**, by the `Backend.kind` union of
  `manifest/cluster.capnp`.
  [`docs/reference/backend-kinds.md`](docs/reference/backend-kinds.md) says when
  to use each. Adding a new kind requires a schema field, the type of each
  binding it names in `src/manifest/types.ts` and a runtime branch in
  `runtime.ts` (ADRs 0002, 0005, 0015).
- **A field list that mirrors a schema is a bug waiting to happen.** Read the
  list from what the schema generates, and declare a default once, in the
  schema.
- **The threat model is the contract** for the lease/attestation surface:
  [`docs/security/threat-model.md`](docs/security/threat-model.md). Adding a new
  seam (cert mint, bundle fetch, lease step, counter write, cross-DO handoff,
  disclosure endpoint, compute substrate) means extending the model first, and
  each row of its test contract cites what holds it (`lint:test-contract`).

## What NOT to add

- **Auth bypass.** ADR-0007's amendment of 2026-05-08 removed
  `INTERLACE_DEV_BYPASS`. The lease gate is off in dev mode with no authority,
  and nowhere else (ADR-0053). Dev workflow uses `notme` to mint short-lived dev
  certs against a real master.
- **Userspace WireGuard in cloister.** Workerd has no kernel access; apko runs
  unprivileged. Off-platform peers use CF Tunnel / WARP
  ([`off-platform-peers.md`](docs/deployment/off-platform-peers.md)).
- **A credential outside the vault.** A credential for an upstream is a secret
  the deployment gives the gateway, under the binding a vault service names
  (`credentialBinding`, ADR-0058, amended 2026-12-29), and the vault alone reads
  it. It is never a `[vars]` entry, a literal in `cluster.toml` or another
  bundle's variable.
- **New Rust.** Cloister keeps none (ADR-0084). When it needs LLO's Rust, it
  asks LLO for a surface that is not Rust, and `lint:rust-exits` refuses a new
  crate.
- **A permanent or structural exemption.** The host runs only the platform;
  every bundle is a guest, the gateway included (ADR-0080). A placement a bundle
  cannot use yet is an engineering effort: a `process` rationale says what the
  bundle needs that no guest placement gives it yet, and names the work that
  ends that, or it is refused.

## When to write an ADR

Draft a numbered ADR in `docs/adr/` before the implementation if you're about to
add a manifest schema field on `Gateway`, `Bundle`, `Backend` or `Route`, change
the wire format at any seam (public face, IPC, companion ↔ backend), touch the
trust boundary (auth, identity, vault scoping, attestation), pick a new
substrate target (host runtime, deployment shape), or make a decision someone
might want to reverse later. Write it for the careful reviewer in six months who
has forgotten everything and needs to understand why. The change that first
builds a proposed one marks it `Accepted`.

## Working in worktrees

`rsry dispatch` creates worktrees under `~/.rsry/worktrees/cloister/<bead-id>/`.
Run `pnpm install` in a new one before `task lint`. Git's hooks are the
repository's, shared by every worktree: `task install-hooks`, run in any
checkout, installs them for all, and each push runs the pushing checkout's own
`dev/git-hooks/pre-push`. That hook runs the gate with the pnpm `package.json`
pins, which any pnpm 10 or newer switches to by itself. If it fails before Task
starts, put a pnpm on `PATH` (`npm install -g pnpm`).
