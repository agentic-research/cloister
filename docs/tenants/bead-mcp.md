# bead-mcp

The `bead_*` tools are cloister's first-party MCP tenant: an
intra-cluster Durable Object, not a proxied upstream. They give MCP
clients CRUD + full-text-search over per-repo bead (work-item) storage,
backed by the `BeadStore` DO on hypervisor-managed SQLite. Per-repo
isolation comes from `idFromName(args.repo)` — each repo string lands on
its own DO instance.

> ⚠️ **Deprecation in flight (cloister-c8b907 / ADR-0033 D5 amendment 2026-06-24).**
> The BeadStore DurableObject is being deprecated in favor of rosary. To
> keep beads there today, call rosary's own tools, `rsry_bead_create` among
> them, with rosary's arguments (see [`rosary-mcp.md`](rosary-mcp.md); ADR-0033,
> Amendment 3). The gateway attests the calls of both sets that write a
> bead. Deleting this store (`src/beads.ts`) is tracked under
> `cloister-f34f7b`, which waits for the operator's decision.

## Wire

The tools are declared in [`cluster.toml`](../../cluster.toml)'s `/mcp`
route, as a `durableObject` backend bound to `BEAD_STORE` and keyed by
`repo`: `bead_create`, `bead_update`, `bead_search`, `bead_list`,
`bead_close` and `bead_comment`. Each tool's input schema is
[`src/tool-schemas/beads.ts`](../../src/tool-schemas/beads.ts)'s (zod), which
`tools/list` gives and the store reads each call's arguments by: a call whose
arguments the schema refuses, an argument the tool does not take included, is
refused `-32602`, naming each problem
([ADR-0006](../adr/0006-derived-tool-schemas.md), amended 2026-12-22).

The backend sends the call to the store `repo` names as MCP's `tools/call`,
and the store answers as an MCP server does
([ADR-0015](../adr/0015-mcp-spec-alignment.md), amended 2026-12-22): its
result is a `CallToolResult`, forwarded whole, whose one text is the tool's
value as JSON. A call of a bead the store does not hold (`bead_update`,
`bead_close` or `bead_comment` with an `id` it has no bead of) is the tool's
failure: its result names the repository and the id, with `isError` set, and
nothing is written. `bead_search` finds its `query` as text in a title or a
description, the case of ASCII letters aside, so `%` and `_` are themselves.
`bead_list` and `bead_search` return the beads a page at a time, newest
first: by when each was created, and those created in one second by id. A
`bead_list` page holds at most 100 and a `bead_search` page at most 50. A
result that stops short carries `nextCursor`, the id of its last bead, and a
call that passes it as `cursor` returns the beads after that one; a result
with none is the last page, as MCP's list methods page. Neither key of the
order changes once a bead is written, and the store deletes no bead, so
following the cursors reads each bead once, whatever is written between pages.
A cursor that names no bead the store holds is refused `-32602`.

## Required bindings

| Binding | Kind | Where declared | Purpose |
|---|---|---|---|
| `BEAD_STORE` | `durableObjectNamespace = "BeadStore"` | [`config.capnp`](../../config.capnp) | DO namespace for per-repo bead storage |
| `BLOB_STORE` | `durableObjectNamespace = "BlobStore"` | [`config.capnp`](../../config.capnp) | content-addressed substrate (ADR-0003); used by the cross-DO `bead_create` orchestrator |
| `TRUST_STORE` | `durableObjectNamespace = "TrustStore"` | [`config.capnp`](../../config.capnp) | lease counters + attestation rows; written on every call that writes a bead when the lease gate is on (ADR-0012) |

No env-var URL — the DO is in-process. No vault slice — the tool is
substrate-managed.

## Version pin

Not applicable — `bead-mcp` is in-process inside cloister-router. It
ships with the cloister image (currently `cloister:0.1.0` per
[`cluster.compose.yaml`](../../cluster.compose.yaml)).

## Cross-DO orchestration

The `bead_create` tool is the one bead method that participates in the
ADR-0012 §13.4 audit handoff. Per
[`src/routes/bead-create-orchestrator.ts`](../../src/routes/bead-create-orchestrator.ts):

1. `BlobStore.put(bytes)`, twice — content-address the request the lease
   signed, then the bead
2. `BeadStore.writeBead(bead, attestation)` — stage the bead the digest is
   over, its timestamps included, with the attestation it is owed, where no
   tool reads them
3. `TrustStore.applyAttestation(write)`, which the bead's store calls —
   attest: the write names the peer, both digests, the lease's scope,
   certificate and signature, and the bead, and the store links its row to the
   peer's last one. A write its chain does not take waits, and the store's
   alarm lands it
4. The bead's store shows the bead, which the tools find from then on. Its
   alarm takes up a bead that is still staged, until it is shown

`McpEdgeRoute.callTool` intercepts `tools/call bead_create` and
delegates to the orchestrator when the lease gate is on. The store's
other tools stay intra-DO. See [CLAUDE.md](../../CLAUDE.md) §"Cross-DO
`bead_create` orchestration."

A call of `bead_update`, `bead_close` or `bead_comment` changes a bead in
place, so the gateway attests the call: a row of what was asked, before the
store is asked, and a row of what was answered, which names the bead, before
the client is
([`src/routes/attested-call.ts`](../../src/routes/attested-call.ts);
[ADR-0012](../adr/0012-truststore-vs-beadstore.md), amended 2026-12-27). The
`/mcp` route names the three in `[[routes.mcp.attests]]`.

## Auth

- **Lease-gated** in every configuration but dev mode with no authority
  ([ADR-0053](../adr/0053-lease-gate-authority-resolution.md)). The `VerifiedLease`
  (peerFp + scope + cert DER + sig) is threaded into `callTool` so the
  orchestrator can write attestation rows against the same cert that
  authorized the call. With no authority outside dev mode, every call is
  refused (`-32005`).
- **Open** only in dev mode with no authority: `CLOISTER_MODE=dev`, and
  neither `DEV_CA_MASTER` nor `INTERLACE_ROOT_PUBKEY` (test runs). This is
  deployment-binding granularity, NOT a per-request bypass.

See [`src/routes/lease-middleware.ts`](../../src/routes/lease-middleware.ts)
and `docs/security/threat-model.md` for the full pipeline.

## Upstream project

In-tree. Implementation lives at
[`src/beads.ts`](../../src/beads.ts) (BeadStore DO);
canonical-bytes derivation in
[`src/storage/bead-canonical.ts`](../../src/storage/bead-canonical.ts).
Schema at
[`src/tool-schemas/beads.ts`](../../src/tool-schemas/beads.ts).

## Cross-references

- [ADR-0003](../adr/0003-content-addressed-bead-store.md) — content-addressed bead storage (Phase 1 shipped)
- [ADR-0004](../adr/0004-capnp-manifest.md) — the manifest schema (`durableObject` is one of the kind variants)
- [ADR-0011](../adr/0011-hypervisor-bundle-boundary.md) — why `BeadStore` is **bundle-tier** while `BlobStore` / `TrustStore` are hypervisor-tier
- [ADR-0012](../adr/0012-truststore-vs-beadstore.md) — the DO classification and the cross-DO handoff
- [ADR-0013](../adr/0013-slice-grant-enforcement.md) — V8-isolate + Service-binding-as-syscall enforcement
