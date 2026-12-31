---
title: "ADR-0051: Same-host UDS as an input transport — structured connection components, not connection strings"
status: Accepted (2026-07-28)
date: 2026-07-20
tags: [inputs, transport, uds, companion, connection, credentials, vault, schema-evolution]
threat_model: docs/security/threat-model.md
relates_to:
  - 0004-capnp-manifest.md
  - 0005-internal-wire-leyline-net.md
  - 0010-vault-and-bundle-clusters.md
  - 0019-sign-only-helper-protocol.md
  - 0025-bidi-toml-pipeline.md
  - 0026-tool-composition-model.md
  - 0027-substrate-as-kernel-capability-matchmaker.md
  - 0035-cloister-llo-boundary.md
---

# ADR-0051: Same-host UDS as an input transport

Tracking bead: `cloister-797f0a`.

## Context

cloister supports Unix Domain Sockets at the **backend** layer but not at
the **input** layer. The asymmetry is concrete:

- `udsForward` is a backend kind (`src/manifest/types.ts:297`). workerd/V8
  cannot dial `AF_UNIX` (*Corrected 2026-12-04 ([ADR-0075 §14](0075-one-graph.md)): workerd dials a unix socket through an
  external service whose address is `unix:<path>`, which is how the gateway
  reaches a socket its connections name. `udsForward` reaches the socket a
  request names.*), so cloister POSTs a capnp `ToolCall` over loopback
  HTTP to **cloister-companion** with `X-Cloister-Transport: uds` +
  `X-Cloister-Socket-Path`, and companion — a Rust process with kernel
  access — performs the `connect(AF_UNIX, socketPath)`
  (`src/manifest/backends/uds-forward.ts:4-24`). This works today.
- An `InputSpec` (`manifest/cluster.capnp:374`, mirrored at
  `src/manifest/cluster-types.ts:83`) resolves **only** to an `mcpProxy`
  (HTTP) backend, via `urlBinding` / `serviceBinding`
  (`manifest/cluster.capnp:455-456`).

So a same-host MCP server that already speaks MCP over a UDS cannot be
declared as a consumable input. Today the operator must either promote it
to a hand-declared cluster bundle, or make it listen on a loopback TCP
port so the existing `mcpProxy` input path applies.

**Scope boundary.** This ADR covers **same-host** only. A Unix socket is a
filesystem object requiring a shared kernel and filesystem; it cannot span
hosts or IPs. Cross-host peers use `streamable-http` over CF Tunnel / WARP
per [`docs/deployment/off-platform-peers.md`](../deployment/off-platform-peers.md)
and ADR-0007. Nothing here changes that.

## The trust question, and why it dissolves

The initial framing assumed a same-host UDS input would need a *weaker*
trust treatment than a network input (trusted-by-colocation), and that
this would create a dev↔prod divergence — the same class of problem that
caused `INTERLACE_DEV_BYPASS` to be removed.

Reading the code shows the premise does not hold:

- **No outbound backend presents a lease or attestation.** `verifyAndUpsertLease`
  (`src/routes/lease-middleware.ts`) is exclusively **inbound** — it
  authenticates *callers* at the MCP edge. Grepping `lease|attest` across
  `src/manifest/backends/*.ts` returns nothing.
- **The cloister→companion hop is plain capnp for every transport.** Even
  the network-bound backend states this explicitly: *"cloister↔companion
  IPC over loopback HTTP, NOT full leyline-net wire … No Manifest
  envelope, no AEAD, no signing — those guarantees live at"* the companion
  hop (`src/manifest/backends/leyline-net.ts:2-8`).
- **cloister holds no signing key by design.** `src/wire/README.md` on
  `signet-verify.ts`: *"Verification only — no signing in cloister, no key
  custody."* ADR-0019's sign-only trust-anchor-helper exists precisely to
  keep signing out of cloister.

Therefore a UDS input and a network input take an **identical cloister-side
code path**. Adding UDS as an input transport introduces **no new trust
surface and no dev↔prod divergence**, because there is no outbound trust
step that a local transport could skip. Transport differentiation happens
downstream, inside companion, exactly as it already does for UDS *bundles*.

**Corollary (explicitly out of scope).** "Attest outbound calls" would mean
*inventing* outbound attestation, which exists for no backend today, would
apply equally to network backends, and would require giving cloister a
signing key — contradicting ADR-0019 and the no-key-custody stance. That is
a **signing-locus** question, not a wire-format one, and it is orthogonal
to this ADR. The wire format itself already exists (the 176-byte
leyline-net `Manifest` envelope, `src/wire/manifest.ts`, pinned in
`interlace-spec/0.1.0/`, reference encoders in LLO `rs/ll-open/sign/` per
ADR-0035). No new protocol is needed in cloister or in LLO.

### What actually protects a same-host UDS peer

Filesystem permissions on the socket path (convention `/run/cloister-uds/`),
companion mediation (companion is the only component that can dial
`AF_UNIX`), and the input's `digest` pin (`manifest/cluster.capnp:393`).
Signing a loopback hop would not mitigate socket-squatting: an attacker who
can bind the path is also the party you would be signing *to*. This
preserves the existing reasoning that intra-pod AEAD is *"ceremony, not
security"* (`src/manifest/backends/uds-forward.ts:28-34`).

## Decision

**1. Model a connection as structured, independently-governed components —
never a connection string.**

A connection is `transport` + endpoint + an *optional* credential that is
**always a vault slice, never inline** (ADR-0010: vault slices are the
credential substrate; no env-var/inline credential bindings). A
`postgres://user:pass@host:5432/db` blob is rejected as a design shape
because it fuses transport, endpoint, credential, and options into one
opaque, ungovernable string.

**2. Add UDS as the first non-network `transport` variant on `InputSpec`.**

Expressed as a nested `connection` struct appended at the next free
ordinal, per the append-only / monotonically-increasing / never-renumber
rules of ADR-0004. An unset `connection` preserves today's behavior
exactly (resolve to `mcpProxy` via `urlBinding` / `serviceBinding`), so the
change is fully backward-compatible.

```toml
[inputs.rosary]
ref     = "github://agentic-research/rosary/server.json@73f41c5…"
version = "0.7.0"

  [inputs.rosary.connection]
  transport  = "uds"
  socketPath = "/run/cloister-uds/rosary.sock"
  # no vaultSlice — a same-host MCP needs no credential
```

The transport union mirrors the existing wire-transport idiom already in
the schema (`manifest/cluster.capnp:333`).

**3. Resolution: a UDS input emits a `udsForward` generated backend.**

Where an input with no `connection` (or a network transport) emits an
`mcpProxy` row into `cluster.lock.toml`'s `[[generated_backends]]`, an
input with `transport = "uds"` emits a `udsForward` row carrying
`socketPath`. All downstream machinery — companion dial, capnp
`ToolCall`/`ToolResult` codec — is reused unchanged.

**4. No signing, attestation, or lease work is in scope.** See the
corollary above.

**5. Amendment (2026-12-21): a file writes only the fields of a connection
that cloister reads.**

The schema declared all three components, and nothing held a file to what
reads them:

- A `uds` connection's `socketPath` is the socket the companion dials, as
  written: a canonical absolute path, from `/` with no `.` or `..` segment,
  by cloister's one reading of a canonical path
  (`cli/lib/canonical-path.mjs`). A relative path would name another socket
  wherever the companion runs. The resolver trimmed the path, and the parser
  did not look at it.
- Only a `uds` connection reads `socketPath`. The schema said "Empty
  otherwise", and a `socketPath` beside no transport, or beside another one,
  was carried into the Cluster and dialed by nothing. The parser refuses it,
  and says to write `transport = "uds"` or remove it.
- No transport cloister dials carries a credential, so nothing reads
  `vaultSlice`: §1's optional credential is a component the schema keeps for
  the transport that needs one. A file may not write it. It is withheld
  (`WITHHELD`, `cli/lib/cluster/withheld-fields.mjs`), so the published
  schema leaves it out and the parser refuses it, whatever its value. The
  change that adds a transport carrying a credential reads it, and takes it
  out of that table. *Amended 2026-12-31:* an input whose server asks for a
  credential names the vault service that sends it (`vaultService`,
  [ADR-0092](0092-a-backends-credential-is-the-vaults.md) §6). The service's row
  says the transport, the endpoint and the credential, so the input has no
  connection of its own.

One function states the rule (`connectionProblem`,
`cli/lib/cluster/input-connection.mjs`). The parser holds every input to it,
and the input resolver reads a `uds` input's socket through it, so the two
refuse the same file in the same words.

**6. Amendment (2026-12-22): a canonical path is written one way.**

§5 named a canonical absolute path by what it lacks, a `.` or `..` segment,
and admitted three spellings the companion cannot dial as meant:
`/run//x.sock` is `/run/x.sock` written another way, a trailing slash names a
directory, and the kernel reads a path only to its first NUL. A canonical
absolute path is now the form realpath(3) returns: from `/`, with no empty,
`.` or `..` segment, no trailing slash but the root's, and no NUL
(`isCanonicalAbsolutePath`, `cli/lib/canonical-path.mjs`). The other paths
cloister checks are read by the same rule: those `cloister runtime plan`
takes, and the paths Inv 20 reads.

A confinement/v1 §2 prefix may also end in a slash, the spelling the spec's
canonical vector gives a directory (`/var/lib/bundle-X/`). Inv 11 reads each
`fs.allow` path as one (`isCanonicalPrefix`), and refuses an empty segment
there too. The host runtime holds the same two rules, and one table holds
both implementations to them (`test/fixtures/canonical-paths.json`).

*Amended 2026-12-28:* a `cluster.toml` writes no `fs.allow`
([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §9), so only the
host runtime reads a prefix. The table holds both to the rule for a canonical
absolute path.

**7. Amendment (2026-12-22): a generated `udsForward` row is declared, and
generation refuses it.**

§3 said the machinery downstream of a `udsForward` row is reused unchanged.
Two things stood between the row and a working backend:

- The resolver writes the row's `kind` and `socketPath`, and
  `struct GeneratedBackend` declared neither. `cluster generate` reads each
  row strictly, so it refused every such row as keys it does not define.
- The gateway's `udsForward` backend lists the tools its declaration gives it
  (`UdsForwardToolBackend`, `src/manifest/backends/uds-forward.ts`). A
  generated backend declares none: the gateway lists its tools by asking its
  upstream (`dynamicTools`), and the companion the gateway reaches a socket
  through carries a tool call and its result alone (`wire/cloister.capnp`).
  A generated `udsForward` backend would list no tool.

The lock now declares the row: `kind` and `socketPath` in
`struct GeneratedBackend`, a row that writes only its kind's fields, and a
socket written as a canonical absolute path (§6; ADR-0083, amended
2026-12-22). `cluster generate` refuses a `udsForward` row by its input and
says why, rather than render a backend that lists no tool.

What ends this is a way for the gateway to list a socket upstream's tools.
Either the companion's wire carries a listing (an ADR-0005 amendment), or
workerd dials the socket itself, as an external service whose address is
`unix:<path>` (ADR-0075 §14), and the upstream answers MCP over HTTP there,
as one reached by a binding does. Choosing between the two is the next
decision for this transport.

## Why this shape (alternatives considered)

- **A flat `socketPath` scalar with transport inferred.** Rejected: it
  encodes one transport structurally and gives the future data-backend case
  nowhere to put host/port or a credential without another schema change.
- **A bare `transport` union with no enclosing struct.** Rejected: the
  credential has no natural home, inviting exactly the connection-string
  fusion this ADR forbids.
- **A nested `connection` struct (chosen).** Transport, endpoint, and
  credential are separate first-class fields. A future data-backend input
  adds a transport variant and a `vaultSlice` with **no schema break** and
  no connection string:

  ```toml
    [inputs.metrics-db.connection]
    transport  = "tcp"
    host       = "db.internal"
    port       = 5432
    vaultSlice = "vault/metrics-db/v1"    # never an inline password
  ```

- **Do nothing; require a loopback TCP port.** Rejected, but it is the
  honest baseline. The win is not throughput — it is that a same-host MCP
  needs **no listening TCP port at all**, so its exposure is scoped by
  filesystem permissions rather than by a port reachable to anything that
  can reach loopback. That is a real attack-surface reduction, and the
  implementation cost is small because the companion dial already exists.

## Consequences

- `InputSpec` gains one appended `connection` field; existing manifests
  parse unchanged (ADR-0004 evolution rules hold).
- The input resolver gains one branch (emit `udsForward` vs `mcpProxy`).
- Same-host MCP servers can drop their TCP listener entirely.
- The "structured components, not connection strings" tenet is now recorded
  and enforceable at the schema level for every future resource type.
- Cross-host inputs are unaffected and still use `streamable-http`.
- Deferred, tracked separately: outbound attestation (a signing-locus
  question), and the data-backend transport variant (no consumer yet).
