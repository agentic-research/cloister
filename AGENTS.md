# AGENTS.md — agent dispatch + persona guide for cloister

This file is loaded when an agent is dispatched to work on a cloister
bead. It complements [CLAUDE.md](CLAUDE.md) (which is the project memory
for any Claude session); this file is specifically about working
*through the rsry bead pipeline*.

## Personas relevant to cloister

| Agent | When dispatched |
|---|---|
| `dev-agent` | Default for `feature` and `task` issue types. Implements; commits; comments. |
| `scoping-agent` | Reads the bead description first; if scope is unclear, narrows or splits before implementing. Best for beads that touch >2 files or cross subsystem boundaries. |
| `architect-agent` | Owns `design` issue type. Drafts ADRs, decomposes them into implementation beads, files dependency edges. Does not implement. |
| `staging-agent` | Owns `review` issue type. Adversarial reviewer. Does not modify code; files findings as comments or sub-beads. |
| `pm-agent` | Strategic / cross-repo. Surfaces overlap, abandoned experiments, scope creep. Read-only by default. |
| `janitor-agent` | Cleanup. Dead-session detection, worktree garbage, stale branch sweep. Cluster-level concerns. |

The bead's `owner` field assigns the agent. `rsry_bead_create` infers
from `issue_type` if `owner` is omitted.

## Active decade

`interlace-substrate` is the current workstream. Its threads are rosary's to
list, with what is open in each: `rsry_thread_list --decade interlace-substrate`.
What each is for, and its ADRs up to 0055, the last one sorted by thread:

| Thread | Purpose | ADRs |
|---|---|---|
| `adrs` | Decision documents | 0008, 0009, 0011, 0012, 0015–0017, 0023, 0025–0031, 0033–0036, 0038, 0040, 0041, 0043, 0045, 0048, 0051, 0052, 0054, 0055 |
| `identity-lease` | notme's lease minter, the wasm certificate verifier, the lease middleware | 0007, 0053 |
| `discovery` | `.well-known/interlace/` and the capabilities surface | 0007 |
| `attestation` | `peer_attestations` in **TrustStore** (ADR-0012), written across objects by ADR-0003's content-addressed handoff | 0007 |
| `deployment` | The off-platform story over CF Tunnel / WARP, and the cluster in a pod | |
| `oss-prep` | CLAUDE.md, AGENTS.md, the CI workflows, and the README and ARCHITECTURE kept to the code | |
| `vault` | The credential vault, `vault/` | 0010, 0013, 0014, 0018, 0019, 0021, 0039, 0042, 0047 |
| `credential-isolation` | The `cloister/credential-isolation/v1` capability | 0024 |
| `adversarial` | The red-team rotation, [`docs/security/adversarial-cycles/`](docs/security/adversarial-cycles/) | 0020 |

ADRs 0044, 0046, 0049 and 0050 are in another decade's thread,
`harness-substrate/compute-substrate`. The `mcp-spec-alignment` thread holds the
work on cloister as an MCP proxy server, whose draft SEP is in
[`docs/mcp-seps/`](docs/mcp-seps/).

## Start your map here

If you're a fresh agent, read these first:

- **TrustStore is a separate DO** from BeadStore. Singleton per cluster
  at `idFromName("cluster")`; hypervisor-layer per ADR-0011's three-
  criterion test. Bead state stays in BeadStore (per-repo). See ADR-0012.
- **Cross-DO writes use content-addressed handoff** (ADR-0003 phase 1).
  Workerd ACID is per-DO; `bead_create → BlobStore → BeadStore →
  TrustStore` walks several steps, and each can be made again with one
  result. BeadStore holds a bead back, with the attestation it is owed, until
  TrustStore has that, and its alarm takes up one left so, so recovery is
  well-defined wherever the process ends (ADR-0012, amended twice
  2026-12-26). The bolded ADR-0007:154 "same SQL transaction"
  rule is replaced by this multi-step but recoverable pattern.
- **Lease middleware substrate is real and wired**. `verifyAndUpsertLease`
  runs the full pipeline (header parse → wasm32 cert verify → claims
  required → epoch + window → Web Crypto Ed25519 sig → scope →
  TrustStore RPC). Wired into `McpEdgeRoute.handlePost` per
  `cloister-b89fdb` (closed). Always enforced, but in dev mode with no
  authority (`CLOISTER_MODE=dev`, and neither `DEV_CA_MASTER` nor
  `INTERLACE_ROOT_PUBKEY`), and with no authority in any other mode every
  call is refused (ADR-0053). The deployment's bindings decide it, NOT the
  request.
- **CredentialVault is wired** as a hypervisor-tier DO (`env.VAULT_STORE`), one
  object for each vault a route names (ADR-0021), per ADR-0013 (slice-grant
  enforcement via V8 isolate + service-binding-as-syscall). A service's
  credential is the binding its declaration names, a secret of the deployment's
  (ADR-0058). One stored for a caller is sealed (envelope encryption), and
  nothing in the gateway stores one yet. Each is held to its list of callers
  (`allowedSubs` globs), and the object makes the request to the upstream
  itself, so no caller is given a credential. Library lifted from notme/vault
  (cloister-9ad9eb); DO wrapper at `src/vault-store.ts`.
  Open: a bundle that proves who it is to the vault with a token of its own
  (ADR-0047, `cloister-2b98c0`).
- **`leyline-sign` lives upstream in LLO** at `rs/ll-open/sign/` as of
  2026-07-09 (bead ley-line-open-7226e3 / LLO PR #160; cloister-side
  deletion `cloister-8f4d3f`). Cloister builds the key helper from it,
  through a git dep pinned by SHA in `rs/crates/cas/Cargo.toml`; the
  Worker's `leyline_sign.wasm` is LLO's release asset, pinned by digest
  in `schema-bridge.lock.json` (`cloister dev wasm`). Historical: the
  crate was lifted from agentic-research/ley-line 2026-05-08/09 as
  `rs/crates/sign/`, then reconsolidated back upstream once ll-open's
  `leyline-sign` proved the canonical home per ADR-0035.
- **Threat model is the contract** for completing the lease/attestation
  arc. See `docs/security/threat-model.md` (math-friend authored,
  `cloister-bd32b1`).

## Bead lifecycle on cloister

1. **Pick up** — `rsry_bead_search` first, `rsry_dispatch` once you've
   confirmed scope.
2. **Implement** in the worktree at `~/.rsry/worktrees/cloister/<bead-id>/`.
   Run `pnpm install` first (see CLAUDE.md "Working in worktrees").
3. **Test** with `task lint` (always) and `task verify` (for substrate
   changes — wire codec edits, schema changes, etc.). Any new cross-DO
   state-mutating sequence requires a fault-injection test per the
   §13.4 audit pattern (`test/security/cross-do-recovery.test.ts`).
4. **Record** the change in a file of its own, `changes/<bead-id>.md`
   (see [`changes/README.md`](changes/README.md)). Don't edit
   `CHANGELOG.md`: two beads that each add a file share no file, where
   every bead's entry at the top of one file conflicted.
5. **Commit** with `[<bead-id>] type(scope): description`. The
   commit-msg hook auto-injects the prefix when `.rsry-bead-id` exists.
6. **Comment** the bead via `rsry_bead_comment` with the commit hash +
   what you did + what you couldn't.
7. **Don't close.** The reconciler verifies and closes — agents leave
   the bead open with a "ready for verify" comment.

## File-overlap rules

`rsry` serializes dispatch when two beads share files. Set `files` and
`test_files` accurately on bead creation — wrong scope = false-negative
overlap = agents collide.

Conventions in this repo:

- `cluster.toml` is shared by every backend bead: routes and backends
  are declared there, and `cloister cluster generate` writes
  `gateway/gateway.json` from it (ADR-0090). Mark both on any bead
  that adds or edits a route.
- `manifest/cluster.capnp`, and each file `task schemas` writes from it,
  is shared by every schema-touching bead.
- `src/manifest/runtime.ts` is shared by route-kind beads.
- `wrangler.toml` and `config.capnp` always travel together (per
  CLAUDE.md "Source-of-truth files").

### Parallel direct-dispatch (Agent tool, bypassing rsry)

When a session agent dispatches sub-agents directly via the `Agent`
tool (not via `rsry_dispatch`), rsry's overlap-serialization engine
**does not apply**. Two sub-agents launched into the same working
checkout can — and have — collided when both touch shared manifest /
schema / type files. Symptom: one agent's `git commit` resets the
other's unstaged working-tree edits; the second agent has to re-apply.

**Rule**: before launching two `Agent` tool calls in parallel, compare
their bead `files` lists. If they intersect on any file in the
"shared by every X bead" conventions above (`cluster.toml` and
`gateway/gateway.json`, `manifest/cluster.capnp`, `src/manifest/runtime.ts`,
`wrangler.toml`/`config.capnp`, threat-model, AGENTS.md, CLAUDE.md,
README.md), use one of these mitigations:

1. **`isolation: "worktree"`** on the `Agent` tool call. The tool
   spins up a temporary git worktree for that agent so its edits
   don't share state with siblings. Cleanest for short-lived
   parallel work.
2. **`rsry_dispatch`** instead of `Agent`. Sets up worktrees under
   `~/.rsry/worktrees/<repo>/<bead-id>/` and uses rsry's dispatch
   serialization. Best when both agents would want full rsry
   bookkeeping (commit-msg hooks, status threading).
3. **Sequential dispatch**. Run the first agent foreground or wait
   for completion before starting the second. Trivially correct
   when the agents are bounded enough that serialization isn't a
   bottleneck.

Concrete instance that bit (2026-05-11): `cloister-c9922f` (identity
bridge) + `cloister-cabd57` (OCI registry) dispatched in parallel
against the main checkout. Both touched
`{cloister.capnp,src/manifest/runtime.ts,src/manifest/types.ts}`. The
OCI agent's mid-flight schema edits got reset when the c9922f agent
committed; OCI had to re-apply. No data loss, no main-branch
breakage, but ~5-10 min of redo time. Both `files` lists declared
the overlap correctly — the gap was bypassing rsry's serialization
by going direct-Agent.

Rule of thumb: **if both bead descriptions declare overlap in their
`files` field, use worktree isolation or sequential dispatch — never
parallel-direct against the same checkout.**

## Failure-mode playbook

| Symptom | Likely cause | Fix |
|---|---|---|
| `task lint` fails: `Cannot find type definition file for '@cloudflare/workers-types'` | Worktree's `node_modules/` not populated | `pnpm install` in the worktree |
| Commit rejected: "commit message must start with [bead-id]" | `.rsry-bead-id` missing or message hand-typed without the prefix | `echo <bead-id> > .rsry-bead-id` then re-commit, or include `[<bead-id>]` in message |
| `cargo test` fails on `axum` / `leyline-cli-lib` | ley-line ↔ ley-line-open Cargo.toml drift (open bead `ley-line-9e6b97`) | Don't `--no-verify`; wait for that bead to land |
| Apko build fails: `task image:check` errors on `melange.yaml` | Schema drift in the apko/melange tooling | `task image:check` shows the parser error; fix the YAML |
| workerd boot: `*** Fatal uncaught kj::Exception: kj/cidr.c++: invalid CIDR; pattern = <X>` | A `network.allow` (or `deny`) entry in `config.capnp` is not a valid CIDR string or the magic tokens `public`/`private`. Common mistake: `["localhost:8788"]` (host:port). | Use `"public"` for "anywhere routable", `"private"` for RFC1918, or a valid CIDR (`"127.0.0.1/32"`). Reachability to a specific upstream is gated by the service binding (its URL), not by the network allowlist. Per `cloister-27ae16`. |
| `task cluster:up` fails fast: cloister image not present | apko appends `-<arch>` to the docker tag, but `cluster.compose.yaml` references `cloister:0.1.0` (no arch). | `docker load < cloister.tar && docker tag cloister:0.1.0-$(uname -m \| sed 's/arm64/aarch64/') cloister:0.1.0`. `task image` echoes the same hint. Per `cloister-280136`. |
| Linux confinement fails while converting a capability manifest | A policy named a macOS-only path, or another optional path that does not exist on this host | Build system grants through `cli/lib/harness/system-grants.mjs`; do not copy an OS-specific path list into a caller. The clean-image test covers this boundary. Per `cloister-fb1a73`. |

## When you find new failure modes

Add a row to the table above. CLAUDE.md is for *what cloister is*;
this file is for *how to make progress without re-learning the same
gotchas*.

## What this file is NOT

- It's not a conduct guide (cloister has no contributors yet beyond
  the author + agents).
- It's not a list of skills or capabilities — those are global,
  configured per agent in the author's own `agents` repository and in
  rosary's (`rosary:agents/rules/`).
- It's not a roadmap. The bead store is the roadmap. `rsry_status` +
  `rsry_decade_list` + `rsry_thread_list` are the queries.
