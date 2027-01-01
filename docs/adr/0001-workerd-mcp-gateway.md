---
title: "ADR-0001: cloister — workerd as portable MCP gateway"
status: Accepted
date: 2026-04-27
tags: [architecture, mcp, workerd, cloudflare, packaging]
---

## Context

The ART ecosystem has multiple tools (rosary, mache, crumb, signet, notme) each exposing
capabilities over different transports. Claude Code and other MCP clients must configure each
tool separately. There is no unified ingress point, no shared identity layer, and no portable
packaging story that works on Mac, Linux, and Cloudflare without code changes.

Two specific pain points:

1. **Multi-tool friction**: adding rosary + mache + crumb to a client requires three separate
   MCP server configs. Each has its own auth story (or none).

2. **Packaging gap**: rosary and mache are Rust/Go binaries. Packaging them for distribution
   via apko/melange requires a build pipeline per language. There is no runtime that handles
   both bead storage and tool routing that can ship as a single reproducible artifact.

Alternatives considered:

- **Native Rust HTTP gateway** (axum): portable binary, but Durable Objects with native SQLite
  are not available — would require a separate SQLite setup and lose the Cloudflare-native
  storage story. No service binding mechanism for collocated identity calls.

- **Go gateway**: same issues as Rust. The ecosystem (CF Workers SDK) is TypeScript-first.

- **WASM in Workers**: Rust/Go compiled to WASM runs in workerd, but Durable Objects with native
  SQLite are not accessible from WASM. Service bindings are partial. The Workers API surface
  is TypeScript-native; WASM is a guest with limited access.

- **Elixir/Phoenix**: the rig/conductor layer already uses Elixir for orchestration. Adding
  it here would introduce a third runtime language in the gateway tier with no clear benefit
  over workerd for this use case.

## Decision

Use **Cloudflare Workers / workerd** (TypeScript) as the MCP gateway layer:

- One Worker (`src/index.ts`) handles all MCP JSON-RPC routing
- `BeadStore` Durable Object with native SQLite stores beads per-repo (one DO instance per repo path)
- notme identity authority wired via service binding (`/identity/*` proxy, zero network hop in prod)
- Non-workerd backends (rosary, signet) reached via HTTP URL env vars (`ROSARY_MCP_URL`, `SIGNET_URL`)
- SSE (`GET /mcp`) uses standard `text/event-stream` framing — cross-language compatible
- `config.capnp` enables `workerd serve` locally without wrangler or Cloudflare account
- Packaged as a minimal apko image: workerd binary + JS bundle + config.capnp

Hardening split: cloister image is fully hardenable (no shell, no subprocesses, read-only FS).
rosary image is a separate package with its own security profile (needs git, dolt, claude-cli).

## Consequences

**Positive:**
- Single MCP endpoint for all tools; clients configure one server
- Identical code path locally (`workerd`) and in production (Cloudflare) — no environment drift
- Durable Objects provide per-repo SQLite with zero infrastructure — no Postgres, no Redis
- notme integration is a service binding (no network latency for identity in prod)
- apko/melange packaging is straightforward: wrangler build → embed in capnp → workerd binary
- Tests run in real workerd via `@cloudflare/vitest-plugin` (until 2027-01-01
  `@cloudflare/vitest-pool-workers`, its older name) — no mocks for DO or SSE

**Negative / risks:**
- workerd has no support for spawning subprocesses — rosary's subprocess model (git, dolt, claude -p)
  cannot move into cloister; must remain as a separate HTTP backend
- Cloudflare service bindings only work between Workers — signet (Go) and mache (Go) are HTTP proxies,
  not service bindings, which adds latency
- `config.capnp` must be kept in sync with `wrangler.toml` manually — two sources of truth for bindings

## Status update (2026-04-28)

The original "MCP gateway" framing has been superseded by [ADR-0002](0002-edge-router-protocol-agnostic-backends.md),
which reframes cloister as an SSE/HTTP edge router with protocol-agnostic backends.
The packaging and runtime decisions in this ADR remain in force; only the conceptual
shape of "what cloister is" has been generalized. The bullet about routing unknown
tools to rosary is obsolete — tool routing is now explicit per backend, not fall-through.

## Amendment 2026-12-06 — one workerd: the tests', the tools' and the image's

The Consequences above say the code path is the same locally and in
production, and that tests run in real workerd. Until this amendment it was
not the same workerd in each place, and nothing held the versions to each
other.

### What was there

Three versions of workerd, each written in a different file:

| Where it was written | Version | What ran it |
|---|---|---|
| `melange.yaml`, a `workerd-version` variable | 1.20250718.0 | The image. The recipe fetched that release's tarball from npm |
| `package.json`, `workerd` | 1.20260511.1 | Every test that starts workerd on a config, `task serve:local`, `task smoke`, and every observation [ADR-0013](0013-slice-grant-enforcement.md)'s amendments record |
| miniflare's own dependency, reached through `wrangler` and `@cloudflare/vitest-pool-workers` | 1.20260430.1 | The Worker's unit tests (`task test`) and `wrangler dev` |

The recipe's comment said to bump its version "in lockstep" with
`package.json`. No rail read either file, and the two were ten months
apart. The image is not built in CI, so nothing that runs on a pull request
ran the workerd the image was built with.

Watched 2026-12-06 on 1.20250718.0, the release the recipe fetched. It serves
the config today's build writes, and answers `/health` with 200. A Worker
whose `globalOutbound` is the no-network Worker is held there as on the
newer release: `fetch()` is answered by that Worker and `connect()` throws,
for an address and for a hostname, and nothing is dialled. The newest
compatibility date it takes is 2025-07-18. So the image was not broken, and
ADR-0013's hold was not missing from it. Both were unobserved: had either
been false, nothing in the gate would have said so.

### Decision

**One version, written once.** `pnpm-lock.yaml` resolves it, and everything
that runs workerd runs that one.

1. `melange.yaml` writes no workerd version. Its pipeline already runs
   `pnpm install --frozen-lockfile`, which puts the binary for the build's
   architecture in `node_modules` at the lockfile's version, checked against
   the lockfile's integrity hash. The step that puts workerd in the image
   installs that file, by the path the `workerd` package exports.
2. `package.json` names `workerd`, `wrangler` and
   `@cloudflare/vitest-pool-workers` exactly, at releases that agree.
   miniflare depends on an exact workerd, and the two tools on an exact
   miniflare, so the three move together. wrangler went from 4.87.0 to
   4.91.0 and the vitest pool from 0.15.2 to 0.16.5: the releases whose
   miniflare depends on workerd 1.20260511.1.

### What holds it

`lint/test/image-workerd.test.mjs`, on every gate:

- `pnpm-lock.yaml` resolves one version of the `workerd` package. Before
  this change it resolved two.
- The step of the recipe that writes the image's entrypoint, which
  `apko.yaml` names, is taken from the parsed recipe and run, with melange's
  `targets.destdir` set to a directory of the test's. What it installs is
  compared, byte for byte, with the binary the tests run. One step writes
  that path. A step that installs another release fails the test, and so
  does a second step that writes the path.

### What this showed

The unit tests now run the image's workerd, and one line of its log is new
to them. Where a Worker calls an RPC method on a binding whose Worker has no
such entrypoint, workerd 1.20260511.1 writes `Failed to get handler to
worker`; 1.20260430.1 wrote nothing. The tests' `NOTME_JWT` and
`NOTME_RECEIPTS` are fetch-only by design (`vitest.config.ts`), and the
receipt emitter's probe reads the failed call as an absent signer, as it did
before. On the workerd path neither binding is declared
(`lint/binding-parity.mjs`), so the image does not write the line.

### Still open

- **The gate does not build the image.** The test runs the one step that
  installs workerd. `melange build` and `apko build` (`task apk`,
  `task image`) run on a machine that has them.
- **`@cloudflare/vitest-pool-workers` has been renamed** to
  `@cloudflare/vitest-plugin`, and npm marks the releases of the old name
  deprecated, this one and the one before it. Moving to the new name is its
  own change. *(Made 2027-01-01, in the amendment below.)*

## Amendment 2027-01-01 — one newer workerd, and the releases that run it

### What was there

The pinned workerd was of May 2026. It looks a peer's name up once, as it
starts, and dials the address it found from then on
([ADR-0075](0075-one-graph.md) §23), which a later one does not. The worker
tests ran in a pool under a name npm marks deprecated, and that release of it
brought a zod with an advisory and no fix in its series (GHSA-mrhx-c7xc-m3w5).

### Decision

**The pieces move together, to the newest releases that agree on a workerd.**

| Package | Was | Is |
|---|---|---|
| `workerd` | 1.20260511.1 | 1.20261217.1 |
| `wrangler` | 4.91.0 | 4.177.0 |
| the worker tests' pool | `@cloudflare/vitest-pool-workers` 0.16.5 | `@cloudflare/vitest-plugin` 1.13.2 |
| `@cloudflare/workers-types` | 4.20260702.1 | 5.20261217.1 |
| `esbuild` | 0.28.1 | 0.28.2 |

workerd had a release twelve days newer. No wrangler and no pool depended on it,
and one version is what this ADR asks (the amendment of 2026-12-06).

**The Workers' compatibility date stays `2025-01-01`, on both deployment
paths.** What a date turns on is the same in both releases. What a release does
whatever the date was asked of both, and each difference that reaches this
repository is written down where it is decided:

- what the gateway now reads of a message itself
  ([ADR-0002](0002-edge-router-protocol-agnostic-backends.md), amended the same
  day);
- what workerd takes from its environment, where it finds the certificates it
  trusts, what it gives a Worker under any date, and how an update is read
  ([ADR-0013](0013-slice-grant-enforcement.md), amended the same day);
- what wrangler keeps of the requests of a Worker it serves
  ([ADR-0042](0042-turnkey-harness-dev-run.md), amended the same day).

**An override of a package is kept while it replaces something.**
`pnpm-workspace.yaml` named five packages whose vulnerable versions an older
tool asked for. With these releases only one is asked for so, miniflare's `ws`,
and the other four overrides are gone.

### What holds it

`lint/test/image-workerd.test.mjs` holds the one version, as before.
`lint/test/dependency-security.test.mjs` holds the lockfile to the versions that
have each fix, and refuses an override once no installed package asks for what
it replaces.

### What is still open

- **A later compatibility date.** Each flag it turns on is read first
  ([ADR-0013](0013-slice-grant-enforcement.md), amended 2026-12-06).
- **What the newer workerd offers and nothing here uses**, such as Durable
  Objects that several processes share.

## Work items

- [x] Wire `lsp_*` and lifecycle ops to ley-line-open via `LLO_MCP_URL` (ADR-0002)
- [x] Ship the `cloister-stale-sync` Claude Code plugin (ADR-0002, hooks/)
      — *retired 2026-07-27 (cloister-68e5ed); superseded by ley-line-open's
      `leyline-stale-sync`. See ADR-0002's work-item note.*
- [x] Tighten CORS from `*` — env-driven `ALLOWED_ORIGINS` allowlist with port-`:*`
      glob support, falls back to wildcard for dev (commit `3b4f5e6`, `src/cors.ts`)
- [x] Write `melange.yaml` for cloister package and `apko.yaml` composing the
      distroless OCI image (commit `5843027`, `task apk` / `task image`).
      Note: shipped as a *cloister-only* image, not "cloister + rosary"; the
      composition story lives at deploy time (pod / compose), not in apko.
- [x] End-to-end smoke harness (`scripts/e2e-smoke.sh`, `task smoke`) exercises
      `curl → cloister → leyline` in dev mode (no notme-proxy hop)
- [ ] Add notme JWT auth middleware to `POST /mcp` for production hardening
- [ ] Add `mache_*` tool family as a new `ToolBackend` (proxy to mache HTTP endpoint)
- [ ] Add rosary passthrough as a `ToolBackend` (`rsry_*` → `ROSARY_MCP_URL`)
- [ ] Add signet binding when signet gains an HTTP MCP surface
- ~~Add DoltLite evaluation~~ — superseded by [ADR-0003](0003-content-addressed-bead-store.md):
  the structural answer is a content-addressed DAG + CAS refs, not an embedded DB engine.
  WASM in workerd cannot reach DO native SQLite, so the original premise was unworkable.

## See also

- [ADR-0002](0002-edge-router-protocol-agnostic-backends.md) — current architecture
- [ADR-0003](0003-content-addressed-bead-store.md) — substrate-free bead storage
- [ADR-0004](0004-capnp-manifest.md) — Cap'n Proto manifest for declarative routes + backends
- [ADR-0005](0005-internal-wire-leyline-net.md) — internal wire = leyline-net (signed capnp); MCP only at the public face
- [../../README.md](../../README.md) — what cloister exposes today
- [../ARCHITECTURE.md](../ARCHITECTURE.md) — runtime model + diagrams
- [../../GETTING-STARTED.md](../../GETTING-STARTED.md) — hands-on setup
